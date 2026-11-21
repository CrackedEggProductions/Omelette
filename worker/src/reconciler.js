import { MetaClient, isDefiniteMetaRejection } from './meta-client.js';

export const RETRY_MINUTES = [1, 2, 5, 10, 15, 30, 60, 120, 240];

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

export function extractFeedPublications(payload = {}) {
  const publications = [];
  for (const entry of asArray(payload.entry)) {
    for (const change of asArray(entry.changes)) {
      if (change.field !== 'feed') continue;
      const postId = String(change?.value?.post_id || change?.value?.post?.id || '').trim();
      if (postId) publications.push({ pageId: String(entry.id || ''), postId });
    }
  }
  return publications;
}

export function matchesPageComment(comment = {}, job = {}) {
  comment = comment || {};
  return Boolean(comment.id)
    && String(comment.message || '') === String(job.comment_text || job.commentText || '')
    && String(comment?.from?.id || '') === String(job.page_id || job.pageId || '');
}

export function selectPublishedPost(posts = [], job = {}) {
  const scheduledPostId = String(job.scheduled_post_id || job.scheduledPostId || '');
  const scheduledObjectId = String(job.scheduled_object_id || job.scheduledObjectId || '');
  const message = String(job.post_message || job.postMessage || '');
  const scheduledMs = Number(job.scheduled_publish_time || job.scheduledPublishTime || 0) * 1000;
  return asArray(posts).find((post) => {
    if (!post?.id || post.is_published === false || post.is_hidden === true) return false;
    if (scheduledPostId && [post.id, post.post_id].includes(scheduledPostId)) return true;
    if (scheduledObjectId && asArray(post?.attachments?.data).some((item) => String(item?.target?.id || '') === scheduledObjectId)) return true;
    const createdMs = Date.parse(post.created_time || '');
    const withinWindow = Number.isFinite(createdMs) && scheduledMs > 0 && Math.abs(createdMs - scheduledMs) <= 30 * 60_000;
    return Boolean(message) && withinWindow && String(post.message || '') === message;
  }) || null;
}

export function classifyFailure(error = {}) {
  if (Number(error.graphCode) === 190 || [401, 403].includes(Number(error.statusCode))) return 'reconnect-required';
  if (error.isTransient || Number(error.statusCode) === 429 || Number(error.statusCode) >= 500 || Number(error.graphCode) === 2) return 'retrying';
  if (['AbortError', 'TimeoutError'].includes(error.name) || /timeout|network|reset/i.test(String(error.message || ''))) return 'retrying';
  return 'failed-needs-attention';
}

export function nextRetryAt(attemptCount, now = Date.now()) {
  const minutes = RETRY_MINUTES[Math.min(Math.max(Number(attemptCount) || 0, 0), RETRY_MINUTES.length - 1)];
  return new Date(now + minutes * 60_000).toISOString();
}

export function retryWindowExpired(job = {}, now = Date.now()) {
  const createdAt = Date.parse(job.created_at || job.createdAt || '');
  const scheduledAt = Number(job.scheduled_publish_time || job.scheduledPublishTime || 0) * 1000;
  const windowStart = Math.max(Number.isFinite(createdAt) ? createdAt : 0, Number.isFinite(scheduledAt) ? scheduledAt : 0);
  return windowStart > 0 && now - windowStart >= 24 * 60 * 60_000;
}

export class CommentReconciler {
  constructor({ repository, decryptPageToken, fetchImpl = fetch, now = () => Date.now() } = {}) {
    this.repository = repository;
    this.decryptPageToken = decryptPageToken;
    this.fetchImpl = fetchImpl;
    this.now = now;
  }

  async run(job) {
    // A webhook/lease may carry an older snapshot than a previous accepted write.
    job = await this.repository.getJob(job.connection_id, job.comment_job_id) || job;
    if (['completed', 'cancelled', 'failed-needs-attention', 'reconnect-required'].includes(job.status)) return job;
    if (retryWindowExpired(job, this.now())) {
      return this.repository.fail(job, 'failed-needs-attention', 'First-comment delivery exceeded the 24-hour retry window.');
    }
    try {
      const tokenRecord = await this.repository.getPageToken(job.connection_id, job.page_id);
      const accessToken = await this.decryptPageToken(tokenRecord);
      const meta = new MetaClient({ accessToken, fetchImpl: this.fetchImpl });
      const post = await this.resolvePost(meta, job);
      if (!post) return this.repository.retry(job, 'Facebook has not exposed a published post yet.', nextRetryAt(job.attempt_count, this.now()));
      await this.repository.markPublished(job, post.id);
      if (job.published_comment_id) {
        const confirmed = await meta.lookupComment(job.published_comment_id).catch(() => null);
        if (matchesPageComment(confirmed, job)) return this.repository.complete(job, post.id, confirmed.id);
      }
      const existing = asArray((await meta.comments(post.id)).data).find((comment) => matchesPageComment(comment, job));
      if (existing) return this.repository.complete(job, post.id, existing.id);
      if (!await this.repository.claimCommentWrite(job)) {
        return this.repository.retry(job, 'An earlier comment write is unresolved; no second write will be attempted.', nextRetryAt(job.attempt_count, this.now()));
      }
      let created;
      try {
        created = await meta.createComment(post.id, job.comment_text);
      } catch (error) {
        if (isDefiniteMetaRejection(error)) await this.repository.rejectCommentWrite(job);
        throw error;
      }
      if (!created?.id) {
        return this.repository.retry(job, 'Meta accepted the comment without returning an ID; reconciling before another write.', nextRetryAt(job.attempt_count, this.now()));
      }
      await this.repository.recordCommentReceipt(job, created.id);
      const confirmed = await meta.lookupComment(created.id).catch(() => null);
      if (!matchesPageComment(confirmed, job)) {
        return this.repository.retry(job, 'Meta has not exposed the created comment for verification; reconciling before another write.', nextRetryAt(job.attempt_count, this.now()));
      }
      return this.repository.complete(job, post.id, confirmed.id);
    } catch (error) {
      const latest = await this.repository.getJob(job.connection_id, job.comment_job_id);
      const state = latest?.published_comment_id || Number(latest?.comment_write_ambiguous) === 1
        ? 'retrying' : classifyFailure(error);
      if (state === 'retrying') return this.repository.retry(job, error.message, nextRetryAt(job.attempt_count, this.now()));
      return this.repository.fail(job, state, error.message);
    }
  }

  async resolvePost(meta, job) {
    for (const candidate of [job.published_post_id, job.scheduled_post_id].filter(Boolean)) {
      const post = await meta.lookupPost(candidate).catch(() => null);
      if (post?.id && post.is_published === true && post.is_hidden !== true) return post;
    }
    const scheduled = Number(job.scheduled_publish_time || 0);
    const since = Math.max(0, scheduled - 3600);
    const payload = await meta.publishedPosts(job.page_id, since);
    return selectPublishedPost(payload.data, job);
  }
}
