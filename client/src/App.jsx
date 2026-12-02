import React, { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { decryptMessage, encryptMessage, importRoom, newKeyString, parseInvite } from './crypto.js';
import { fmt, isValidMsg, IMG_PREFIX, MAX_IMG, MAX_TEXT } from './payload.js';
import { notify, warmUp } from './notify.js';

const TTLS = [
  { label: '10 sec', value: 10 },
  { label: '1 min', value: 60 },
  { label: '5 min', value: 300 },
  { label: '1 hour', value: 3600 },
  { label: '24 hours', value: 86400 },
];
const LOCKS = [
  { label: 'Lock off', value: 0 },
  { label: 'Lock 30s', value: 30 },
  { label: 'Lock 1m', value: 60 },
  { label: 'Lock 5m', value: 300 },
];
const SESSION_KEY = 'fc_session';

/* ------------------------------------------------------------------ */
function Login({ inviteKey, onJoin }) {
  const [name, setName] = useState('');
  const [paste, setPaste] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function go(k, created) {
    if (!name.trim()) return setErr('Enter your callsign / name first.');
    setErr('');
    setBusy(true);
    warmUp(); // must run inside a click for sound + notification permission
    try {
      await onJoin({ k, name: name.trim().slice(0, 40), created });
    } catch {
      setErr('That invite is not valid.');
      setBusy(false);
    }
  }
  function joinPasted() {
    const k = parseInvite(paste);
    if (!k) return setErr('Paste the full invite link (or the key).');
    go(k, false);
  }

  return (
    <div className="card login">
      <h1>FieldChat</h1>
      <p className="muted">
        End-to-end encrypted. Messages disappear. Rooms are random keys shared by link or QR, so there is no password to
        guess.
      </p>
      <input placeholder="Your callsign / name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
      {inviteKey ? (
        <button disabled={busy} onClick={() => go(inviteKey, false)}>
          {busy ? 'Joining…' : 'Join invited room'}
        </button>
      ) : (
        <>
          <button disabled={busy} onClick={() => go(newKeyString(), true)}>
            {busy ? 'Creating…' : 'Create new room'}
          </button>
          <div className="or muted">or join with an invite</div>
          <input placeholder="Paste invite link" value={paste} onChange={(e) => setPaste(e.target.value)} />
          <button className="ghost" disabled={busy} onClick={joinPasted}>
            Join room
          </button>
        </>
      )}
      {err && <div className="err">{err}</div>}
    </div>
  );
}

/* ------------------------------------------------------------------ */
function Invite({ k, onClose }) {
  const link = `${location.origin}/#k=${k}`;
  const [qr, setQr] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    QRCode.toDataURL(link, { margin: 2, width: 240 }).then(setQr).catch(() => {});
  }, [link]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {}
  }
  return (
    <div className="invite">
      <p className="small">
        Share this in person or over a channel you trust. <b>Anyone who has it can read and write in this room.</b>
      </p>
      {qr && <img className="qr" src={qr} alt="Invite QR code" />}
      <input readOnly value={link} onFocus={(e) => e.target.select()} />
      <div className="row">
        <button onClick={copy}>{copied ? 'Copied' : 'Copy link'}</button>
        <button className="ghost" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => {
      URL.revokeObjectURL(url);
      // Re-encoding through a canvas also strips EXIF data (camera GPS etc).
      for (const [max, q] of [[800, 0.6], [640, 0.5], [480, 0.4], [320, 0.3]]) {
        const s = Math.min(1, max / Math.max(im.width, im.height));
        const cv = document.createElement('canvas');
        cv.width = Math.max(1, Math.round(im.width * s));
        cv.height = Math.max(1, Math.round(im.height * s));
        cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
        const d = cv.toDataURL('image/jpeg', q);
        if (d.startsWith(IMG_PREFIX) && d.length <= MAX_IMG) return resolve(d);
      }
      reject(new Error('Image too large'));
    };
    im.onerror = () => reject(new Error('Could not read that image'));
    im.src = url;
  });
}

