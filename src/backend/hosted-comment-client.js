const { normalizeHostedBaseUrl, fetchHostedJson } = require('./hosted-response');

const DEFAULT_TIMEOUT_MS = 30_000;
const COMMENT_JOB_PATH = '/omelette/comment-jobs';

function resolveHostedWorkerBaseUrl(config = {}) {
  const explicit = String(config.hostedWorkerUrl || '').trim();
  if (explicit) {
    const target = new URL(explicit);
    return target.protocol === 'https:' ? target.origin : '';
  }
  const redirectUri = String(config.redirectUri || '').trim();
  if (!redirectUri || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(?:\/|$)/i.test(redirectUri)) {
    return '';
  }
  const target = new URL(redirectUri);
  return target.protocol === 'https:' ? target.origin : '';
}

function createHostedError(response, payload = {}) {
  const error = new Error(String(payload.message || `Hosted comment service returned HTTP ${response.status}.`));
  error.statusCode = Number(response.status) || 0;
  error.code = String(payload.code || '').trim();
  error.retryable = payload.retryable === true || error.statusCode === 429 || error.statusCode >= 500;
  return error;
}

class HostedCommentClient {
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

  async upsertJob(job = {}, { signal } = {}) {
    const jobId = String(job.commentJobId || job.jobId || '').trim();
    if (!jobId) {
      throw new Error('Hosted first-comment registration requires a comment job ID.');
    }
    return this._request(`${COMMENT_JOB_PATH}/${encodeURIComponent(jobId)}`, {
      method: 'PUT',
      signal,
      body: { ...job, commentJobId: jobId }
    });
  }

  async getJob(jobId, { signal } = {}) {
    const normalized = String(jobId || '').trim();
    if (!normalized) {
      throw new Error('Hosted first-comment status requires a comment job ID.');
    }
    return this._request(`${COMMENT_JOB_PATH}/${encodeURIComponent(normalized)}`, { signal });
  }

  async _request(pathname, { method = 'GET', body, signal } = {}) {
    if (!this.configured) {
      throw new Error('Hosted first-comment delivery is not configured.');
    }
    const { response, payload } = await fetchHostedJson(this.fetchImpl, `${this.baseUrl}${pathname}`, {
      method,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${this.connectionSecret}`,
        'Content-Type': 'application/json',
        'X-Omelette-Connection': this.connectionId
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    }, {
      signal,
      timeoutMs: this.timeoutMs,
      timeoutCode: 'OMELETTE_HOSTED_TIMEOUT',
      serviceName: 'Hosted comment service'
    });
    if (!response.ok || payload.ok === false) throw createHostedError(response, payload);
    return payload;
  }
}

function createHostedCommentClient(config = {}, options = {}) {
  return new HostedCommentClient({
    baseUrl: resolveHostedWorkerBaseUrl(config),
    connectionId: config.connectionId,
    connectionSecret: config.connectionSecret,
    ...options
  });
}

module.exports = {
  COMMENT_JOB_PATH,
  DEFAULT_TIMEOUT_MS,
  HostedCommentClient,
  createHostedCommentClient,
  resolveHostedWorkerBaseUrl
};
