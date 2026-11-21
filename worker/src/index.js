import { CommentReconciler, extractFeedPublications } from './reconciler.js';
import { MediaStore } from './media-store.js';
import { GRAPH_VERSION } from './meta-client.js';
import { ensureWorkflowInstance, PostApi } from './post-api.js';
import { PostRepository, requireReceiptSchema } from './post-repository.js';
import { handlePostRoute, matchPostRoute } from './post-routes.js';
import { D1Repository, publicJob } from './repository.js';
import {
  decryptToken,
  encryptToken,
  hmacSha256Hex,
  randomSecret,
  sha256Hex,
  verifyWebhookSignature
} from './security.js';

const HANDOFF_TTL_SECONDS = 10 * 60;
const SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'pages_manage_engagement',
  'pages_manage_metadata',
  'business_management'
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/omelette/auth/health') return json(await workerHealth(env));
    if (url.pathname === '/omelette/auth/config') {
      return json({ appId: env.META_APP_ID || '', redirectUri: env.META_REDIRECT_URI || '', scopes: SCOPES });
    }
    if (url.pathname === '/omelette/auth/callback') return handleMetaCallback(request, env);
    if (url.pathname === '/omelette/auth/handoff') return handleHandoffRedeem(request, env);
    if (url.pathname === '/omelette/meta/webhook') {
      if (request.method === 'GET') return verifyWebhookChallenge(url, env);
      if (request.method === 'POST') return receiveWebhook(request, env, ctx);
      return json({ ok: false, message: 'Method not allowed.' }, 405);
    }
    const postRoute = matchPostRoute(url.pathname);
    if (postRoute) return handleHostedPostRequest(request, env, postRoute);
    const jobMatch = url.pathname.match(/^\/omelette\/comment-jobs\/([^/]+)$/);
    if (jobMatch) return handleCommentJob(request, env, decodeURIComponent(jobMatch[1]));
    const pageSelectionMatch = url.pathname.match(/^\/omelette\/connections\/([^/]+)\/pages$/);
    if (pageSelectionMatch) return handlePageSelection(request, env, decodeURIComponent(pageSelectionMatch[1]));
    return json({ ok: false, message: 'Not found.' }, 404);
  },

  async scheduled(_controller, env, ctx) {
    await requireReceiptSchema(env.OMELETTE_DB);
    ctx.waitUntil(Promise.all([reconcileDueJobs(env), repairArmedPostWorkflows(env)]));
  }
};

async function workerHealth(env = {}) {
  const schemaReady = await requireReceiptSchema(env.OMELETTE_DB).then(() => true, () => false);
  const bindings = {
    d1: Boolean(env.OMELETTE_DB),
    kv: Boolean(env.OMELETTE_AUTH_HANDOFF),
    r2: Boolean(env.OMELETTE_MEDIA_BUCKET),
    workflow: Boolean(env.OMELETTE_POST_WORKFLOW)
  };
  const configuration = {
    metaAppId: Boolean(env.META_APP_ID),
    metaRedirectUri: Boolean(env.META_REDIRECT_URI),
    metaAppSecret: Boolean(env.META_APP_SECRET),
    webhookVerifyToken: Boolean(env.META_WEBHOOK_VERIFY_TOKEN),
    tokenEncryptionKey: Boolean(env.OMELETTE_TOKEN_ENCRYPTION_KEY),
    contentEncryptionKey: Boolean(env.OMELETTE_CONTENT_ENCRYPTION_KEY)
  };
  return {
    ok: true,
    ready: schemaReady && Object.values(bindings).every(Boolean) && Object.values(configuration).every(Boolean),
    schema: { requiredMigration: '0003_publish_receipts.sql', ready: schemaReady },
    contractVersion: '0.7.0-pre-release',
    release: '0.7.5-receipts-2',
    graphVersion: GRAPH_VERSION,
    bindings,
    configuration
  };
}

