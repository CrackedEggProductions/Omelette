const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const path = require('path');
const { URL, URLSearchParams } = require('url');
const { spawn } = require('child_process');

let electronShell = null;
try {
  ({ shell: electronShell } = require('electron'));
} catch {}

const FB_API_VERSION = 'v16.0';
const LOGIN_ENDPOINT = `https://www.facebook.com/${FB_API_VERSION}/dialog/oauth`;
const TOKEN_ENDPOINT = `https://graph.facebook.com/${FB_API_VERSION}/oauth/access_token`;
const PAGE_LIST_ENDPOINT = `https://graph.facebook.com/${FB_API_VERSION}/me/accounts`;

const DEFAULT_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'pages_manage_engagement',
  'business_management'
];
const DEFAULT_REDIRECT_URI = 'https://omelette-auth.rochelle-0c9.workers.dev/omelette/auth/callback';
const DEFAULT_LOCAL_HANDOFF_URI = 'http://localhost:45120/omelette-auth-complete';
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const UPLOAD_HTTP_TIMEOUT_MS = 5 * 60_000;
const MAX_JSON_RESPONSE_BYTES = 5 * 1024 * 1024;

function graphUrl(version, pathValue) {
  const safeVersion = version || FB_API_VERSION;
  return new URL(`https://graph.facebook.com/${safeVersion}/${pathValue.replace(/^\/+/, '')}`);
}

function buildAuthUrl({ appId, redirectUri, scopes = DEFAULT_SCOPES, state }) {
  const target = new URL(LOGIN_ENDPOINT);
  target.searchParams.set('client_id', appId);
  target.searchParams.set('redirect_uri', redirectUri);
  target.searchParams.set('scope', Array.isArray(scopes) ? scopes.join(',') : scopes);
  target.searchParams.set('response_type', 'code');
  if (state) {
    target.searchParams.set('state', state);
  }
  return target.toString();
}

function openBrowser(url) {
  if (electronShell && typeof electronShell.openExternal === 'function') {
    electronShell.openExternal(url).catch(() => {});
    return;
  }
  const startCommand = process.platform === 'win32' ? 'cmd.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const opener = spawn(startCommand, args, { stdio: 'ignore', shell: false, detached: true, windowsHide: true });
  opener.unref();
}

function generateState() {
  return `omelette-${Date.now()}-${crypto.randomBytes(24).toString('hex')}`;
}

function normalizeRedirectUri(uri) {
  const parsed = new URL(uri);
  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80,
    path: parsed.pathname,
    href: parsed.toString()
  };
}

function isLocalRedirectUri(uri) {
  try {
    const parsed = new URL(uri);
    return ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function listenForRedirect({ redirectUri = DEFAULT_LOCAL_HANDOFF_URI } = {}) {
  const parsed = normalizeRedirectUri(redirectUri);
  const path = parsed.path;
  const listenHost = parsed.host === '::1' ? '::1' : 'localhost';
  let resolved = false;
  let server;
  let rejectHandler;
  const promise = new Promise((resolve, reject) => {
    rejectHandler = reject;
    server = http.createServer((req, res) => {
      const inbound = new URL(req.url, `http://${listenHost}:${parsed.port}`);
      if (inbound.pathname !== path) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Waiting for the Omelette redirect...');
        return;
      }
      if (resolved) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('Omelette already captured a response.');
        return;
      }
      resolved = true;
      const payload = Object.fromEntries(inbound.searchParams.entries());
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<h1>Omelette</h1><p>We captured your response. You can close this window.</p>');
      resolve(payload);
      server.close();
    });
    server.on('error', reject);
    server.listen(parsed.port, listenHost);
  });
  return {
    redirect: parsed.href,
    port: parsed.port,
    waitForCallback: () => promise,
    close: () =>
      new Promise(resolve => {
        if (!server) {
          resolve();
          return;
        }
        server.close(() => resolve());
      }),
    _reject: rejectHandler
  };
}

