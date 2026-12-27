const MAX_BYTES = 8 * 1024 * 1024;
const ITERATIONS = 600_000;
const encoder = new TextEncoder(), decoder = new TextDecoder();
const domain = encoder.encode('iris-market-cashu-backup-v1');
const b64 = bytes => { let text = ''; for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(text); };
const bytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
async function keyBytes(passphrase, salt, iterations = ITERATIONS) {
  if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.length > 1024) throw new Error('Use a backup passphrase of 12 to 1,024 characters.');
  if (!Number.isSafeInteger(iterations) || iterations < 1) throw new Error('Invalid backup iterations.');
  const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, 256));
}
async function key(passphrase, salt, iterations = ITERATIONS) {
  const raw = await keyBytes(passphrase, salt, iterations);
  try { return await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']); } finally { raw.fill(0); }
}
export async function encryptBackup(data, passphrase, { iterations = ITERATIONS }: { iterations?: number } = {}) {
  const plain = encoder.encode(JSON.stringify(data));
  if (plain.length > MAX_BYTES) throw new Error('Wallet backup is too large.');
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: domain }, await key(passphrase, salt, iterations), plain);
  return JSON.stringify({ format: 'iris-market-cashu', version: 1, kdf: 'PBKDF2-SHA256', iterations, salt: b64(salt), iv: b64(iv), ciphertext: b64(new Uint8Array(ciphertext)) });
}
/** Backups from the phone and Mac apps hold a database that only they can read, and next to it the money itself, for browsers. */
const APP = 'iris-market-native-cashu-v1', APP_BYTES = 64 * 1024 * 1024;
const OLD_APP = 'This backup was made by an older version of the app. Open it there, or save a new one there and choose that.';
async function openAppBackup(envelope, passphrase) {
  const salt = bytes(envelope.salt), nonce = bytes(envelope.nonce);
  if (envelope.rounds !== ITERATIONS || salt.length !== 16 || nonce.length !== 24) throw new Error();
  const [{ xchacha20poly1305 }, raw] = await Promise.all([import('@noble/ciphers/chacha.js'), keyBytes(passphrase, salt)]);
  const { seed, money } = JSON.parse(decoder.decode(xchacha20poly1305(raw, nonce, encoder.encode(APP)).decrypt(bytes(envelope.ciphertext))));
  raw.fill(0);
  return money && { schema: 1, seed, selectedMint: money[0]?.url ?? '', ops: [], invoices: [], quotes: [],
    mints: money.map(({ url, proofs }) => ({ url, counters: {}, proofs: proofs.map(proof => ({ state: 'ready', proof: { ...proof, amount: String(proof.amount) } })) })) };
}
export async function decryptBackup(text, passphrase, { iterations = ITERATIONS }: { iterations?: number } = {}) {
  if (typeof text !== 'string' || text.length > (text.includes(APP) ? APP_BYTES : Math.ceil(MAX_BYTES * 4 / 3) + 1024)) throw new Error('Wallet backup is too large.');
  let old = false;
  try {
    const envelope = JSON.parse(text);
    if (envelope.schema === APP) {
      const data = await openAppBackup(envelope, passphrase);
      if (data) return data;
      old = true;
    }
    if (envelope.format !== 'iris-market-cashu' || envelope.version !== 1 || envelope.kdf !== 'PBKDF2-SHA256' || envelope.iterations !== iterations || typeof envelope.ciphertext !== 'string') throw new Error();
    const salt = bytes(envelope.salt), iv = bytes(envelope.iv), ciphertext = bytes(envelope.ciphertext);
    if (salt.length !== 16 || iv.length !== 12 || ciphertext.length > MAX_BYTES + 16) throw new Error();
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: domain }, await key(passphrase, salt, iterations), ciphertext);
    return JSON.parse(decoder.decode(plain));
  } catch { throw new Error(old ? OLD_APP : 'Could not open the backup. Check the file and passphrase.'); }
}
