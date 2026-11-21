const { normalizeHostedBaseUrl, fetchHostedJson } = require('./hosted-response');
const { resolveHostedWorkerBaseUrl } = require('./hosted-comment-client');

const DEFAULT_TIMEOUT_MS = 30_000;
const POST_JOB_PATH = '/omelette/post-jobs';

function requiredText(value, name) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new Error(`${name} is required.`);
  return normalized;
}

function requiredInteger(value, name, minimum = 0) {
  const normalized = Number(value);
  if (!Number.isInteger(normalized) || normalized < minimum) {
    throw new Error(`${name} must be an integer greater than or equal to ${minimum}.`);
  }
  return normalized;
}

function createHostedError(response, payload = {}) {
  const error = new Error(String(payload.message || `Hosted post service returned HTTP ${response.status}.`));
  error.statusCode = Number(response.status) || 0;
  error.code = String(payload.code || '').trim();
  error.retryable = payload.retryable === true || error.statusCode === 429 || error.statusCode >= 500;
  return error;
}

class HostedPostClient {
  constructor({ baseUrl, connectionId, connectionSecret, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.baseUrl = normalizeHostedBaseUrl(baseUrl);
    this.connectionId = String(connectionId || '').trim();
    this.connectionSecret = String(connectionSecret || '').trim();
    this.fetchImpl = fetchImpl;
    this.timeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 && Number(timeoutMs) <= 2_147_483_647 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
  }

  get configured() {
    return Boolean(this.baseUrl && this.connectionId && this.connectionSecret && typeof this.fetchImpl === 'function');
  }

  revisionPath(postJobId, scheduleRevision) {
    const jobId = requiredText(postJobId, 'postJobId');
    const revision = requiredInteger(scheduleRevision, 'scheduleRevision', 1);
    return `${POST_JOB_PATH}/${encodeURIComponent(jobId)}/revisions/${revision}`;
  }

  putRevision(postJobId, scheduleRevision, payload = {}, { signal } = {}) {
    return this.request(this.revisionPath(postJobId, scheduleRevision), { method: 'PUT', json: payload, signal });
  }

  putMedia(postJobId, scheduleRevision, mediaIndex, media = {}, { signal } = {}) {
    const pathname = `${this.revisionPath(postJobId, scheduleRevision)}/media/${requiredInteger(mediaIndex, 'mediaIndex')}`;
    const bytes = media.bytes instanceof Uint8Array ? media.bytes : new Uint8Array(media.bytes || []);
    return this.request(pathname, {
      method: 'PUT',
      signal,
      body: bytes,
      headers: {
        'Content-Type': requiredText(media.mimeType, 'mimeType'),
        'X-Omelette-Byte-Size': String(requiredInteger(media.byteSize, 'byteSize')),
        'X-Omelette-Sha256': requiredText(media.sha256, 'sha256')
      }
    });
  }

  arm(postJobId, scheduleRevision, { signal } = {}) {
    return this.request(`${this.revisionPath(postJobId, scheduleRevision)}/arm`, { method: 'POST', signal });
  }

  cancel(postJobId, scheduleRevision, { signal } = {}) {
    return this.request(`${this.revisionPath(postJobId, scheduleRevision)}/cancel`, { method: 'POST', signal });
  }

  getRevision(postJobId, scheduleRevision, { signal } = {}) {
    return this.request(this.revisionPath(postJobId, scheduleRevision), { signal });
  }

  async request(pathname, { method = 'GET', json, body, headers = {}, signal } = {}) {
    if (!this.configured) throw new Error('Hosted post delivery is not configured.');
    const requestHeaders = {
      Accept: 'application/json',
      Authorization: `Bearer ${this.connectionSecret}`,
      'X-Omelette-Connection': this.connectionId,
      ...headers
    };
    if (json !== undefined) requestHeaders['Content-Type'] = 'application/json';
    const { response, payload } = await fetchHostedJson(this.fetchImpl, `${this.baseUrl}${pathname}`, {
      method,
      headers: requestHeaders,
      body: json === undefined ? body : JSON.stringify(json)
    }, {
      signal,
      timeoutMs: this.timeoutMs,
      timeoutCode: 'OMELETTE_HOSTED_POST_TIMEOUT',
      serviceName: 'Hosted post service'
    });
    if (!response.ok || payload.ok === false) throw createHostedError(response, payload);
    return payload;
  }
}

function createHostedPostClient(config = {}, options = {}) {
  return new HostedPostClient({
    baseUrl: resolveHostedWorkerBaseUrl(config),
    connectionId: config.connectionId,
    connectionSecret: config.connectionSecret,
    ...options
  });
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  POST_JOB_PATH,
  HostedPostClient,
  createHostedPostClient
};
