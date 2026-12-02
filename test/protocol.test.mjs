// Spins up the real server and talks to it over WebSocket using the real client crypto.
// Run: npm test
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import WebSocket from 'ws';
import {
  decryptMessage, encryptMessage, importRoom, newKeyString, parseInvite,
} from '../client/src/crypto.js';
import { isValidMsg, fmt } from '../client/src/payload.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 3211;
const DB = path.join(os.tmpdir(), `fieldchat-test-${process.pid}.json`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ok   ', name); } else { fail++; console.log('  FAIL ', name); }
}

let proc;
async function startServer() {
  proc = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, PORT, DB_FILE: DB } });
  await new Promise((res, rej) => {
    proc.stdout.on('data', (d) => String(d).includes('running') && res());
    proc.on('error', rej);
    setTimeout(() => rej(new Error('server did not start')), 5000);
  });
}
async function stopServer() {
  proc.kill('SIGTERM');
  await new Promise((r) => proc.on('exit', r));
}

function client(room) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ws?room=${room}`);
    const c = {
      ws, q: [], closed: null,
      send: (o) => ws.send(JSON.stringify(o)),
      async wait(pred, ms = 3000) {
        const t = Date.now();
        for (;;) {
          const f = c.q.find(pred);
          if (f) return f;
          if (Date.now() - t > ms) return null;
          await sleep(20);
        }
      },
    };
    ws.on('message', (d) => c.q.push(JSON.parse(d)));
    ws.on('close', (code) => (c.closed = code));
    ws.on('open', () => resolve(c));
    ws.on('error', reject);
  });
}

async function post(c, key, payload, extra = {}) {
  const { iv, ct } = await encryptMessage(key, payload);
  const cid = payload.id || crypto.randomUUID();
  c.send({ type: 'send', cid, iv, ct, ttl: 60, ...extra });
  return cid;
}
const msg = (id, text, ttl = 60) => ({
  t: 'msg', id, c: 'dev1', n: 'Alpha', ts: Date.now(), exp: Date.now() + ttl * 1000, x: text,
});

/* ---------------------------------------------------------------- */
console.log('crypto / invites');
const k1 = newKeyString();
const k2 = newKeyString();
const A = await importRoom(k1);
const A2 = await importRoom(k1);
const B = await importRoom(k2);
ok(k1.length === 43, 'key is 43 chars (256 bits, base64url)');
ok(A.roomId === A2.roomId && /^[a-f0-9]{64}$/.test(A.roomId), 'same key -> same 64-hex room id');
ok(A.roomId !== B.roomId, 'different key -> different room');
ok(!A.roomId.includes(k1), 'room id does not contain the key');
ok(parseInvite(`https://x.example/#k=${k1}`) === k1, 'parseInvite: full link');
ok(parseInvite(k1) === k1, 'parseInvite: bare key');
ok(parseInvite('#k=short') === null && parseInvite('hello') === null && parseInvite('') === null, 'parseInvite: rejects junk');
ok(parseInvite(`#k=${k1}EXTRA`) === null, 'parseInvite: rejects over-long key');

console.log('payload validation');
const good = msg('id-1', 'hi');
ok(isValidMsg(good), 'valid text message');
ok(!isValidMsg({ ...good, exp: 'soon' }), 'rejects non-numeric exp');
ok(!isValidMsg({ ...good, x: 'a'.repeat(2001) }), 'rejects oversize text');
ok(!isValidMsg({ ...good, img: 'data:image/svg+xml;base64,AAAA' }), 'rejects non-jpeg image');
ok(isValidMsg({ ...good, img: 'data:image/jpeg;base64,/9j/AAAA' }), 'accepts jpeg data url');
ok(!isValidMsg({ ...good, loc: { lat: 'x', lon: 1, acc: 1 } }), 'rejects bad location');
ok(isValidMsg({ ...good, loc: { lat: 23.25, lon: 77.41, acc: 12 } }), 'accepts good location');
ok(fmt(59000) === '59s' && fmt(61000) === '1m 1s', 'countdown formatting');

/* ---------------------------------------------------------------- */
console.log('server');
if (fs.existsSync(DB)) fs.unlinkSync(DB);
await startServer();

const bad = await client('nothex');
await sleep(300);
ok(bad.closed === 1008, 'invalid room id is rejected');

const a = await client(A.roomId);
const b = await client(A.roomId);
const other = await client(B.roomId);
ok(!!(await a.wait((m) => m.type === 'hello')) && !!(await a.wait((m) => m.type === 'history')), 'hello + history on connect');
const hello = a.q.find((m) => m.type === 'hello');
ok(Math.abs(hello.now - Date.now()) < 2000, 'hello carries server time');

const id1 = crypto.randomUUID();
await post(a, A.key, { ...msg(id1, 'Rendezvous at grid 42') });
ok(!!(await a.wait((m) => m.type === 'ack' && m.cid === id1)), 'sender gets ack');
const got = await b.wait((m) => m.type === 'msg');
ok(!!got, 'peer receives message');
const dec = await decryptMessage(A.key, got.m);
ok(dec?.x === 'Rendezvous at grid 42' && dec.n === 'Alpha', 'peer decrypts it');
ok((await decryptMessage(B.key, got.m)) === null, 'wrong key cannot decrypt');
await sleep(300);
ok(!other.q.some((m) => m.type === 'msg'), 'different room receives nothing');

