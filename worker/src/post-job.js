export const POST_JOB_STATES = Object.freeze([
  'receiving',
  'ready',
  'armed',
  'waiting',
  'publishing',
  'reconciling',
  'live',
  'commenting',
  'completed',
  'retrying',
  'reconnect-required',
  'failed-needs-attention',
  'cancelled',
  'superseded'
]);

const TERMINAL_STATES = new Set([
  'completed',
  'failed-needs-attention',
  'cancelled',
  'superseded'
]);

const SAFE_TO_CLOSE_STATES = new Set(['armed', 'waiting', 'live', 'commenting', 'completed']);

const TRANSITIONS = new Map([
  ['receiving', new Set(['ready', 'cancelled', 'superseded', 'failed-needs-attention'])],
  ['ready', new Set(['armed', 'cancelled', 'superseded', 'failed-needs-attention'])],
  ['armed', new Set(['waiting', 'retrying', 'reconnect-required', 'cancelled', 'superseded'])],
  ['waiting', new Set(['publishing', 'retrying', 'reconnect-required', 'failed-needs-attention', 'cancelled', 'superseded'])],
  ['publishing', new Set(['reconciling', 'live', 'retrying', 'reconnect-required', 'failed-needs-attention'])],
  ['reconciling', new Set(['live', 'retrying', 'reconnect-required', 'failed-needs-attention'])],
  ['live', new Set(['commenting', 'completed', 'retrying', 'reconnect-required', 'failed-needs-attention'])],
  ['commenting', new Set(['completed', 'retrying', 'reconnect-required', 'failed-needs-attention'])],
  ['retrying', new Set(['waiting', 'publishing', 'reconciling', 'commenting', 'reconnect-required', 'failed-needs-attention', 'cancelled', 'superseded'])],
  ['reconnect-required', new Set(['ready', 'armed', 'retrying', 'cancelled', 'superseded'])]
]);

function requiredIdentifier(value, name) {
  const normalized = String(value || '').trim();
  if (!normalized) {
    throw new Error(`${name} is required.`);
  }
  return normalized;
}

function requiredRevision(value) {
  const revision = Number(value);
  if (!Number.isInteger(revision) || revision < 1) {
    throw new Error('scheduleRevision must be a positive integer.');
  }
  return revision;
}

function safeIdentifier(value) {
  return value.replace(/[^a-zA-Z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
}

export function canTransitionPostJob(from, to) {
  return TRANSITIONS.get(String(from || ''))?.has(String(to || '')) === true;
}

export function buildPostJobIdempotencyKey({ connectionId, postJobId, scheduleRevision } = {}) {
  return `${requiredIdentifier(connectionId, 'connectionId')}:${requiredIdentifier(postJobId, 'postJobId')}:r${requiredRevision(scheduleRevision)}`;
}

export function buildWorkflowInstanceId(input = {}) {
  const key = buildPostJobIdempotencyKey(input).replaceAll(':', '-');
  return `omelette-${safeIdentifier(key)}`;
}

export function isTerminalPostJobState(state) {
  return TERMINAL_STATES.has(String(state || ''));
}

export function isActivePostJobState(state) {
  const normalized = String(state || '');
  return POST_JOB_STATES.includes(normalized) && !isTerminalPostJobState(normalized);
}

export function isPostJobSafeToClose(job = {}) {
  return SAFE_TO_CLOSE_STATES.has(String(job.status || '')) &&
    job.mediaVerified === true &&
    Boolean(String(job.workflowInstanceId || '').trim());
}