/* ------------------------------------------------------------------ */
function Chat({ session, created, onWipe }) {
  const { roomId, key, name, c: me, k } = session;
  const OUT = `fc_out_${roomId}`;

  const [msgs, setMsgs] = useState([]);
  const [text, setText] = useState('');
  const [ttl, setTtl] = useState(60);
  const [tick, setTick] = useState(Date.now());
  const [online, setOnline] = useState(false);
  const [peers, setPeers] = useState({});
  const [locked, setLocked] = useState(false);
  const [muted, setMuted] = useState(() => localStorage.getItem('fc_muted') === '1');
  const [lockAfter, setLockAfter] = useState(() => Number(localStorage.getItem('fc_lock') ?? 60));
  const [showInvite, setShowInvite] = useState(created);
  const [err, setErr] = useState('');

  const wsRef = useRef(null);
  const offset = useRef(0); // server clock minus local clock
  const outbox = useRef([]); // encrypted messages waiting for the server's ack
  const inflight = useRef(new Set());
  const seen = useRef(new Set());
  const flushRef = useRef(() => {});
  const ephRef = useRef(() => {});
  const lastActive = useRef(Date.now());
  const lastTyping = useRef(0);
  const escs = useRef([]);
  const bottom = useRef(null);
  const fileRef = useRef(null);
  const mutedRef = useRef(muted);
  const lockedRef = useRef(locked);
  const lockAfterRef = useRef(lockAfter);
  const wipeRef = useRef(onWipe);
  mutedRef.current = muted;
  lockedRef.current = locked;
  lockAfterRef.current = lockAfter;
  wipeRef.current = onWipe;

  const srvNow = () => Date.now() + offset.current;
  const persist = () => {
    try {
      localStorage.setItem(OUT, JSON.stringify(outbox.current));
    } catch {}
  };
  const flash = (m) => {
    setErr(m);
    setTimeout(() => setErr(''), 4000);
  };

  const addMsg = useCallback(
    (p, status) => {
      setMsgs((prev) => {
        if (prev.some((x) => x.id === p.id)) return prev;
        return [...prev, { ...p, mine: p.c === me, status }].sort((a, b) => a.ts - b.ts);
      });
    },
    [me]
  );

  /* ---- connection: WebSocket with auto-reconnect and an offline outbox ---- */
  useEffect(() => {
    let stop = false;
    let retry = 0;
    let timer;

    // restore anything that was queued when the app was last closed
    try {
      outbox.current = JSON.parse(localStorage.getItem(OUT) || '[]').filter((o) => o.exp > Date.now());
      persist();
      (async () => {
        for (const o of outbox.current) {
          const p = await decryptMessage(key, o);
          if (p && isValidMsg(p)) {
            seen.current.add(p.id);
            addMsg(p, 'queued');
          }
        }
      })();
    } catch {}

    const sendEph = (obj) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== 1) return;
      encryptMessage(key, obj).then(({ iv, ct }) => {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'send', eph: true, cid: crypto.randomUUID(), iv, ct }));
      });
    };
    ephRef.current = sendEph;

    const flush = () => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== 1) return;
      const t = srvNow();
      // a message whose lifetime ended before it could be delivered is dropped
      outbox.current = outbox.current.filter((o) => o.exp > t);
      persist();
      for (const o of outbox.current) {
        if (inflight.current.size >= 20) break; // stay under the server's rate limit
        if (inflight.current.has(o.cid)) continue;
        inflight.current.add(o.cid);
        ws.send(
          JSON.stringify({
            type: 'send',
            cid: o.cid,
            iv: o.iv,
            ct: o.ct,
            ttl: Math.max(5, Math.ceil((o.exp - t) / 1000)),
          })
        );
      }
    };
    flushRef.current = flush;

    async function handle(m, live) {
      const p = await decryptMessage(key, m);
      if (!p) return;
      if (p.t === 'msg') {
        if (!isValidMsg(p)) return;
        if (p.exp <= srvNow()) return; // the expiry is inside the encrypted payload; the server can't extend it
        if (seen.current.has(p.id)) {
          setMsgs((prev) => prev.map((x) => (x.id === p.id && x.status === 'queued' ? { ...x, status: 'sent' } : x)));
          return;
        }
        seen.current.add(p.id);
        addMsg(p, 'sent');
        if (live && p.c !== me && !mutedRef.current) notify({ background: document.hidden || lockedRef.current });
      } else if ((p.t === 'hi' || p.t === 'typing') && typeof p.c === 'string' && p.c !== me && typeof p.n === 'string') {
        const t = Date.now();
        setPeers((prev) => ({
          ...prev,
          [p.c]: { n: p.n.slice(0, 40), seen: t, typingUntil: p.t === 'typing' ? t + 4000 : prev[p.c]?.typingUntil || 0 },
        }));
        if (p.t === 'hi' && p.r) sendEph({ t: 'hi', c: me, n: name }); // someone just connected: say hello back
      }
    }

    function connect() {
      if (stop) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${location.host}/ws?room=${roomId}`);
      wsRef.current = ws;
      ws.onopen = () => {
        retry = 0;
        setOnline(true);
        inflight.current.clear();
        sendEph({ t: 'hi', c: me, n: name, r: 1 });
      };
      ws.onmessage = async (ev) => {
        let d;
        try {
          d = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (d.type === 'hello') {
          offset.current = d.now - Date.now();
          flush();
        } else if (d.type === 'history') {
          for (const m of d.messages) await handle(m, false);
        } else if (d.type === 'msg' || d.type === 'eph') {
          await handle(d.m, true);
        } else if (d.type === 'ack') {
          inflight.current.delete(d.cid);
          outbox.current = outbox.current.filter((o) => o.cid !== d.cid);
          persist();
          setMsgs((prev) => prev.map((x) => (x.id === d.cid ? { ...x, status: 'sent' } : x)));
          flush();
        }
      };
      ws.onclose = () => {
        setOnline(false);
        if (wsRef.current === ws) wsRef.current = null;
        if (!stop) timer = setTimeout(connect, Math.min(10000, 1000 * ++retry));
      };
      ws.onerror = () => ws.close();
    }
    connect();
    const hi = setInterval(() => sendEph({ t: 'hi', c: me, n: name }), 20000);

    return () => {
      stop = true;
      clearTimeout(timer);
      clearInterval(hi);
      wsRef.current?.close();
    };
  }, [roomId, key]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---- 1s tick: countdowns, expiry, stale peers, idle lock ---- */
  useEffect(() => {
    const id = setInterval(() => {
      const t = Date.now();
      const s = t + offset.current;
      setTick(t);
      setMsgs((prev) => (prev.some((m) => m.exp <= s) ? prev.filter((m) => m.exp > s) : prev));
      setPeers((prev) => {
        const alive = Object.entries(prev).filter(([, p]) => t - p.seen < 50000);
        return alive.length === Object.keys(prev).length ? prev : Object.fromEntries(alive);
      });
      if (lockAfterRef.current > 0 && t - lastActive.current > lockAfterRef.current * 1000) setLocked(true);
    }, 1000);
    return () => clearInterval(id);
  }, []);

  /* ---- activity, lock-on-background, Esc x3 = panic wipe ---- */
  useEffect(() => {
    const touch = () => (lastActive.current = Date.now());
    const onKey = (e) => {
      touch();
      if (e.key === 'Escape') {
        const t = Date.now();
        escs.current = [...escs.current.filter((x) => t - x < 1500), t];
        if (escs.current.length >= 3) wipeRef.current();
      }
    };
    const onVis = () => {
      if (document.hidden && lockAfterRef.current > 0) setLocked(true);
      else touch();
    };
    window.addEventListener('pointerdown', touch);
    window.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('pointerdown', touch);
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: 'smooth' });
  }, [msgs.length, locked]);

  /* ---- sending ---- */
  async function sendPayload(extra) {
    const ts = srvNow();
    const id = crypto.randomUUID();
    const payload = { t: 'msg', id, c: me, n: name, ts, exp: ts + ttl * 1000, ...extra };
    const { iv, ct } = await encryptMessage(key, payload);
    seen.current.add(id);
    addMsg(payload, 'queued');
    outbox.current.push({ cid: id, iv, ct, exp: payload.exp });
    persist();
    flushRef.current(); // no-op while offline; the outbox is flushed on reconnect
  }

  function send(e) {
    e.preventDefault();
    const t = text.trim().slice(0, MAX_TEXT);
    if (!t) return;
    setText('');
    sendPayload({ x: t });
  }

  async function pickImage(e) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try {
      await sendPayload({ img: await shrinkImage(f) });
    } catch (ex) {
      flash(ex.message);
    }
  }

  function sendLocation() {
    if (!navigator.geolocation) return flash('Location is not available on this device.');
    flash('Getting location…');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setErr('');
        sendPayload({
          loc: {
            lat: +pos.coords.latitude.toFixed(5),
            lon: +pos.coords.longitude.toFixed(5),
            acc: Math.round(pos.coords.accuracy),
          },
        });
      },
      (ex) => flash('Location error: ' + ex.message),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  }

  function onType(v) {
    setText(v);
    if (v && Date.now() - lastTyping.current > 2000) {
      lastTyping.current = Date.now();
      ephRef.current({ t: 'typing', c: me, n: name });
    }
  }

  function toggleMute() {
    const m = !muted;
    setMuted(m);
    try {
      localStorage.setItem('fc_muted', m ? '1' : '0');
    } catch {}
  }
  function changeLock(v) {
    setLockAfter(v);
    lastActive.current = Date.now();
    try {
      localStorage.setItem('fc_lock', String(v));
    } catch {}
  }

  /* ---- render ---- */
  if (locked) {
    return (
      <div
        className="card lockscreen"
        onClick={() => {
          lastActive.current = Date.now();
          setLocked(false);
        }}
      >
        <div className="big">🔒</div>
        <p>Locked</p>
        <p className="muted">Tap to unlock</p>
      </div>
    );
  }

  const others = Object.values(peers);
  const typing = others.filter((p) => p.typingUntil > tick).map((p) => p.n);
  const queued = msgs.filter((m) => m.status === 'queued').length;

  return (
    <div className="card chat">
      <header>
        <div className="title">
          <strong>FieldChat</strong>
          <span className={online ? 'dot on' : 'dot off'} title={online ? 'connected' : 'offline'} />
        </div>
        <div className="tools">
          <select value={lockAfter} onChange={(e) => changeLock(Number(e.target.value))} title="Auto-lock after inactivity">
            {LOCKS.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
          <button className="icon" title={muted ? 'Unmute' : 'Mute'} onClick={toggleMute}>
            {muted ? '🔕' : '🔔'}
          </button>
          <button className="icon" title="Lock now" onClick={() => setLocked(true)}>
            🔒
          </button>
          <button className="icon" title="Invite" onClick={() => setShowInvite((v) => !v)}>
            🔗
          </button>
          <button className="icon danger" title="Panic wipe (or press Esc 3 times)" onClick={onWipe}>
            🧨
          </button>
        </div>
      </header>

      <div className="status small muted">
        {online ? '' : 'Offline, reconnecting. Messages are queued. · '}
        {others.length ? `Online: ${others.map((p) => p.n).join(', ')}` : 'No one else online'}
        {typing.length ? ` · ${typing.join(', ')} typing…` : ''}
        {queued ? ` · ⏳ ${queued} queued` : ''}
      </div>

      <div className="messages">
        {showInvite && <Invite k={k} onClose={() => setShowInvite(false)} />}
        {msgs.length === 0 && !showInvite && <p className="muted center">No messages. Everything sent here self-destructs.</p>}
        {msgs.map((m) => (
          <div key={m.id} className={'msg' + (m.mine ? ' mine' : '')}>
            <div className="meta">
              <b>{m.n}</b>
              <span>
                {m.status === 'queued' ? '⏳ queued · ' : ''}⏱ {fmt(m.exp - srvNow())}
              </span>
            </div>
            {m.img && <img className="photo" src={m.img} alt="Photo" />}
            {m.loc && (
              <div className="loc">
                📍 {m.loc.lat}, {m.loc.lon} (±{m.loc.acc} m){' '}
                <a
                  href={`https://www.openstreetmap.org/?mlat=${m.loc.lat}&mlon=${m.loc.lon}#map=16/${m.loc.lat}/${m.loc.lon}`}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  map
                </a>
              </div>
            )}
            {m.x && <div className="body">{m.x}</div>}
          </div>
        ))}
        <div ref={bottom} />
      </div>

      {err && <div className="err">{err}</div>}

      <form className="composer" onSubmit={send}>
        <div className="ctools">
          <span className="muted small">Disappears after</span>
          <select value={ttl} onChange={(e) => setTtl(Number(e.target.value))} title="Disappears after">
            {TTLS.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
          <span className="spacer" />
          <button type="button" className="icon" title="Send photo" onClick={() => fileRef.current?.click()}>
            📷
          </button>
          <button type="button" className="icon" title="Send my location" onClick={sendLocation}>
            📍
          </button>
          <input ref={fileRef} type="file" accept="image/*" hidden onChange={pickImage} />
        </div>
        <div className="cmain">
          <input placeholder="Type a message…" value={text} maxLength={MAX_TEXT} onChange={(e) => onType(e.target.value)} autoFocus />
          <button>Send</button>
        </div>
      </form>
    </div>
  );
}

