import { buildWorkflowInstanceId } from './post-job.js';
import { buildPrivateMediaKey } from './media-store.js';
import { publicPostJob, revisionIdentity, storedRevisionInput } from './post-repository.js';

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

export async function ensureWorkflowInstance(workflow, options) {
  if (typeof workflow?.createBatch === 'function') {
    await workflow.createBatch([options]);
    return;
  }
  if (typeof workflow?.create === 'function') {
    await workflow.create(options);
    return;
  }
  throw new Error('Post Workflow is not configured.');
}

async function encryptOptional(value, encryptContent) {
  const normalized = String(value || '');
  if (!normalized) return { ciphertext: '', iv: '' };
  if (typeof encryptContent !== 'function') throw new Error('Content encryption is not configured.');
  const encrypted = await encryptContent(normalized);
  if (!encrypted?.ciphertext || !encrypted?.iv) throw new Error('Content encryption returned an invalid payload.');
  return encrypted;
}

export class PostApi {
  constructor({ pageRepository, postRepository, mediaStore, workflow, encryptContent, decryptContent, fingerprintContent, now } = {}) {
    this.pageRepository = pageRepository;
    this.postRepository = postRepository;
    this.mediaStore = mediaStore;
    this.workflow = workflow;
    this.encryptContent = encryptContent;
    this.decryptContent = decryptContent;
    this.fingerprintContent = fingerprintContent;
    this.now = now || (() => new Date().toISOString());
  }

  async putRevision(connectionId, pathPostJobId, pathRevision, payload = {}) {
    connectionId = requiredText(connectionId, 'connectionId');
    const postJobId = requiredText(pathPostJobId, 'postJobId');
    const scheduleRevision = requiredRevision(pathRevision);
    const pageId = requiredText(payload.pageId, 'pageId');
    if (!await this.pageRepository?.pageBelongsToConnection?.(connectionId, pageId)) {
      const error = new Error('The Page is not part of this hosted connection.');
      error.statusCode = 403;
      throw error;
    }
    if (payload.postJobId && String(payload.postJobId) !== postJobId) throw new Error('Path and payload postJobId do not match.');
    if (payload.scheduleRevision && Number(payload.scheduleRevision) !== scheduleRevision) {
      throw new Error('Path and payload scheduleRevision do not match.');
    }
    const identityInput = { ...payload, postJobId, scheduleRevision, pageId };
    let contentFingerprint = '';
    if (this.fingerprintContent) {
      contentFingerprint = `v1:${await this.fingerprintContent(revisionIdentity(identityInput, payload.caption, payload.firstComment))}`;
      const existing = await this.postRepository.getRevision(connectionId, postJobId, scheduleRevision);
      if (existing && !existing.content_fingerprint) {
        const conflict = () => Object.assign(new Error('Legacy post-job revision conflicts or its erased content cannot be verified.'),
          { code: 'OMELETTE_POST_JOB_CONFLICT', statusCode: 409 });
        if (['completed', 'cancelled'].includes(existing.status)) throw conflict();
        const captionText = existing.caption_ciphertext ? await this.decryptContent(existing.caption_ciphertext, existing.caption_iv) : '';
        const commentText = existing.comment_ciphertext ? await this.decryptContent(existing.comment_ciphertext, existing.comment_iv) : '';
        const storedFingerprint = `v1:${await this.fingerprintContent(revisionIdentity(storedRevisionInput(existing), captionText, commentText))}`;
        if (storedFingerprint !== contentFingerprint) throw conflict();
        await this.postRepository.backfillFingerprint(connectionId, existing, contentFingerprint);
      }
    }
    const caption = await encryptOptional(payload.caption, this.encryptContent);
    const comment = await encryptOptional(payload.firstComment, this.encryptContent);
    const { caption: _caption, firstComment: _firstComment, ...safePayload } = payload;
    const job = await this.postRepository.createRevision(connectionId, {
      ...safePayload,
      postJobId,
      scheduleRevision,
      pageId,
      contentFingerprint,
      captionCiphertext: caption.ciphertext,
      captionIv: caption.iv,
      commentCiphertext: comment.ciphertext,
      commentIv: comment.iv
    });
    return publicPostJob(job);
  }

  async putMedia(connectionId, postJobId, scheduleRevision, mediaIndex, input = {}) {
    if (!this.mediaStore) throw new Error('Private media storage is not configured.');
    // Reserve immutable per-index identity before writing the shared R2 key.
    const reserved = await this.postRepository.reserveMedia(connectionId, postJobId, scheduleRevision, {
      mediaIndex, r2Key: buildPrivateMediaKey({ connectionId, postJobId, scheduleRevision, mediaIndex }),
      sha256: String(input.sha256 || '').toLowerCase(), byteSize: input.byteSize,
      mimeType: String(input.mimeType || '').toLowerCase()
    });
    if (reserved.verified_at) return reserved;
    const stored = await this.mediaStore.put({
      connectionId,
      postJobId,
      scheduleRevision,
      mediaIndex,
      body: input.body,
      mimeType: input.mimeType,
      expectedByteSize: input.byteSize,
      expectedSha256: input.sha256
    });
    return this.postRepository.upsertMedia(connectionId, postJobId, scheduleRevision, {
      mediaIndex,
      ...stored,
      uploadedAt: this.now(),
      verifiedAt: this.now()
    });
  }

  async arm(connectionId, postJobId, scheduleRevision) {
    if (!this.workflow || (typeof this.workflow.createBatch !== 'function' && typeof this.workflow.create !== 'function')) {
      throw new Error('Post Workflow is not configured.');
    }
    let current = await this.postRepository.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current) throw new Error('Post-job revision was not found.');
    const workflowInstanceId = current.workflow_instance_id ||
      buildWorkflowInstanceId({ connectionId, postJobId, scheduleRevision });
    if (!current.workflow_instance_id) {
      const media = await this.postRepository.listMedia(connectionId, postJobId, scheduleRevision);
      if (media.length !== Number(current.media_count)) {
        throw new Error('Post-job revision does not have every required media object.');
      }
      for (const entry of media) await this.mediaStore.verify(entry);
      if (current.status === 'receiving') {
        current = await this.postRepository.transition(connectionId, postJobId, scheduleRevision, 'ready', {
          eventId: `${workflowInstanceId}:ready`
        });
      }
      if (current.status !== 'ready') {
        throw new Error(`Post-job revision cannot be armed from ${current.status}.`);
      }
    }
    const armed = await this.postRepository.armRevision(
      connectionId,
      postJobId,
      scheduleRevision,
      workflowInstanceId
    );
    await ensureWorkflowInstance(this.workflow, {
      id: workflowInstanceId,
      params: { connectionId, postJobId, scheduleRevision }
    });
    return publicPostJob(armed);
  }

  async cancel(connectionId, postJobId, scheduleRevision) {
    const cancelled = await this.postRepository.cancelRevision(connectionId, postJobId, scheduleRevision);
    const media = await this.postRepository.listMedia(connectionId, postJobId, scheduleRevision);
    for (const entry of media) {
      if (entry.deleted_at) continue;
      await this.mediaStore.delete(entry);
      await this.postRepository.markMediaDeleted(
        connectionId,
        postJobId,
        scheduleRevision,
        Number(entry.media_index)
      );
    }
    return publicPostJob(cancelled);
  }

  async get(connectionId, postJobId, scheduleRevision) {
    const job = await this.postRepository.getRevision(connectionId, postJobId, scheduleRevision);
    return job ? publicPostJob(job) : null;
  }
}
