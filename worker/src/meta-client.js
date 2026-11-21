export const GRAPH_VERSION = 'v26.0';

function graphError(response, payload) {
  const detail = payload?.error || {};
  const error = new Error(String(detail.error_user_msg || detail.message || `Meta returned HTTP ${response.status}.`));
  error.statusCode = response.status;
  error.graphCode = Number(detail.code) || 0;
  error.graphSubcode = Number(detail.error_subcode) || 0;
  error.isTransient = detail.is_transient === true;
  error.hasGraphError = Boolean(payload?.error && Number(detail.code) > 0);
  error.fbTraceId = String(detail.fbtrace_id || '');
  error.retryAfter = response.headers.get('retry-after') || '';
  return error;
}

export function isDefiniteMetaRejection(error = {}) {
  const status = Number(error.statusCode);
  return status >= 400 && status < 500 && status !== 408 &&
    error.hasGraphError === true && Number(error.graphCode) > 0 && error.isTransient !== true;
}

const MAX_GET_RESPONSE_BYTES = 2 * 1024 * 1024;

function invalidReadResponse() {
  return Object.assign(new Error('Meta returned an invalid JSON response.'), { code: 'OMELETTE_META_RESPONSE_INVALID', isTransient: true });
}

async function readBoundedJson(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) throw invalidReadResponse();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let bytes = 0;
  let text = '';
  const decoder = new TextDecoder();
  try {
    if (Number(response.headers.get('content-length')) > MAX_GET_RESPONSE_BYTES) {
      throw Object.assign(new Error('Meta response exceeded the read limit.'), { code: 'OMELETTE_META_RESPONSE_TOO_LARGE' });
    }
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_GET_RESPONSE_BYTES) {
        throw Object.assign(new Error('Meta response exceeded the read limit.'), { code: 'OMELETTE_META_RESPONSE_TOO_LARGE' });
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    let payload;
    try { payload = JSON.parse(text); } catch { throw invalidReadResponse(); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalidReadResponse();
    return payload;
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function normalizeFetchImpl(fetchImpl) {
  if (typeof fetchImpl !== 'function') return fetch;
  return fetchImpl.bind(globalThis);
}

export class MetaClient {
  constructor({ accessToken, fetchImpl = fetch, graphVersion = GRAPH_VERSION } = {}) {
    this.accessToken = String(accessToken || '');
    this.fetchImpl = normalizeFetchImpl(fetchImpl);
    this.graphVersion = graphVersion;
  }

  async request(pathname, { method = 'GET', params = {} } = {}) {
    const url = new URL(`https://graph.facebook.com/${this.graphVersion}/${String(pathname).replace(/^\/+/, '')}`);
    const values = { ...params, access_token: this.accessToken };
    let body;
    if (method === 'GET') {
      Object.entries(values).forEach(([key, value]) => {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
      });
    } else {
      body = new URLSearchParams();
      Object.entries(values).forEach(([key, value]) => {
        if (value !== undefined && value !== null && value !== '') body.set(key, String(value));
      });
    }
    const signal = method === 'GET' ? AbortSignal.timeout(15_000) : null;
    const response = await this.fetchImpl(url.toString(), {
      method,
      headers: method === 'GET' ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      ...(signal ? { signal, redirect: 'manual' } : {})
    });
    if (signal && ((response.status >= 300 && response.status < 400) || response.redirected)) {
      void response.body?.cancel().catch(() => {});
      throw Object.assign(new Error('Meta lookup redirects are not permitted.'), {
        code: 'OMELETTE_META_REDIRECT', statusCode: response.status
      });
    }
    const payload = signal ? await readBoundedJson(response, signal).catch((error) => {
      // An intermediary error page cannot erase an authoritative HTTP failure.
      // Size, redirect and cancellation failures retain their own protections.
      if (!response.ok && error.code === 'OMELETTE_META_RESPONSE_INVALID') throw graphError(response, {});
      throw error;
    }) : await response.json().catch(() => ({}));
    if (!response.ok || payload.error) throw graphError(response, payload);
    return payload;
  }

  async postBody(pathname, body) {
    const url = new URL(`https://graph.facebook.com/${this.graphVersion}/${String(pathname).replace(/^\/+/, '')}`);
    const response = await this.fetchImpl(url.toString(), { method: 'POST', headers: { Accept: 'application/json' }, body });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.error) throw graphError(response, payload);
    return payload;
  }

  publishTextPost(pageId, message) {
    return this.request(`${pageId}/feed`, {
      method: 'POST',
      params: { message: String(message || ''), published: 'true' }
    });
  }

  publishPhoto(pageId, { caption = '', bytes, mimeType, filename = 'image' } = {}) {
    const body = new FormData();
    body.set('access_token', this.accessToken);
    body.set('caption', String(caption || ''));
    body.set('published', 'true');
    body.set('source', new Blob([bytes], { type: mimeType }), filename);
    return this.postBody(`${pageId}/photos`, body);
  }

  uploadPhotoAttachment(pageId, { bytes, mimeType, filename = 'image' } = {}) {
    const body = new FormData();
    body.set('access_token', this.accessToken);
    body.set('published', 'false');
    body.set('source', new Blob([bytes], { type: mimeType }), filename);
    return this.postBody(`${pageId}/photos`, body);
  }

  publishMultiPhotoFeed(pageId, { message = '', photoIds = [] } = {}) {
    const body = new URLSearchParams();
    body.set('access_token', this.accessToken);
    body.set('message', String(message || ''));
    body.set('published', 'true');
    for (const photoId of photoIds) {
      body.append('attached_media', JSON.stringify({ media_fbid: String(photoId) }));
    }
    return this.postBody(`${pageId}/feed`, body);
  }

  lookupPost(postId) {
    return this.request(postId, { params: { fields: 'id,message,created_time,is_hidden,is_published,permalink_url,attachments{target{id}}' } });
  }

  async publishedPosts(pageId, since) {
    const data = [];
    const seen = new Set();
    let after;
    for (let page = 0; page < 4; page += 1) {
      const payload = await this.request(`${pageId}/published_posts`, {
        params: { fields: 'id,message,created_time,is_hidden,is_published,permalink_url,attachments{target{id}}', limit: 50, since, after }
      });
      if (!Array.isArray(payload?.data)) {
        throw Object.assign(new Error('Meta returned an invalid post list.'), { code: 'OMELETTE_POST_SCAN_INVALID' });
      }
      data.push(...payload.data.slice(0, 50));
      if (!payload.paging?.next && payload.data.length <= 50) return { data, scanIncomplete: false };
      after = payload.paging?.cursors?.after;
      if (typeof after !== 'string' || !after || after.length > 4096 || seen.has(after) || payload.data.length > 50) break;
      seen.add(after);
    }
    return { data, scanIncomplete: true };
  }

  comments(postId) {
    return this.request(`${postId}/comments`, {
      params: { fields: 'id,message,created_time,from{id,name}', filter: 'stream', order: 'reverse_chronological', limit: 100 }
    });
  }

  createComment(postId, message) {
    return this.request(`${postId}/comments`, { method: 'POST', params: { message } });
  }

  lookupComment(commentId) {
    return this.request(commentId, { params: { fields: 'id,message,created_time,from{id,name},parent{id}' } });
  }
}
