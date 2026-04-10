const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { URL, URLSearchParams } = require('url');
const { spawn } = require('child_process');

const FB_API_VERSION = 'v16.0';
const LOGIN_ENDPOINT = `https://www.facebook.com/${FB_API_VERSION}/dialog/oauth`;
const TOKEN_ENDPOINT = `https://graph.facebook.com/${FB_API_VERSION}/oauth/access_token`;
const PAGE_LIST_ENDPOINT = `https://graph.facebook.com/${FB_API_VERSION}/me/accounts`;

const DEFAULT_SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];
const DEFAULT_REDIRECT_URI = 'http://localhost:45120/omlette-auth-callback';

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
  const startCommand = process.platform === 'win32' ? 'start' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const opener = spawn(startCommand, [url], { stdio: 'ignore', shell: true, detached: true });
  opener.unref();
}

function generateState() {
  return `omlette-${Date.now()}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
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

function listenForRedirect({ redirectUri = DEFAULT_REDIRECT_URI } = {}) {
  const parsed = normalizeRedirectUri(redirectUri);
  const path = parsed.path;
  let resolved = false;
  let server;
  let rejectHandler;
  const promise = new Promise((resolve, reject) => {
    rejectHandler = reject;
    server = http.createServer((req, res) => {
      const inbound = new URL(req.url, `http://localhost:${parsed.port}`);
      if (inbound.pathname !== path) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Waiting for the Omlette redirect...');
        return;
      }
      if (resolved) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('Omlette already captured a response.');
        return;
      }
      resolved = true;
      const payload = Object.fromEntries(inbound.searchParams.entries());
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<h1>Omlette</h1><p>We captured your response. You can close this window.</p>');
      resolve(payload);
      server.close();
    });
    server.on('error', reject);
    server.listen(parsed.port);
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

function fetchJson(url) {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        hostname: parsed.hostname,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        port: parsed.port || 443
      },
      response => {
        let data = '';
        response.on('data', chunk => {
          data += chunk.toString();
        });
        response.on('end', () => {
          let payload = {};
          try {
            payload = data ? JSON.parse(data) : {};
          } catch (error) {
            return reject(error);
          }
          if (response.statusCode >= 400 || payload.error) {
            const error = new Error(payload.error?.message || `Facebook API ${response.statusCode}`);
            error.payload = payload;
            return reject(error);
          }
          resolve(payload);
        });
      }
    );
    request.on('error', reject);
    request.end();
  });
}

function sendFormRequest(url, formParams) {
  const parsed = new URL(url);
  const payload = formParams.toString();
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        hostname: parsed.hostname,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        port: parsed.port || 443,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(payload)
        }
      },
      response => {
        let data = '';
        response.on('data', chunk => {
          data += chunk.toString();
        });
        response.on('end', () => {
          let payload = {};
          try {
            payload = data ? JSON.parse(data) : {};
          } catch (error) {
            return reject(error);
          }
          if (response.statusCode >= 400 || payload.error) {
            const error = new Error(payload.error?.message || `Facebook API ${response.statusCode}`);
            error.payload = payload;
            return reject(error);
          }
          resolve(payload);
        });
      }
    );
    request.on('error', reject);
    request.write(payload);
    request.end();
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
  const parsed = new URL(url);
  const boundary = `----OmletteBoundary${Date.now().toString(16)}`;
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

  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        hostname: parsed.hostname,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        port: parsed.port || 443,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': payload.length
        }
      },
      response => {
        let data = '';
        response.on('data', chunk => {
          data += chunk.toString();
        });
        response.on('end', () => {
          let parsedPayload = {};
          try {
            parsedPayload = data ? JSON.parse(data) : {};
          } catch (error) {
            return reject(error);
          }
          if (response.statusCode >= 400 || parsedPayload.error) {
            const error = new Error(parsedPayload.error?.message || `Facebook API ${response.statusCode}`);
            error.payload = parsedPayload;
            return reject(error);
          }
          resolve(parsedPayload);
        });
      }
    );
    request.on('error', reject);
    request.write(payload);
    request.end();
  });
}

async function publishFeed({ pageId, accessToken, message }) {
  const target = new URL(`https://graph.facebook.com/${FB_API_VERSION}/${pageId}/feed`);
  const params = new URLSearchParams({
    access_token: accessToken,
    message
  });
  return sendFormRequest(target.toString(), params);
}

async function publishPhoto({ pageId, accessToken, caption, filePath }) {
  const target = new URL(`https://graph.facebook.com/${FB_API_VERSION}/${pageId}/photos`);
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

async function createComment({ objectId, accessToken, message }) {
  const target = new URL(`https://graph.facebook.com/${FB_API_VERSION}/${objectId}/comments`);
  const params = new URLSearchParams({
    access_token: accessToken,
    message
  });
  return sendFormRequest(target.toString(), params);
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
  DEFAULT_SCOPES,
  buildAuthUrl,
  startRedirectListener: listenForRedirect,
  exchangeCodeForUserToken,
  exchangeForLongLivedUserToken,
  fetchPageList,
  openBrowser,
  generateState,
  fetchJson,
  publishFeed,
  publishPhoto,
  createComment
};