/* ------------------------------------------------------------------ */
export default function App() {
  const [session, setSession] = useState(null);
  const [created, setCreated] = useState(false);
  const [ready, setReady] = useState(false);
  const [inviteKey, setInviteKey] = useState(() => parseInvite(location.hash));

  // Reopening the installed app restores the room from this device (cleared by the panic wipe).
  useEffect(() => {
    (async () => {
      if (!inviteKey) {
        try {
          const s = JSON.parse(localStorage.getItem(SESSION_KEY));
          if (s?.k && s?.name && s?.c) setSession({ ...s, ...(await importRoom(s.k)) });
        } catch {}
      }
      setReady(true);
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function join({ k, name, created }) {
    const room = await importRoom(k);
    const s = { k, name, c: crypto.randomUUID() };
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    } catch {}
    history.replaceState(null, '', location.pathname); // keep the key out of the address bar
    setInviteKey(null);
    setCreated(created);
    setSession({ ...s, ...room });
  }

  function wipe() {
    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch {}
    history.replaceState(null, '', location.pathname);
    setInviteKey(null);
    setCreated(false);
    setSession(null);
  }

  if (!ready) return null;
  return session ? (
    <Chat key={session.roomId} session={session} created={created} onWipe={wipe} />
  ) : (
    <Login inviteKey={inviteKey} onJoin={join} />
  );
}
