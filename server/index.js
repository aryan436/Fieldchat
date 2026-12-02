import express from 'express';
import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'db.json');

const MIN_TTL = 5; // seconds
const MAX_TTL = 24 * 60 * 60;
const MAX_PER_ROOM = 500;
const MAX_BYTES = 50 * 1024 * 1024; // total ciphertext kept on disk
const MAX_CT = 300000; // base64 chars per message (fits a ~180 KB photo)
const MAX_CONNS_PER_IP = 40;

// ---- JSON "database" --------------------------------------------------
// { seq, messages: [{ seq, room, cid, iv, ct, expiresAt }] }
// The server only ever sees ciphertext. Names, text, photos, locations and the
// real expiry time are all encrypted client-side.
let db = { seq: 0, messages: [] };
try {
  db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
} catch {
  /* first run */
}
let dirty = false;

function save() {
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
  dirty = false;
}

function purge() {
  const now = Date.now();
  let msgs = db.messages.filter((m) => m.expiresAt > now);
  let bytes = msgs.reduce((s, m) => s + m.ct.length, 0);
  while (bytes > MAX_BYTES && msgs.length) bytes -= msgs.shift().ct.length; // drop oldest
  if (msgs.length !== db.messages.length) {
    db.messages = msgs;
    dirty = true;
  }
}
purge();
setInterval(() => {
  purge();
  if (dirty) save();
}, 1000);

function flushAndExit() {
  try {
    purge();
    save();
  } finally {
    process.exit(0);
  }
}
process.on('SIGINT', flushAndExit);
process.on('SIGTERM', flushAndExit);

// ---- Rate limiting (token buckets) -----------------------------------
const bucket = (cap, perSec) => ({ tokens: cap, cap, perSec, t: Date.now() });
function take(b) {
  const now = Date.now();
  b.tokens = Math.min(b.cap, b.tokens + ((now - b.t) / 1000) * b.perSec);
  b.t = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

const ips = new Map(); // ip -> { conns, msgs, connects, seen }
function ipState(ip) {
  let s = ips.get(ip);
  if (!s) {
    // generous: a whole team may share one hotspot IP
    s = { conns: 0, msgs: bucket(200, 50), connects: bucket(30, 0.5), seen: Date.now() };
    ips.set(ip, s);
  }
  s.seen = Date.now();
  return s;
}
setInterval(() => {
  for (const [ip, s] of ips) if (s.conns === 0 && Date.now() - s.seen > 60000) ips.delete(ip);
}, 60000);

// Behind a reverse proxy (Caddy/nginx) set TRUST_PROXY=1 to use X-Forwarded-For.
function clientIp(req) {
  if (process.env.TRUST_PROXY) {
    const f = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (f) return f;
  }
  return req.socket.remoteAddress || 'unknown';
}

// ---- HTTP: static frontend only --------------------------------------
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; " +
      "connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  next();
});
const dist = path.join(ROOT, 'client', 'dist');
app.use(express.static(dist));
app.get('*', (req, res) => {
  const index = path.join(dist, 'index.html');
  if (fs.existsSync(index)) res.sendFile(index);
  else res.status(404).send('Client not built. Run: npm run build');
});

// Optional HTTPS (needed for encryption, camera, location and install on non-localhost).
const keyPath = process.env.HTTPS_KEY || path.join(ROOT, 'certs', 'key.pem');
const certPath = process.env.HTTPS_CERT || path.join(ROOT, 'certs', 'cert.pem');
const useHttps = fs.existsSync(keyPath) && fs.existsSync(certPath);
const server = useHttps
  ? https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, app)
  : http.createServer(app);

// ---- WebSocket --------------------------------------------------------
const isRoom = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const isB64 = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && /^[A-Za-z0-9+/=]+$/.test(s);
const isCid = (s) => typeof s === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(s);

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 400 * 1024 });
const rooms = new Map(); // roomId -> Set<ws>

const pub = (m) => ({ seq: m.seq, iv: m.iv, ct: m.ct, expiresAt: m.expiresAt });

wss.on('connection', (ws, req) => {
  const ip = clientIp(req);
  const st = ipState(ip);
  const room = new URL(req.url, 'http://x').searchParams.get('room');
  if (!isRoom(room) || st.conns >= MAX_CONNS_PER_IP || !take(st.connects)) return ws.close(1008, 'rejected');

  st.conns++;
  ws.isAlive = true;
  ws.bucket = bucket(40, 5); // per connection: burst 40, 5/s sustained
  if (!rooms.has(room)) rooms.set(room, new Set());
  rooms.get(room).add(ws);

  ws.on('pong', () => (ws.isAlive = true));
  ws.on('close', () => {
    st.conns--;
    const set = rooms.get(room);
    set?.delete(ws);
    if (set && set.size === 0) rooms.delete(room);
  });

  const now = Date.now();
  ws.send(JSON.stringify({ type: 'hello', now }));
  ws.send(
    JSON.stringify({
      type: 'history',
      messages: db.messages.filter((m) => m.room === room && m.expiresAt > now).map(pub),
    })
  );

  ws.on('message', (raw) => {
    if (!take(ws.bucket) || !take(st.msgs)) return ws.close(1008, 'rate limit');
    let d;
    try {
      d = JSON.parse(raw);
    } catch {
      return;
    }
    if (!d || d.type !== 'send' || !isCid(d.cid) || !isB64(d.iv, 32) || !isB64(d.ct, MAX_CT)) return;

    const peers = rooms.get(room);

    // Ephemeral (typing / presence): relayed to everyone else, never stored.
    if (d.eph) {
      const out = JSON.stringify({ type: 'eph', m: { iv: d.iv, ct: d.ct } });
      for (const p of peers) if (p !== ws && p.readyState === 1) p.send(out);
      return;
    }

    // Retries after a dropped connection must not create duplicates.
    if (!db.messages.some((m) => m.room === room && m.cid === d.cid)) {
      const ttl = Math.min(Math.max(Number(d.ttl) || 60, MIN_TTL), MAX_TTL);
      const msg = { seq: ++db.seq, room, cid: d.cid, iv: d.iv, ct: d.ct, expiresAt: Date.now() + ttl * 1000 };
      db.messages.push(msg);

      const mine = db.messages.filter((m) => m.room === room);
      if (mine.length > MAX_PER_ROOM) {
        const drop = new Set(mine.slice(0, mine.length - MAX_PER_ROOM).map((m) => m.seq));
        db.messages = db.messages.filter((m) => !drop.has(m.seq));
      }
      dirty = true;

      const out = JSON.stringify({ type: 'msg', m: pub(msg) });
      for (const p of peers) if (p.readyState === 1) p.send(out);
    }
    ws.send(JSON.stringify({ type: 'ack', cid: d.cid }));
  });
});

// Drop dead mobile connections so clients reconnect and flush their outbox.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () =>
  console.log(`FieldChat running on ${useHttps ? 'https' : 'http'}://localhost:${PORT}${useHttps ? '' : '  (no HTTPS: see README)'}`)
);