function requireBindings(env, names) {
  const missing = names.filter((name) => !env[name]);
  if (missing.length) throw new Error(`Worker is missing required bindings: ${missing.join(', ')}.`);
}

function createRepository(env) {
  requireBindings(env, ['OMELETTE_DB']);
  return new D1Repository(env.OMELETTE_DB);
}

function createReconciler(env, repository) {
  requireBindings(env, ['OMELETTE_TOKEN_ENCRYPTION_KEY']);
  return new CommentReconciler({
    repository,
    decryptPageToken: (record) => {
      if (!record?.token_ciphertext || !record?.token_iv) throw new Error('No hosted Page token is available.');
      return decryptToken(record.token_ciphertext, record.token_iv, env.OMELETTE_TOKEN_ENCRYPTION_KEY);
    }
  });
}

async function authenticateDevice(request, repository) {
  const connectionId = String(request.headers.get('x-omelette-connection') || '').trim();
  const authorization = String(request.headers.get('authorization') || '');
  const secret = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!connectionId || !secret) return null;
  const authorized = await repository.connectionAuthorized(connectionId, await sha256Hex(secret));
  return authorized ? connectionId : null;
}

async function createPostApi(env, pageRepository) {
  requireBindings(env, [
    'OMELETTE_DB',
    'OMELETTE_MEDIA_BUCKET',
    'OMELETTE_POST_WORKFLOW',
    'OMELETTE_CONTENT_ENCRYPTION_KEY'
  ]);
  await requireReceiptSchema(env.OMELETTE_DB);
  return new PostApi({
    pageRepository,
    postRepository: new PostRepository(env.OMELETTE_DB),
    mediaStore: new MediaStore(env.OMELETTE_MEDIA_BUCKET),
    workflow: env.OMELETTE_POST_WORKFLOW,
    encryptContent: (value) => encryptToken(value, env.OMELETTE_CONTENT_ENCRYPTION_KEY),
    decryptContent: (value, iv) => decryptToken(value, iv, env.OMELETTE_CONTENT_ENCRYPTION_KEY),
    fingerprintContent: (value) => hmacSha256Hex(env.OMELETTE_CONTENT_ENCRYPTION_KEY, value)
  });
}

async function handleHostedPostRequest(request, env, matchedRoute) {
  const pageRepository = createRepository(env);
  const connectionId = await authenticateDevice(request, pageRepository);
  if (!connectionId) {
    return json({ ok: false, code: 'unauthorized', message: 'Hosted connection authentication failed.' }, 401);
  }
  try {
    return await handlePostRoute(request, connectionId, matchedRoute, await createPostApi(env, pageRepository));
  } catch (error) {
    const requestedStatus = Number(error?.statusCode) || 0;
    const status = [400, 403, 404, 409].includes(requestedStatus) ? requestedStatus : 500;
    const message = status === 500 ? 'Hosted post request failed.' : String(error?.message || 'Hosted post request failed.');
    return json({ ok: false, code: String(error?.code || 'hosted-post-failed'), message }, status);
  }
}

async function handleCommentJob(request, env, commentJobId) {
  if (!['GET', 'PUT'].includes(request.method)) return json({ ok: false, message: 'Method not allowed.' }, 405);
  const repository = createRepository(env);
  const connectionId = await authenticateDevice(request, repository);
  if (!connectionId) return json({ ok: false, code: 'unauthorized', message: 'Hosted connection authentication failed.' }, 401);
  if (request.method === 'GET') {
    const job = await repository.getJob(connectionId, commentJobId);
    return job ? json({ ok: true, job: publicJob(job) }) : json({ ok: false, code: 'not-found', message: 'Comment job was not found.' }, 404);
  }
  const body = await request.json().catch(() => ({}));
  const pageId = String(body.pageId || '').trim();
  const commentText = String(body.commentText || body.firstComment || '').trim();
  if (!commentJobId || !pageId || !commentText) return json({ ok: false, message: 'commentJobId, pageId, and comment text are required.' }, 400);
  if (commentText.length > 5000) return json({ ok: false, message: 'First comments cannot exceed 5000 characters.' }, 400);
  if (!await repository.pageBelongsToConnection(connectionId, pageId)) return json({ ok: false, message: 'The Page is not part of this hosted connection.' }, 403);
  const job = await repository.upsertJob(connectionId, { ...body, commentJobId, pageId, commentText });
  return json({ ok: true, job: publicJob(job) });
}

