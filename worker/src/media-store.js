const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const SUPPORTED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function requiredText(value, name) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new Error(`${name} is required.`);
  return normalized;
}

function integer(value, name, minimum = 0) {
  const normalized = Number(value);
  if (!Number.isInteger(normalized) || normalized < minimum) {
    throw new Error(`${name} must be an integer greater than or equal to ${minimum}.`);
  }
  return normalized;
}

function safePathPart(value, name) {
  const normalized = requiredText(value, name)
    .replace(/[^a-zA-Z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!normalized) throw new Error(`${name} does not contain a safe identifier.`);
  return normalized;
}

function asBytes(body) {
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  throw new Error('Media body must be binary data.');
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}

export function buildPrivateMediaKey({ connectionId, postJobId, scheduleRevision, mediaIndex } = {}) {
  return [
    'connections', safePathPart(connectionId, 'connectionId'),
    'posts', safePathPart(postJobId, 'postJobId'),
    'revisions', integer(scheduleRevision, 'scheduleRevision', 1),
    'media', integer(mediaIndex, 'mediaIndex')
  ].join('/');
}

export class MediaStore {
  constructor(bucket, options = {}) {
    if (!bucket || typeof bucket.put !== 'function' || typeof bucket.head !== 'function' || typeof bucket.get !== 'function') {
      throw new Error('A private R2 bucket binding is required.');
    }
    this.bucket = bucket;
    this.maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES;
  }

  async put(input = {}) {
    const bytes = asBytes(input.body);
    const mimeType = requiredText(input.mimeType, 'mimeType').toLowerCase();
    if (!SUPPORTED_MIME_TYPES.has(mimeType)) throw new Error(`Unsupported media type: ${mimeType}.`);
    if (bytes.byteLength > this.maxBytes) throw new Error(`Media exceeds the ${this.maxBytes}-byte maximum.`);
    const expectedByteSize = integer(input.expectedByteSize, 'expectedByteSize');
    if (bytes.byteLength !== expectedByteSize) throw new Error('Media byte size does not match the manifest.');
    const expectedSha256 = requiredText(input.expectedSha256, 'expectedSha256').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error('Expected SHA-256 must be a 64-character hexadecimal digest.');
    const actualSha256 = await sha256Hex(bytes);
    if (actualSha256 !== expectedSha256) throw new Error('Media SHA-256 does not match the manifest.');

    const r2Key = buildPrivateMediaKey(input);
    await this.bucket.put(r2Key, bytes, {
      httpMetadata: { contentType: mimeType },
      customMetadata: { sha256: actualSha256 }
    });
    const stored = await this.bucket.head(r2Key);
    if (!stored || Number(stored.size) !== bytes.byteLength || stored.customMetadata?.sha256 !== actualSha256) {
      await this.bucket.delete?.(r2Key);
      throw new Error('R2 did not verify the stored media object.');
    }
    return { r2Key, sha256: actualSha256, byteSize: bytes.byteLength, mimeType };
  }

  async read(media = {}) {
    const key = requiredText(media.r2_key || media.r2Key, 'r2Key');
    const object = await this.bucket.get(key);
    if (!object) throw new Error('Private media object was not found.');
    const bytes = new Uint8Array(await object.arrayBuffer());
    const mimeType = String(media.mime_type || media.mimeType || object.httpMetadata?.contentType || '');
    if (!SUPPORTED_MIME_TYPES.has(mimeType)) throw new Error(`Unsupported media type: ${mimeType}.`);
    const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1] || 'image';
    const mediaIndex = Math.max(0, Number(media.media_index ?? media.mediaIndex) || 0);
    return { bytes, mimeType, filename: `image-${mediaIndex}.${extension}` };
  }

  async verify(media = {}) {
    const key = requiredText(media.r2_key || media.r2Key, 'r2Key');
    const stored = await this.bucket.head(key);
    const byteSize = integer(media.byte_size ?? media.byteSize, 'byteSize');
    const sha256 = requiredText(media.sha256, 'sha256').toLowerCase();
    const mimeType = requiredText(media.mime_type || media.mimeType, 'mimeType').toLowerCase();
    const valid = stored &&
      Number(stored.size) === byteSize &&
      String(stored.customMetadata?.sha256 || '').toLowerCase() === sha256 &&
      String(stored.httpMetadata?.contentType || '').toLowerCase() === mimeType;
    if (!valid) throw new Error('R2 object does not match its verified media manifest.');
    return true;
  }

  async delete(media = {}) {
    const key = requiredText(media.r2_key || media.r2Key, 'r2Key');
    await this.bucket.delete(key);
  }
}
