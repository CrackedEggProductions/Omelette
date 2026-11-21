import { matchesPageComment } from './reconciler.js';
import { isDefiniteMetaRejection } from './meta-client.js';

const RETRY_DELAY = '5 minutes';
const RETRY_WINDOW_MS = 60 * 60_000;
const COMMENT_RETRY_WINDOW_MS = 24 * 60 * 60_000;
const TERMINAL_STATES = new Set(['completed', 'cancelled', 'superseded', 'reconnect-required', 'failed-needs-attention']);

function requiredText(value, name) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new Error(`${name} is required.`);
  return normalized;
}

function requiredRevision(value) {
  const revision = Number(value);
  if (!Number.isInteger(revision) || revision < 1) throw new Error('scheduleRevision must be a positive integer.');
  return revision;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function attachmentIds(post = {}) {
  return asArray(post?.attachments?.data).map((entry) => String(entry?.target?.id || '')).filter(Boolean);
}

export function selectCanonicalPost(posts = [], { job = {}, caption = '', mediaObjectIds = [] } = {}) {
  const expectedCaption = String(caption || '');
  const scheduledMs = Date.parse(job.scheduled_at_utc || '');
  const candidates = [...new Map(asArray(posts).filter((post) => {
    if (!post?.id || post.is_published === false || post.is_hidden === true) return false;
    const createdMs = Date.parse(post.created_time || '');
    return Number.isFinite(createdMs) && Number.isFinite(scheduledMs) && Math.abs(createdMs - scheduledMs) <= 30 * 60_000;
  }).map((post) => [String(post.id), post])).values()];
  const mediaMatches = candidates.filter((post) => mediaObjectIds.length > 0 &&
    mediaObjectIds.every((id) => attachmentIds(post).includes(String(id))));
  const matches = mediaObjectIds.length ? mediaMatches : candidates.filter((post) =>
    Boolean(expectedCaption) && String(post.message || '') === expectedCaption);
  if (matches.length > 1) {
    throw Object.assign(new Error('Multiple Facebook posts match this scheduled item. Publication remains unconfirmed.'), {
      code: 'OMELETTE_POST_MATCH_AMBIGUOUS'
    });
  }
  return matches[0] || null;
}

export function classifyPublishFailure(error = {}) {
  if (error.code === 'OMELETTE_POST_SCAN_INCOMPLETE' || error.code === 'OMELETTE_POST_SCAN_INVALID') return 'retrying';
  const statusCode = Number(error.statusCode) || 0;
  const graphCode = Number(error.graphCode) || 0;
  if (graphCode === 190 || [401, 403].includes(statusCode)) return 'reconnect-required';
  if (!statusCode && (error.code === 'OMELETTE_META_AMBIGUOUS' || /timeout|network|reset|socket|aborted/i.test(String(error.message || '')))) {
    return 'reconciling';
  }
  if (error.isTransient || statusCode === 429 || statusCode >= 500 || graphCode === 2) return 'retrying';
  return 'failed-needs-attention';
}

function providerFailureDetail(error = {}) {
  const message = String(error?.message || '').trim();
  if (!message) return '';
  return message.replace(/\s+/g, ' ').slice(0, 300);
}

function safeFailureMessage(status, error = {}) {
  if (status === 'reconciling') return 'Meta may have accepted the post. Omelette is reconciling before any further write.';
  if (status === 'retrying') return 'Meta rejected or could not process the post temporarily. Omelette will retry safely.';
  const detail = providerFailureDetail(error);
  if (status === 'reconnect-required') {
    return detail
      ? `The hosted Page connection must be renewed before publishing can continue. Meta said: ${detail}`
      : 'The hosted Page connection must be renewed before publishing can continue.';
  }
  return detail
    ? `Hosted publishing stopped because Meta returned a non-retryable failure. Meta said: ${detail}`
    : 'Hosted publishing stopped because Meta returned a non-retryable failure.';
}

function retryWindowExpired(job, now) {
  const startedAt = Date.parse(job.retry_window_started_at || '');
  return Number.isFinite(startedAt) && now - startedAt >= RETRY_WINDOW_MS;
}

function commentRetryWindowExpired(job, now) {
  const startedAt = Date.parse(job.retry_window_started_at || '');
  return Number.isFinite(startedAt) && now - startedAt >= COMMENT_RETRY_WINDOW_MS;
}

export class PostWorkflowRunner {
  constructor({ repository, mediaStore, decryptContent, decryptPageToken, metaClientFactory, now = () => Date.now() } = {}) {
    this.repository = repository;
    this.mediaStore = mediaStore;
    this.decryptContent = decryptContent;
    this.decryptPageToken = decryptPageToken;
    this.metaClientFactory = metaClientFactory;
    this.now = now;
  }

  async run(params = {}, step) {
    const key = {
      connectionId: requiredText(params.connectionId, 'connectionId'),
      postJobId: requiredText(params.postJobId, 'postJobId'),
      scheduleRevision: requiredRevision(params.scheduleRevision)
    };
    let job = await step.do('load post revision', () => this.load(key));
    if (job.status === 'armed') {
      job = await step.do('mark post waiting', () => this.repository.ensureWaiting(key.connectionId, key.postJobId, key.scheduleRevision));
    }
    const scheduledAt = new Date(job.scheduled_at_utc);
    if (!Number.isFinite(scheduledAt.getTime())) throw new Error('Post job has an invalid scheduled_at_utc value.');
    if (scheduledAt.getTime() > this.now()) await step.sleepUntil('wait until scheduled', scheduledAt);

    for (let cycle = 1; cycle <= 300; cycle += 1) {
      job = await step.do(`load publish state ${cycle}`, () => this.load(key));
      if (TERMINAL_STATES.has(job.status)) return job;
      if (['live', 'commenting'].includes(job.status) || (job.status === 'retrying' && job.meta_post_id)) {
        job = await step.do(
          `confirm comment and clean media ${cycle}`,
          { retries: { limit: 0, delay: '1 second' } },
          () => this.finish(job, key)
        );
        if (TERMINAL_STATES.has(job.status)) return job;
        await step.sleep(`wait before finalization retry ${cycle}`, RETRY_DELAY);
        continue;
      }
      if (job.status === 'publishing') {
        if (Date.parse(job.lease_until || '') <= this.now()) {
          job = await step.do(`recover stale publish lease ${cycle}`, () => this.repository.recoverStalePublishing(
            key.connectionId, key.postJobId, key.scheduleRevision
          ));
        }
        if (job.status === 'publishing') {
          await step.sleep(`wait for active publisher ${cycle}`, RETRY_DELAY);
          continue;
        }
      }
      if (job.status === 'reconciling' && retryWindowExpired(job, this.now())) {
        return step.do('stop unresolved ambiguous publish', () => this.repository.failPublish(
          key.connectionId, key.postJobId, key.scheduleRevision,
          { status: 'failed-needs-attention', errorClass: 'ambiguous-timeout', message: 'Meta publication remained ambiguous for one hour; no second write was attempted.' }
        ));
      }
      if (job.status === 'retrying' && !job.meta_post_id && !job.publish_write_ambiguous && retryWindowExpired(job, this.now())) {
        job = await step.do(`cascade exhausted schedule lane ${cycle}`, () => this.repository.cascadeRetryExhaustion(
          key.connectionId, key.postJobId, key.scheduleRevision
        ));
        await step.sleepUntil(`wait for shifted recurrence ${cycle}`, new Date(job.scheduled_at_utc));
        continue;
      }
      const currentScheduledAt = Date.parse(job.scheduled_at_utc || '');
      if (Number.isFinite(currentScheduledAt) && currentScheduledAt > this.now()) {
        await step.sleepUntil(`wait for rescheduled post ${cycle}`, new Date(currentScheduledAt));
      }
      job = await step.do(
        `publish or reconcile ${cycle}`,
        { retries: { limit: 0, delay: '1 second' } },
        () => this.attempt(job, key)
      );
      if (TERMINAL_STATES.has(job.status)) return job;
      if (job.status === 'live') {
        job = await step.do(
          `confirm comment and clean media ${cycle}`,
          { retries: { limit: 0, delay: '1 second' } },
          () => this.finish(job, key)
        );
        if (TERMINAL_STATES.has(job.status)) return job;
      }
      await step.sleep(`wait before publish reconciliation ${cycle}`, RETRY_DELAY);
    }
    return step.do('stop exhausted Workflow cycles', () => this.repository.failPublish(
      key.connectionId, key.postJobId, key.scheduleRevision,
      { status: 'failed-needs-attention', errorClass: 'workflow-cycle-limit', message: 'Hosted publication exceeded its bounded Workflow cycle limit.' }
    ));
  }

  load(key) {
    return this.repository.getRevision(key.connectionId, key.postJobId, key.scheduleRevision).then((job) => {
      if (!job) throw new Error('Post-job revision was not found.');
      return job;
    });
  }

  async attempt(job, key) {
    let writeStarted = false;
    try {
      const media = (await this.repository.listMedia(key.connectionId, key.postJobId, key.scheduleRevision))
        .sort((left, right) => Number(left.media_index) - Number(right.media_index));
      const caption = job.caption_ciphertext
        ? await this.decryptContent(job.caption_ciphertext, job.caption_iv)
        : '';
      const accessToken = await this.decryptPageToken(job);
      const meta = this.metaClientFactory(accessToken);
      const existing = await this.resolveCanonicalPost(meta, job, caption, media);
      if (existing) return this.repository.markLive(key.connectionId, key.postJobId, key.scheduleRevision,
        { postId: existing.id, publishedAt: existing.created_time });
      if (job.status === 'reconciling' || Number(job.publish_write_ambiguous) === 1) {
        return this.repository.recordPublishFailure(key.connectionId, key.postJobId, key.scheduleRevision, {
          status: 'reconciling', errorClass: 'ambiguous-meta-write', message: safeFailureMessage('reconciling')
        });
      }

      await this.repository.beginPublishing(key.connectionId, key.postJobId, key.scheduleRevision, {
        leaseOwner: `${key.postJobId}:r${key.scheduleRevision}`
      });
      writeStarted = true;
      const published = await this.publish(meta, job, caption, media, key);
      if (!published.postId) {
        const error = new Error('Meta accepted the media write without returning a canonical Page post ID.');
        error.code = 'OMELETTE_META_AMBIGUOUS';
        throw error;
      }
      return this.repository.markLive(key.connectionId, key.postJobId, key.scheduleRevision, published);
    } catch (error) {
      if (error.code === 'OMELETTE_POST_JOB_CONFLICT') {
        return this.load(key);
      }
      let status = classifyPublishFailure(error);
      const rejected = writeStarted && isDefiniteMetaRejection(error);
      if (Number(job.publish_write_ambiguous) === 1 || job.status === 'reconciling' || (writeStarted && !rejected)) status = 'reconciling';
      else if (status === 'reconciling' && !writeStarted) status = 'retrying';
      const failure = {
        status,
        definitelyRejected: rejected,
        errorClass: status === 'reconciling' ? 'ambiguous-meta-write' : status,
        message: safeFailureMessage(status, error)
      };
      if (['reconnect-required', 'failed-needs-attention'].includes(status)) {
        return this.repository.failPublish(key.connectionId, key.postJobId, key.scheduleRevision, failure);
      }
      return this.repository.recordPublishFailure(key.connectionId, key.postJobId, key.scheduleRevision, failure);
    }
  }

  async resolveCanonicalPost(meta, job, caption, media) {
    if (job.meta_post_id) {
      const direct = await meta.lookupPost(job.meta_post_id);
      if (direct?.id && direct.is_published !== false && direct.is_hidden !== true) return direct;
    }
    const scheduledSeconds = Math.floor(Date.parse(job.scheduled_at_utc || '') / 1000);
    const payload = await meta.publishedPosts(job.page_id, Math.max(0, scheduledSeconds - 3600));
    if (!Array.isArray(payload?.data) || payload.scanIncomplete || payload.paging?.next) {
      throw Object.assign(new Error('Facebook post lookup reached its scan limit. Publication remains unconfirmed.'), {
        code: 'OMELETTE_POST_SCAN_INCOMPLETE'
      });
    }
    const mediaObjectIds = media.map((entry) => String(entry.meta_object_id || '')).filter(Boolean);
    return selectCanonicalPost(payload.data, { job, caption, mediaObjectIds });
  }

  async finish(job, key) {
    let commentWriteStarted = false;
    try {
      const media = (await this.repository.listMedia(key.connectionId, key.postJobId, key.scheduleRevision))
        .sort((left, right) => Number(left.media_index) - Number(right.media_index));
      const commentText = job.comment_ciphertext
        ? await this.decryptContent(job.comment_ciphertext, job.comment_iv)
        : '';
      let commentId = String(job.meta_comment_id || '');
      if (commentText) {
        job = await this.repository.beginCommenting(key.connectionId, key.postJobId, key.scheduleRevision);
        const accessToken = await this.decryptPageToken(job);
        const meta = this.metaClientFactory(accessToken);
        const receipt = commentId ? await meta.lookupComment(commentId).catch(() => null) : null;
        const comments = matchesPageComment(receipt, { pageId: job.page_id, commentText })
          ? [receipt] : asArray((await meta.comments(job.meta_post_id)).data);
        const existing = comments.find((comment) => matchesPageComment(comment, {
          pageId: job.page_id,
          commentText
        }));
        if (existing) {
          commentId = existing.id;
        } else {
          if (commentId || !await this.repository.claimCommentWrite(key.connectionId, key.postJobId, key.scheduleRevision)) {
            const error = new Error('Waiting for Meta to expose an earlier accepted comment before any further write.');
            error.code = 'OMELETTE_COMMENT_AMBIGUOUS';
            throw error;
          }
          commentWriteStarted = true;
          let created;
          try {
            created = await meta.createComment(job.meta_post_id, commentText);
          } catch (error) {
            if (isDefiniteMetaRejection(error)) {
              await this.repository.rejectCommentWrite(key.connectionId, key.postJobId, key.scheduleRevision);
              commentWriteStarted = false;
            }
            throw error;
          }
          if (!created?.id) {
            const error = new Error('Meta accepted the comment without returning an ID.');
            error.code = 'OMELETTE_META_AMBIGUOUS';
            throw error;
          }
          await this.repository.recordCommentReceipt(key.connectionId, key.postJobId, key.scheduleRevision, created.id);
          const confirmed = await meta.lookupComment(created.id).catch(() => null);
          if (!matchesPageComment(confirmed, { pageId: job.page_id, commentText })) {
            const error = new Error('Meta has not exposed the created comment for verification.');
            error.code = 'OMELETTE_META_AMBIGUOUS';
            throw error;
          }
          commentId = confirmed.id;
        }
      }
      await this.cleanupMedia(media, key);
      return this.repository.completePost(key.connectionId, key.postJobId, key.scheduleRevision, { commentId });
    } catch (error) {
      let status = classifyPublishFailure(error);
      const ambiguous = commentWriteStarted || Number(job.comment_write_ambiguous) === 1 ||
        ['OMELETTE_META_AMBIGUOUS', 'OMELETTE_COMMENT_AMBIGUOUS'].includes(error.code);
      if (ambiguous) {
        status = commentRetryWindowExpired(job, this.now()) ? 'failed-needs-attention' : 'retrying';
      } else if (status === 'reconciling') {
        status = 'retrying';
      }
      const failure = {
        status,
        ambiguous,
        errorClass: status === 'retrying' ? 'comment-or-cleanup-retry' : status,
        message: status === 'retrying'
          ? 'Comment confirmation or private-media cleanup is incomplete. Omelette will reconcile before another write.'
          : safeFailureMessage(status, error)
      };
      return this.repository.recordCommentFailure(key.connectionId, key.postJobId, key.scheduleRevision, failure);
    }
  }

  async cleanupMedia(media, key) {
    for (const entry of media) {
      if (entry.deleted_at) continue;
      await this.mediaStore.delete(entry);
      await this.repository.markMediaDeleted(
        key.connectionId,
        key.postJobId,
        key.scheduleRevision,
        Number(entry.media_index)
      );
    }
  }

  async publish(meta, job, caption, media, key) {
    if (job.content_type === 'text') {
      const result = await meta.publishTextPost(job.page_id, caption);
      return { postId: String(result?.id || '') };
    }
    if (job.content_type === 'image') {
      if (media.length !== 1) throw new Error('A single-image post must contain exactly one verified media object.');
      const source = await this.mediaStore.read(media[0]);
      const result = await meta.publishPhoto(job.page_id, { caption, ...source });
      return { postId: String(result?.post_id || ''), objectId: String(result?.id || '') };
    }
    if (job.content_type === 'multi-image') {
      if (media.length < 2) throw new Error('A multi-image post must contain at least two verified media objects.');
      const photoIds = [];
      for (const entry of media) {
        let objectId = String(entry.meta_object_id || '');
        if (!objectId) {
          const source = await this.mediaStore.read(entry);
          const uploaded = await meta.uploadPhotoAttachment(job.page_id, source);
          objectId = String(uploaded?.id || '');
          if (!objectId) {
            const error = new Error('Meta accepted an attachment without returning its object ID.');
            error.code = 'OMELETTE_META_AMBIGUOUS';
            throw error;
          }
          await this.repository.setMediaObjectId(
            key.connectionId, key.postJobId, key.scheduleRevision, Number(entry.media_index), objectId
          );
        }
        photoIds.push(objectId);
      }
      const result = await meta.publishMultiPhotoFeed(job.page_id, { message: caption, photoIds });
      return { postId: String(result?.id || ''), objectId: photoIds[0] || '' };
    }
    throw new Error(`Unsupported hosted post content type: ${job.content_type}.`);
  }
}