async function handlePageSelection(request, env, pathConnectionId) {
  if (request.method !== 'PUT') return json({ ok: false, message: 'Method not allowed.' }, 405);
  const repository = createRepository(env);
  const connectionId = await authenticateDevice(request, repository);
  if (!connectionId || connectionId !== pathConnectionId) {
    return json({ ok: false, code: 'unauthorized', message: 'Hosted connection authentication failed.' }, 401);
  }
  const body = await request.json().catch(() => ({}));
  const pageIds = Array.isArray(body.pageIds) ? body.pageIds.map(String) : [];
  if (!pageIds.length || pageIds.length > 100) return json({ ok: false, message: 'Select between 1 and 100 Pages.' }, 400);
  for (const pageId of pageIds) {
    if (!await repository.pageBelongsToConnection(connectionId, pageId)) {
      return json({ ok: false, message: `Page ${pageId} is not part of this hosted connection.` }, 403);
    }
  }
  requireBindings(env, ['OMELETTE_TOKEN_ENCRYPTION_KEY']);
  const subscriptionResults = [];
  for (const pageId of pageIds) {
    const record = await repository.getPageToken(connectionId, pageId);
    const pageToken = record?.token_ciphertext && record?.token_iv
      ? await decryptToken(record.token_ciphertext, record.token_iv, env.OMELETTE_TOKEN_ENCRYPTION_KEY)
      : '';
    const result = { pageId, subscribed: false };
    if (pageToken) {
      try {
        await subscribePage(pageId, pageToken);
        result.subscribed = true;
      } catch (error) {
        result.errorCode = Number(error?.code) || null;
        result.errorMessage = String(error?.message || 'Page webhook subscription failed.')
          .replaceAll(pageToken, '<REDACTED>')
          .replaceAll(encodeURIComponent(pageToken), '<REDACTED>')
          .replace(/https?:\/\/\S+/g, '<URL>')
          .slice(0, 500);
      }
    } else {
      result.errorMessage = 'No stored Page token is available. Reconnect Facebook.';
    }
    subscriptionResults.push(result);
  }
  await repository.retainPages(connectionId, pageIds);
  return json({ ok: true, pageIds, subscriptionResults });
}

function verifyWebhookChallenge(url, env) {
  const valid = url.searchParams.get('hub.mode') === 'subscribe'
    && url.searchParams.get('hub.verify_token') === env.META_WEBHOOK_VERIFY_TOKEN;
  return valid
    ? new Response(url.searchParams.get('hub.challenge') || '', { status: 200 })
    : new Response('Forbidden', { status: 403 });
}

async function receiveWebhook(request, env, ctx) {
  requireBindings(env, ['META_APP_SECRET', 'OMELETTE_DB']);
  const rawBody = new Uint8Array(await request.arrayBuffer());
  const valid = await verifyWebhookSignature(rawBody, request.headers.get('x-hub-signature-256'), env.META_APP_SECRET);
  if (!valid) return json({ ok: false, message: 'Invalid webhook signature.' }, 403);
  const repository = createRepository(env);
  const fingerprint = await sha256Hex(new TextDecoder().decode(rawBody));
  if (!await repository.recordWebhook(fingerprint)) return json({ ok: true, duplicate: true });
  const payload = JSON.parse(new TextDecoder().decode(rawBody));
  ctx.waitUntil(processWebhookPublications(repository, extractFeedPublications(payload), env));
  return json({ ok: true });
}

async function processWebhookPublications(repository, publications, env) {
  for (const publication of publications) await repository.markWebhookPublication(publication.pageId, publication.postId);
  await reconcileDueJobs(env, repository);
}

