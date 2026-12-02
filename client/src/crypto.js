// All encryption happens in the browser. The server never sees the key, names,
// text, photos, locations, or the real expiry time.
//
// A room is a random 256-bit key, shared as a link/QR (#k=...). The part after
// "#" is never sent to the server. The server only sees roomId = SHA-256(key),
// which cannot be reversed or guessed, so there is no passphrase to brute-force.
const enc = new TextEncoder();
const dec = new TextDecoder();

function toB64(buf) {
  const u = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const b64url = (buf) => toB64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => fromB64(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));

export function newKeyString() {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

// Accepts a full invite link, "#k=..." or the bare 43-character key.
export function parseInvite(input) {
  const s = String(input || '').trim();
  const m = s.match(/[#?&]k=([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/) || s.match(/^([A-Za-z0-9_-]{43})$/);
  return m ? m[1] : null;
}

export async function importRoom(keyStr) {
  const raw = fromB64url(keyStr);
  if (raw.length !== 32) throw new Error('bad key');
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const idInput = new Uint8Array([...enc.encode('fieldchat/room/v2:'), ...raw]);
  const roomId = toHex(await crypto.subtle.digest('SHA-256', idInput));
  return { roomId, key };
}

export async function encryptMessage(key, payload) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(payload)));
  return { iv: toB64(iv), ct: toB64(ct) };
}

// Returns null if the message can't be decrypted (wrong key / tampered).
export async function decryptMessage(key, { iv, ct }) {
  try {
    const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv) }, key, fromB64(ct));
    return JSON.parse(dec.decode(buf));
  } catch {
    return null;
  }
}