function deriveHandoffUrl(redirectUri) {
  const parsed = new URL(redirectUri);
  return `${parsed.origin}/omelette/auth/handoff`;
}

function deriveHostedConfigUrl(redirectUri = DEFAULT_REDIRECT_URI) {
  const parsed = new URL(redirectUri);
  return `${parsed.origin}/omelette/auth/config`;
}

async function fetchHostedConfig({ redirectUri = DEFAULT_REDIRECT_URI } = {}) {
  return fetchJson(deriveHostedConfigUrl(redirectUri));
}

async function redeemHostedHandoff({ redirectUri, handoff, state }) {
  const target = deriveHandoffUrl(redirectUri);
  const params = new URLSearchParams({
    handoff,
    state
  });
  return sendFormRequest(target, params);
}

function createHttpTimeoutError(timeoutMs) {
  const error = new Error(`Facebook request timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
  error.code = 'OMELETTE_HTTP_TIMEOUT';
  return error;
}

function createHttpResponseTooLargeError(maxResponseBytes) {
  const error = new Error(`Facebook response exceeded ${Math.round(maxResponseBytes / (1024 * 1024))} MB.`);
  error.code = 'OMELETTE_HTTP_RESPONSE_TOO_LARGE';
  return error;
}

function parseJsonPayload(buffer) {
  if (!buffer || buffer.length === 0) {
    return {};
  }
  return JSON.parse(buffer.toString('utf8'));
}

function buildGraphApiError(response, payload) {
  const error = new Error(payload?.error?.message || `Facebook API ${response.statusCode}`);
  error.payload = payload;
  error.statusCode = response.statusCode;
  return error;
}

function sendJsonRequest(url, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  maxResponseBytes = MAX_JSON_RESPONSE_BYTES
} = {}) {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };
    const request = https.request(
      {
        hostname: parsed.hostname,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        port: parsed.port || 443,
        headers
      },
      response => {
        const chunks = [];
        let totalBytes = 0;
        response.on('data', chunk => {
          totalBytes += chunk.length;
          if (totalBytes > maxResponseBytes) {
            fail(createHttpResponseTooLargeError(maxResponseBytes));
            request.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          if (settled) {
            return;
          }
          let payload = {};
          try {
            payload = parseJsonPayload(Buffer.concat(chunks));
          } catch (error) {
            return fail(error);
          }
          if (response.statusCode >= 400 || payload.error) {
            return fail(buildGraphApiError(response, payload));
          }
          settled = true;
          resolve(payload);
        });
      }
    );
    request.setTimeout(timeoutMs, () => {
      fail(createHttpTimeoutError(timeoutMs));
      request.destroy();
    });
    request.on('error', fail);
    if (body) {
      request.write(body);
    }
    request.end();
  });
}

function fetchJson(url) {
  return sendJsonRequest(url);
}

function sendFormRequest(url, formParams, method = 'POST') {
  const payload = formParams.toString();
  return sendJsonRequest(url, {
    method,
    body: payload,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(payload)
    }
  });
}

function mimeTypeForPath(filePath) {
  const extension = path.extname(filePath || '').toLowerCase();
  if (extension === '.png') return 'image/png';
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg';
  if (extension === '.gif') return 'image/gif';
  if (extension === '.webp') return 'image/webp';
  if (extension === '.bmp') return 'image/bmp';
  if (extension === '.tif' || extension === '.tiff') return 'image/tiff';
  return 'application/octet-stream';
}

function sendMultipartRequest(url, fields = {}, files = []) {
  const boundary = `----OmeletteBoundary${Date.now().toString(16)}`;
  const chunks = [];

  Object.entries(fields).forEach(([name, value]) => {
    chunks.push(Buffer.from(
      `--${boundary}\r\n`
      + `Content-Disposition: form-data; name="${name}"\r\n\r\n`
      + `${value ?? ''}\r\n`
    ));
  });

  files.forEach((file) => {
    chunks.push(Buffer.from(
      `--${boundary}\r\n`
      + `Content-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\n`
      + `Content-Type: ${file.contentType}\r\n\r\n`
    ));
    chunks.push(file.data);
    chunks.push(Buffer.from('\r\n'));
  });

  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  const payload = Buffer.concat(chunks);

  return sendJsonRequest(url, {
    method: 'POST',
    body: payload,
    timeoutMs: UPLOAD_HTTP_TIMEOUT_MS,
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': payload.length
    }
  });
}

function sendBinaryRequest(url, { accessToken, filePath } = {}) {
  return new Promise((resolve, reject) => {
    fs.promises.readFile(filePath).then((fileBuffer) => {
      resolve(sendJsonRequest(url, {
        method: 'POST',
        body: fileBuffer,
        timeoutMs: UPLOAD_HTTP_TIMEOUT_MS,
        headers: {
          Authorization: `OAuth ${accessToken}`,
          'Content-Type': 'application/octet-stream',
          offset: '0',
          file_size: String(fileBuffer.length),
          'Content-Length': fileBuffer.length
        }
      }));
    }).catch(reject);
  });
}

async function publishFeed({ pageId, accessToken, message, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/feed`);
  const params = new URLSearchParams({
    access_token: accessToken,
    message
  });
  return sendFormRequest(target.toString(), params);
}