async function reconcileDueJobs(env, repository = createRepository(env)) {
  const reconciler = createReconciler(env, repository);
  const jobs = await repository.leaseDueJobs();
  for (const job of jobs) await reconciler.run(job);
  await repository.cleanup();
}

async function repairArmedPostWorkflows(env) {
  requireBindings(env, ['OMELETTE_DB', 'OMELETTE_POST_WORKFLOW']);
  const repository = new PostRepository(env.OMELETTE_DB);
  const jobs = await repository.listArmedWorkflowRepairs();
  for (const job of jobs) {
    await ensureWorkflowInstance(env.OMELETTE_POST_WORKFLOW, {
      id: job.workflow_instance_id,
      params: {
        connectionId: job.connection_id,
        postJobId: job.post_job_id,
        scheduleRevision: Number(job.schedule_revision)
      }
    });
  }
  return jobs.length;
}

async function handleMetaCallback(request, env) {
  requireBindings(env, [
    'META_APP_ID',
    'META_APP_SECRET',
    'META_REDIRECT_URI',
    'META_WEBHOOK_VERIFY_TOKEN',
    'OMELETTE_AUTH_HANDOFF',
    'OMELETTE_DB',
    'OMELETTE_TOKEN_ENCRYPTION_KEY'
  ]);
  const url = new URL(request.url);
  if (url.searchParams.get('error')) {
    return html(`Meta login failed: ${url.searchParams.get('error_description') || url.searchParams.get('error')}`, 400);
  }
  const code = String(url.searchParams.get('code') || '');
  const state = String(url.searchParams.get('state') || '');
  if (!code || !state) return html('Missing Meta OAuth code or state.', 400);

  const shortToken = await exchangeCodeForToken(env, code);
  const longToken = await exchangeLongLivedToken(env, shortToken.access_token).catch(() => null);
  const userAccessToken = longToken?.access_token || shortToken.access_token;
  const pages = mergePages(await fetchPages(userAccessToken), await fetchBusinessPages(userAccessToken));
  if (!pages.length) return html('Meta login succeeded, but no Facebook Pages with usable Page tokens were returned.', 400);

  const repository = createRepository(env);
  const connectionId = crypto.randomUUID();
  const connectionSecret = randomSecret();
  await repository.createConnection({ id: connectionId, secretHash: await sha256Hex(connectionSecret) });
  for (const page of pages) {
    const encrypted = await encryptToken(page.access_token, env.OMELETTE_TOKEN_ENCRYPTION_KEY);
    await repository.upsertPage({
      connectionId,
      pageId: page.id,
      pageName: page.name,
      ciphertext: encrypted.ciphertext,
      iv: encrypted.iv
    });
  }

  const handoff = crypto.randomUUID();
  await env.OMELETTE_AUTH_HANDOFF.put(handoff, JSON.stringify({
    state,
    userAccessToken,
    longLivedUserAccessToken: userAccessToken,
    userTokenIsLongLived: Boolean(longToken?.access_token),
    expiresIn: longToken?.expires_in || shortToken.expires_in || null,
    grantedScopes: String(shortToken.scope || longToken?.scope || '').split(',').filter(Boolean),
    pages,
    defaultPageId: pages[0].id,
    connectionId,
    connectionSecret,
    subscriptionResults: []
  }), { expirationTtl: HANDOFF_TTL_SECONDS });

  const localUrl = new URL('http://localhost:45120/omelette-auth-complete');
  localUrl.searchParams.set('handoff', handoff);
  localUrl.searchParams.set('state', state);
  return Response.redirect(localUrl.toString(), 302);
}