await sleep(1300); // db is flushed once per second
const raw = fs.readFileSync(DB, 'utf8');
ok(!raw.includes('Rendezvous') && !raw.includes('Alpha') && !raw.includes('grid'), 'no plaintext on disk');
ok(!raw.includes(k1), 'key never reaches the server');

console.log('retries / dedupe');
const id2 = crypto.randomUUID();
const pl2 = msg(id2, 'send me twice');
const enc2 = await encryptMessage(A.key, pl2);
for (let i = 0; i < 2; i++) a.send({ type: 'send', cid: id2, ...enc2, ttl: 60 });
await sleep(400);
ok(a.q.filter((m) => m.type === 'ack' && m.cid === id2).length === 2, 'both retries are acked');
const c1 = await client(A.roomId);
await c1.wait((m) => m.type === 'history');
const stored = c1.q.find((m) => m.type === 'history').messages;
ok(stored.length === 2, 'duplicate cid stored once (2 distinct messages in room)');

console.log('ephemeral (typing / presence)');
const e1 = await client(A.roomId);
const e2 = await client(A.roomId);
await e1.wait((m) => m.type === 'history');
const ep = await encryptMessage(A.key, { t: 'typing', c: 'dev1', n: 'Alpha' });
e1.send({ type: 'send', eph: true, cid: crypto.randomUUID(), ...ep });
const relayed = await e2.wait((m) => m.type === 'eph');
ok(!!relayed && (await decryptMessage(A.key, relayed.m))?.t === 'typing', 'ephemeral relayed to peers');
await sleep(200);
ok(!e1.q.some((m) => m.type === 'eph'), 'ephemeral not echoed to sender');
const e3 = await client(A.roomId);
await e3.wait((m) => m.type === 'history');
ok(e3.q.find((m) => m.type === 'history').messages.length === 2, 'ephemeral never stored');

console.log('photos (large payload)');
const idImg = crypto.randomUUID();
const fakeImg = 'data:image/jpeg;base64,' + 'A'.repeat(170000);
await post(a, A.key, { ...msg(idImg, ''), x: undefined, img: fakeImg });
ok(!!(await a.wait((m) => m.type === 'ack' && m.cid === idImg)), '170 KB photo accepted');
const imgMsg = await b.wait((m) => m.type === 'msg' && m.m.ct.length > 100000);
const imgDec = imgMsg && (await decryptMessage(A.key, imgMsg.m));
ok(imgDec?.img === fakeImg && isValidMsg(imgDec), 'photo round-trips through encryption intact');

const bigCt = 'A'.repeat(310000);
const ackCount = a.q.filter((m) => m.type === 'ack').length;
a.send({ type: 'send', cid: crypto.randomUUID(), iv: 'AAAAAAAAAAAAAAAA', ct: bigCt, ttl: 60 });
await sleep(400);
ok(a.q.filter((m) => m.type === 'ack').length === ackCount, 'oversize ciphertext is refused');

console.log('expiry');
const idShort = crypto.randomUUID();
await post(a, A.key, msg(idShort, 'short lived', 5), { ttl: 5 });
await a.wait((m) => m.type === 'ack' && m.cid === idShort);
const idClamp = crypto.randomUUID();
await post(a, A.key, msg(idClamp, 'ttl=1 is clamped to 5s'), { ttl: 1 });
await sleep(2200);
const mid = await client(A.roomId);
await mid.wait((m) => m.type === 'history');
ok(mid.q.find((m) => m.type === 'history').messages.length >= 2, 'still stored before expiry (ttl clamped to >= 5s)');
await sleep(4500);
const late = await client(A.roomId);
await late.wait((m) => m.type === 'history');
const lateIds = late.q.find((m) => m.type === 'history').messages.map((m) => m.seq);
const midIds = mid.q.find((m) => m.type === 'history').messages;
ok(lateIds.length < midIds.length, 'expired messages are gone from history');
await sleep(1200);
const dbNow = JSON.parse(fs.readFileSync(DB, 'utf8'));
ok(dbNow.messages.every((m) => m.expiresAt > Date.now()), 'expired messages deleted from the JSON file');

console.log('persistence');
const idKeep = crypto.randomUUID();
await post(a, A.key, msg(idKeep, 'survives restart'));
await a.wait((m) => m.type === 'ack' && m.cid === idKeep);
await stopServer();
await startServer();
const afterRestart = await client(A.roomId);
const hist = await afterRestart.wait((m) => m.type === 'history');
const texts = [];
for (const m of hist.messages) texts.push((await decryptMessage(A.key, m))?.x);
ok(texts.includes('survives restart'), 'messages survive a server restart');

console.log('rate limiting');
const flood = await client(A.roomId);
const fp = await encryptMessage(A.key, { t: 'typing', c: 'x', n: 'x' });
for (let i = 0; i < 120; i++) {
  if (flood.ws.readyState !== 1) break;
  flood.send({ type: 'send', eph: true, cid: crypto.randomUUID(), ...fp });
}
await sleep(500);
ok(flood.closed === 1008, 'flooding connection is closed (1008)');
const polite = await client(A.roomId);
await sleep(200);
ok(polite.closed === null, 'other connections keep working');

let rejected = 0;
const many = [];
for (let i = 0; i < 40; i++) many.push(client(A.roomId).catch(() => null));
const conns = (await Promise.all(many)).filter(Boolean);
await sleep(500);
rejected = conns.filter((c) => c.closed === 1008).length;
ok(rejected > 0, `connection storm is throttled (${rejected} of 40 rejected)`);

/* ---------------------------------------------------------------- */
await stopServer();
try { fs.unlinkSync(DB); } catch {}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
