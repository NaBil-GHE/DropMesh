const PBKDF2_ITERATIONS = 310_000;
export const SALT_LENGTH = 16;
export const AES_GCM_IV_LENGTH = 12;

function getSubtle(): SubtleCrypto {
  if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    throw new Error(
      'Web Crypto API is unavailable in this context. Passphrase Lock requires HTTPS or localhost.',
    );
  }
  return globalThis.crypto.subtle;
}

export function generateSalt(): Uint8Array {
  const salt = new Uint8Array(SALT_LENGTH);
  globalThis.crypto.getRandomValues(salt);
  return salt;
}

export function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function fromBase64(b64: string): Uint8Array {
  if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new Error('Invalid base64 encoding');
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function deriveAesKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  if (salt.byteLength !== SALT_LENGTH) {
    throw new Error(`Invalid PBKDF2 salt length: expected ${SALT_LENGTH} bytes`);
  }
  const subtle = getSubtle();
  const encoder = new TextEncoder();
  const keyMaterial = await subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );

  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptBytes(
  key: CryptoKey,
  plaintext: Uint8Array,
  additionalData?: Uint8Array,
): Promise<{ iv: Uint8Array; ciphertext: Uint8Array }> {
  const subtle = getSubtle();
  const iv = new Uint8Array(AES_GCM_IV_LENGTH);
  globalThis.crypto.getRandomValues(iv);

  const algorithm: AesGcmParams = additionalData
    ? { name: 'AES-GCM', iv: iv as BufferSource, additionalData: additionalData as BufferSource }
    : { name: 'AES-GCM', iv: iv as BufferSource };

  const encrypted = await subtle.encrypt(algorithm, key, plaintext as BufferSource);
  return { iv, ciphertext: new Uint8Array(encrypted) };
}

export async function decryptBytes(
  key: CryptoKey,
  iv: Uint8Array,
  ciphertext: Uint8Array,
  additionalData?: Uint8Array,
): Promise<Uint8Array> {
  if (iv.byteLength !== AES_GCM_IV_LENGTH) {
    throw new Error('Invalid AES-GCM IV length.');
  }
  const subtle = getSubtle();
  const algorithm: AesGcmParams = additionalData
    ? { name: 'AES-GCM', iv: iv as BufferSource, additionalData: additionalData as BufferSource }
    : { name: 'AES-GCM', iv: iv as BufferSource };
  try {
    const decrypted = await subtle.decrypt(algorithm, key, ciphertext as BufferSource);
    return new Uint8Array(decrypted);
  } catch {
    throw new Error('Decryption failed. Verify that both peers entered the exact same passphrase.');
  }
}

export async function encryptTextSnippet(
  passphrase: string,
  text: string,
): Promise<{ ciphertextB64: string; ivB64: string; saltB64: string }> {
  const salt = generateSalt();
  const key = await deriveAesKey(passphrase, salt);
  const { iv, ciphertext } = await encryptBytes(key, new TextEncoder().encode(text));
  return {
    ciphertextB64: toBase64(ciphertext),
    ivB64: toBase64(iv),
    saltB64: toBase64(salt),
  };
}

export async function decryptTextSnippet(
  passphrase: string,
  ciphertextB64: string,
  ivB64: string,
  saltB64: string,
): Promise<string> {
  const salt = fromBase64(saltB64);
  const iv = fromBase64(ivB64);
  const ciphertext = fromBase64(ciphertextB64);
  const key = await deriveAesKey(passphrase, salt);
  const plaintext = await decryptBytes(key, iv, ciphertext);
  return new TextDecoder().decode(plaintext);
}