async function handleHandoffRedeem(request, env) {
  requireBindings(env, ['OMELETTE_AUTH_HANDOFF']);
  if (request.method !== 'POST') return json({ ok: false, message: 'Method not allowed.' }, 405);
  const contentType = request.headers.get('content-type') || '';
  const body = contentType.includes('application/json')
    ? await request.json().catch(() => ({}))
    : Object.fromEntries(new URLSearchParams(await request.text()).entries());
  const handoff = String(body.handoff || '');
  const state = String(body.state || '');
  const raw = handoff ? await env.OMELETTE_AUTH_HANDOFF.get(handoff) : null;
  if (!raw) return json({ ok: false, message: 'Handoff expired or was already redeemed.' }, 404);
  const payload = JSON.parse(raw);
  if (!state || payload.state !== state) return json({ ok: false, message: 'Handoff state mismatch.' }, 403);
  await env.OMELETTE_AUTH_HANDOFF.delete(handoff);
  delete payload.state;
  return json({ ok: true, ...payload });
}

async function exchangeCodeForToken(env, code) {
  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`);
  url.searchParams.set('client_id', env.META_APP_ID);
  url.searchParams.set('client_secret', env.META_APP_SECRET);
  url.searchParams.set('redirect_uri', env.META_REDIRECT_URI);
  url.searchParams.set('code', code);
  return fetchGraphJson(url);
}

async function exchangeLongLivedToken(env, accessToken) {
  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`);
  url.searchParams.set('grant_type', 'fb_exchange_token');
  url.searchParams.set('client_id', env.META_APP_ID);
  url.searchParams.set('client_secret', env.META_APP_SECRET);
  url.searchParams.set('fb_exchange_token', accessToken);
  return fetchGraphJson(url);
}

async function fetchPages(userAccessToken) {
  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/me/accounts`);
  url.searchParams.set('fields', 'id,name,access_token,tasks');
  url.searchParams.set('limit', '100');
  url.searchParams.set('access_token', userAccessToken);
  const payload = await fetchGraphJson(url).catch(() => ({ data: [] }));
  return (payload.data || []).filter((page) => page.id && page.access_token);
}

async function fetchBusinessPages(userAccessToken) {
  const businesses = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/me/businesses`);
  businesses.searchParams.set('fields', 'id,name');
  businesses.searchParams.set('limit', '100');
  businesses.searchParams.set('access_token', userAccessToken);
  const payload = await fetchGraphJson(businesses).catch(() => ({ data: [] }));
  const pages = [];
  for (const business of payload.data || []) {
    const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${business.id}/owned_pages`);
    url.searchParams.set('fields', 'id,name,access_token');
    url.searchParams.set('limit', '100');
    url.searchParams.set('access_token', userAccessToken);
    const result = await fetchGraphJson(url).catch(() => ({ data: [] }));
    pages.push(...(result.data || []).filter((page) => page.id && page.access_token));
  }
  return pages;
}

function mergePages(...lists) {
  const pages = new Map();
  lists.flat().forEach((page) => {
    if (page?.id && page?.access_token) pages.set(String(page.id), { ...page, id: String(page.id), name: String(page.name || 'Untitled Page') });
  });
  return [...pages.values()];
}

async function subscribePage(pageId, pageToken) {
  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${pageId}/subscribed_apps`);
  const body = new URLSearchParams({ subscribed_fields: 'feed', access_token: pageToken });
  const response = await fetch(url.toString(), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.error || payload.success !== true) {
    const error = new Error(payload?.error?.message || 'Page webhook subscription failed.');
    error.code = Number(payload?.error?.code) || null;
    throw error;
  }
  return payload;
}

async function fetchGraphJson(url) {
  const response = await fetch(url.toString(), { headers: { Accept: 'application/json' } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.error) throw new Error(payload?.error?.message || `Meta returned HTTP ${response.status}.`);
  return payload;
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

function html(message, status = 200) {
  const safe = String(message || '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return new Response(`<h1>${safe}</h1>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

export {
  handleCommentJob,
  handleMetaCallback,
  handlePageSelection,
  repairArmedPostWorkflows,
  reconcileDueJobs,
  receiveWebhook,
  verifyWebhookChallenge
};
