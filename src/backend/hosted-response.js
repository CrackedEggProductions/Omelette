// Shared limits for the small JSON acknowledgements/status records from our worker.
const MAX_RESPONSE_BYTES = 1024 * 1024;

function normalizeHostedBaseUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return '';
    return url.href.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function responseError(code, message, response) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = Number(response?.status) || 0;
  return error;
}

async function readJson(response, signal) {
  const rejectResponse = (code, message) => responseError(code, message, response);
  const contentLength = Number(response.headers?.get('content-length'));
  if (contentLength > MAX_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw rejectResponse('OMELETTE_HOSTED_RESPONSE_TOO_LARGE', 'Hosted service response exceeded its size limit.');
  }
  const reader = response.body?.getReader();
  if (!reader) {
    if (!response.ok) return {};
    throw rejectResponse('OMELETTE_HOSTED_INVALID_RESPONSE', 'Hosted service returned an invalid JSON response.');
  }
  const chunks = [];
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        cancel();
        throw rejectResponse('OMELETTE_HOSTED_RESPONSE_TOO_LARGE', 'Hosted service response exceeded its size limit.');
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  try {
    const payload = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid object');
    return payload;
  } catch {
    // A proxy's non-JSON error must still preserve the HTTP authentication/rate-limit status.
    if (!response.ok) return {};
    throw rejectResponse('OMELETTE_HOSTED_INVALID_RESPONSE', 'Hosted service returned an invalid JSON response.');
  }
}

async function fetchHostedJson(fetchImpl, url, options, { signal, timeoutMs, timeoutCode, serviceName }) {
  const controller = new AbortController();
  let timedOut = false;
  let response;
  const abort = () => controller.abort();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    controller.signal.throwIfAborted();
    response = await fetchImpl(url, { ...options, signal: controller.signal, redirect: 'manual' });
    controller.signal.throwIfAborted();
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel().catch(() => {});
      throw responseError('OMELETTE_HOSTED_REDIRECT', 'Hosted service redirects are not permitted.', response);
    }
    return { response, payload: await readJson(response, controller.signal) };
  } catch (error) {
    if (controller.signal.aborted) {
      if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
      const aborted = new Error(timedOut
        ? `${serviceName} timed out after ${timeoutMs} ms.`
        : `${serviceName} request was cancelled.`);
      aborted.name = timedOut ? 'Error' : 'AbortError';
      aborted.code = timedOut ? timeoutCode : 'ABORT_ERR';
      aborted.retryable = timedOut;
      throw aborted;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

module.exports = { MAX_RESPONSE_BYTES, normalizeHostedBaseUrl, fetchHostedJson };