async function scheduleFeed({ pageId, accessToken, message, scheduledPublishTime, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/feed`);
  const params = new URLSearchParams({
    access_token: accessToken,
    message,
    published: 'false',
    scheduled_publish_time: String(scheduledPublishTime)
  });
  return sendFormRequest(target.toString(), params);
}

async function publishPhoto({ pageId, accessToken, caption, filePath, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/photos`);
  const fileBuffer = await fs.promises.readFile(filePath);
  return sendMultipartRequest(
    target.toString(),
    {
      access_token: accessToken,
      caption: caption || '',
      published: 'true'
    },
    [
      {
        name: 'source',
        filename: path.basename(filePath || 'upload.png'),
        contentType: mimeTypeForPath(filePath),
        data: fileBuffer
      }
    ]
  );
}

async function schedulePhoto({ pageId, accessToken, caption, filePath, scheduledPublishTime, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/photos`);
  const fileBuffer = await fs.promises.readFile(filePath);
  return sendMultipartRequest(
    target.toString(),
    {
      access_token: accessToken,
      caption: caption || '',
      published: 'false',
      scheduled_publish_time: String(scheduledPublishTime)
    },
    [
      {
        name: 'source',
        filename: path.basename(filePath || 'upload.png'),
        contentType: mimeTypeForPath(filePath),
        data: fileBuffer
      }
    ]
  );
}

async function uploadPhotoAttachment({ pageId, accessToken, filePath, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/photos`);
  const fileBuffer = await fs.promises.readFile(filePath);
  return sendMultipartRequest(
    target.toString(),
    {
      access_token: accessToken,
      published: 'false'
    },
    [
      {
        name: 'source',
        filename: path.basename(filePath || 'upload.png'),
        contentType: mimeTypeForPath(filePath),
        data: fileBuffer
      }
    ]
  );
}

async function publishPhotoStory({ pageId, accessToken, photoId, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/photo_stories`);
  const params = new URLSearchParams({
    access_token: accessToken,
    photo_id: photoId
  });
  return sendFormRequest(target.toString(), params);
}

async function scheduleMultiPhotoFeed({ pageId, accessToken, message, photoIds = [], scheduledPublishTime, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/feed`);
  const params = new URLSearchParams({
    access_token: accessToken,
    message,
    published: 'false',
    scheduled_publish_time: String(scheduledPublishTime)
  });
  photoIds.forEach((photoId, index) => {
    params.append(`attached_media[${index}]`, JSON.stringify({ media_fbid: photoId }));
  });
  return sendFormRequest(target.toString(), params);
}

