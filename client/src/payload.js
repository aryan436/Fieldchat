// Everything a peer sends is untrusted until it passes these checks.
export const MAX_TEXT = 2000;
export const IMG_PREFIX = 'data:image/jpeg;base64,';
export const MAX_IMG = 180000; // chars of data URL

export function isValidMsg(p) {
  if (!p || p.t !== 'msg') return false;
  if (typeof p.id !== 'string' || p.id.length > 64) return false;
  if (typeof p.c !== 'string' || typeof p.n !== 'string' || p.n.length > 40) return false;
  if (!Number.isFinite(p.ts) || !Number.isFinite(p.exp)) return false;
  if (p.x != null && (typeof p.x !== 'string' || p.x.length > MAX_TEXT)) return false;
  if (p.img != null && (typeof p.img !== 'string' || !p.img.startsWith(IMG_PREFIX) || p.img.length > MAX_IMG + 1000)) return false;
  if (p.loc != null && !(Number.isFinite(p.loc.lat) && Number.isFinite(p.loc.lon) && Number.isFinite(p.loc.acc))) return false;
  return true;
}

export function fmt(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
