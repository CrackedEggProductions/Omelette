const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToHex(bytes) {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64Url(bytes) {
  let binary = '';
  bytes.forEach((value) => { binary += String.fromCharCode(value); });
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function base64UrlToBytes(value) {
  const normalized = String(value || '').replaceAll('-', '+').replaceAll('_', '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

export function randomSecret(size = 32) {
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  return bytesToBase64Url(bytes);
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(value || '')));
  return bytesToHex(new Uint8Array(digest));
}

export async function hmacSha256Hex(secret, body) {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(String(secret || '')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const bytes = body instanceof Uint8Array ? body : encoder.encode(String(body || ''));
  return bytesToHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes)));
}

export function constantTimeEqual(left, right) {
  const a = String(left || '');
  const b = String(right || '');
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return difference === 0;
}

export async function verifyWebhookSignature(rawBody, signatureHeader, appSecret) {
  const [algorithm, supplied] = String(signatureHeader || '').split('=', 2);
  if (algorithm !== 'sha256' || !supplied || !appSecret) {
    return false;
  }
  const expected = await hmacSha256Hex(appSecret, rawBody);
  return constantTimeEqual(expected, supplied.toLowerCase());
}

async function importEncryptionKey(encodedKey, usage) {
  const bytes = base64UrlToBytes(encodedKey);
  if (bytes.length !== 32) {
    throw new Error('OMELETTE_TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes.');
  }
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, usage);
}

export async function encryptToken(token, encodedKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await importEncryptionKey(encodedKey, ['encrypt']);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(String(token || '')));
  return { ciphertext: bytesToBase64Url(new Uint8Array(encrypted)), iv: bytesToBase64Url(iv) };
}

export async function decryptToken(ciphertext, iv, encodedKey) {
  const key = await importEncryptionKey(encodedKey, ['decrypt']);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64UrlToBytes(iv) }, key, base64UrlToBytes(ciphertext)
  );
  return decoder.decode(decrypted);
}