async function publishMultiPhotoFeed({ pageId, accessToken, message, photoIds = [], graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/feed`);
  const params = new URLSearchParams({
    access_token: accessToken,
    message
  });
  photoIds.forEach((photoId, index) => {
    params.append(`attached_media[${index}]`, JSON.stringify({ media_fbid: photoId }));
  });
  return sendFormRequest(target.toString(), params);
}

async function startVideoStoryUpload({ pageId, accessToken, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/video_stories`);
  const params = new URLSearchParams({
    access_token: accessToken,
    upload_phase: 'start'
  });
  const payload = await sendFormRequest(target.toString(), params);
  const videoId = String(payload.video_id || payload.id || '').trim();
  const uploadUrl = String(payload.upload_url || '').trim();
  if (!videoId || !uploadUrl) {
    throw new Error('Facebook Story upload did not return a video ID and upload URL.');
  }
  return { videoId, uploadUrl };
}

async function finishVideoStoryUpload({ pageId, accessToken, videoId, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/video_stories`);
  const params = new URLSearchParams({
    access_token: accessToken,
    video_id: videoId
  });
  const payload = await sendFormRequest(target.toString(), params);
  return {
    ...payload,
    id: String(payload.id || payload.post_id || videoId || '').trim(),
    post_id: String(payload.post_id || payload.id || '').trim()
  };
}

async function startReelUpload({ pageId, accessToken, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/video_reels`);
  const params = new URLSearchParams({
    access_token: accessToken,
    upload_phase: 'start'
  });
  const payload = await sendFormRequest(target.toString(), params);
  const videoId = String(payload.video_id || payload.id || '').trim();
  const uploadUrl = String(payload.upload_url || '').trim();
  if (!videoId || !uploadUrl) {
    throw new Error('Facebook Reel upload did not return a video ID and upload URL.');
  }
  return { videoId, uploadUrl };
}

async function uploadReelVideo({ uploadUrl, accessToken, filePath }) {
  return sendBinaryRequest(uploadUrl, { accessToken, filePath });
}

async function finishReelUpload({ pageId, accessToken, videoId, description, videoState = 'PUBLISHED', scheduledPublishTime, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/video_reels`);
  const params = new URLSearchParams({
    access_token: accessToken,
    upload_phase: 'finish',
    video_id: videoId,
    video_state: videoState,
    description: description || ''
  });
  if (scheduledPublishTime) {
    params.set('scheduled_publish_time', String(scheduledPublishTime));
  }
  const payload = await sendFormRequest(target.toString(), params);
  return {
    ...payload,
    id: String(payload.id || payload.video_id || videoId || '').trim(),
    post_id: String(payload.post_id || '').trim()
  };
}

async function publishRegularVideo({ pageId, accessToken, description, filePath, scheduledPublishTime, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/videos`);
  const fileBuffer = await fs.promises.readFile(filePath);
  const fields = {
    access_token: accessToken,
    description: description || ''
  };
  if (scheduledPublishTime) {
    fields.published = 'false';
    fields.scheduled_publish_time = String(scheduledPublishTime);
  }
  return sendMultipartRequest(
    target.toString(),
    fields,
    [
      {
        name: 'source',
        filename: path.basename(filePath || 'upload.mp4'),
        contentType: mimeTypeForPath(filePath),
        data: fileBuffer
      }
    ]
  );
}

async function createComment({ objectId, accessToken, message }) {
  const target = new URL(`https://graph.facebook.com/${FB_API_VERSION}/${objectId}/comments`);
  const params = new URLSearchParams({
    access_token: accessToken,
    message
  });
  return sendFormRequest(target.toString(), params);
}

async function setCommentHidden({ commentId, accessToken, isHidden = true, graphVersion }) {
  const target = graphUrl(graphVersion, commentId);
  const params = new URLSearchParams({
    access_token: accessToken,
    is_hidden: isHidden ? 'true' : 'false'
  });
  return sendFormRequest(target.toString(), params);
}

async function deleteComment({ commentId, accessToken, graphVersion }) {
  const target = graphUrl(graphVersion, commentId);
  const params = new URLSearchParams({
    access_token: accessToken
  });
  return sendFormRequest(target.toString(), params, 'DELETE');
}

async function createReaction({ objectId, accessToken, type = 'LIKE', graphVersion }) {
  const target = graphUrl(graphVersion, `${objectId}/reactions`);
  const params = new URLSearchParams({
    access_token: accessToken,
    type
  });
  return sendFormRequest(target.toString(), params);
}

async function blockPageUser({ pageId, userId, accessToken, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/blocked`);
  const params = new URLSearchParams({
    access_token: accessToken,
    user: userId
  });
  try {
    return await sendFormRequest(target.toString(), params);
  } catch (error) {
    const fallbackParams = new URLSearchParams({
      access_token: accessToken,
      uid: userId
    });
    return sendFormRequest(target.toString(), fallbackParams);
  }
}

async function lookupObject({ objectId, accessToken, fields, graphVersion, extraParams = {} }) {
  const target = graphUrl(graphVersion, objectId);
  target.searchParams.set('access_token', accessToken);
  if (fields) {
    target.searchParams.set('fields', fields);
  }
  Object.entries(extraParams || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      target.searchParams.set(key, String(value));
    }
  });
  return fetchJson(target.toString());
}

async function fetchPagePosts({ pageId, accessToken, fields, limit = 25, since, graphVersion }) {
  const target = graphUrl(graphVersion, `${pageId}/posts`);
  target.searchParams.set('access_token', accessToken);
  target.searchParams.set('fields', fields || 'id,message,created_time');
  target.searchParams.set('limit', String(limit));
  if (since) {
    target.searchParams.set('since', String(since));
  }
  return fetchJson(target.toString());
}

async function exchangeCodeForUserToken({ clientId, clientSecret, redirectUri, code }) {
  const url = new URL(TOKEN_ENDPOINT);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('client_secret', clientSecret);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('code', code);
  return fetchJson(url.toString());
}

async function exchangeForLongLivedUserToken({ clientId, clientSecret, accessToken }) {
  const url = new URL(TOKEN_ENDPOINT);
  url.searchParams.set('grant_type', 'fb_exchange_token');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('client_secret', clientSecret);
  url.searchParams.set('fb_exchange_token', accessToken);
  return fetchJson(url.toString());
}

async function fetchPageList({ userAccessToken, limit = 25 }) {
  const url = new URL(PAGE_LIST_ENDPOINT);
  url.searchParams.set('access_token', userAccessToken);
  url.searchParams.set('fields', 'name,id,access_token,perms');
  url.searchParams.set('limit', String(limit));
  const payload = await fetchJson(url.toString());
  if (!Array.isArray(payload.data)) {
    return [];
  }
  return payload.data;
}

module.exports = {
  DEFAULT_REDIRECT_URI,
  DEFAULT_LOCAL_HANDOFF_URI,
  DEFAULT_SCOPES,
  buildAuthUrl,
  isLocalRedirectUri,
  startRedirectListener: listenForRedirect,
  fetchHostedConfig,
  redeemHostedHandoff,
  exchangeCodeForUserToken,
  exchangeForLongLivedUserToken,
  fetchPageList,
  openBrowser,
  generateState,
  fetchJson,
  publishFeed,
  scheduleFeed,
  publishPhoto,
  schedulePhoto,
  uploadPhotoAttachment,
  publishPhotoStory,
  publishMultiPhotoFeed,
  scheduleMultiPhotoFeed,
  startVideoStoryUpload,
  startReelUpload,
  uploadReelVideo,
  finishVideoStoryUpload,
  finishReelUpload,
  publishRegularVideo,
  lookupObject,
  fetchPagePosts,
  createComment,
  setCommentHidden,
  deleteComment,
  createReaction,
  blockPageUser,
  _internal: {
    DEFAULT_HTTP_TIMEOUT_MS,
    MAX_JSON_RESPONSE_BYTES,
    UPLOAD_HTTP_TIMEOUT_MS,
    sendJsonRequest
  }
};
