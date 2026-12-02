# FieldChat

End-to-end encrypted chat with disappearing messages, built for field teams on bad networks.

- **Frontend:** React (Vite), installable as a PWA
- **Backend:** Node.js (Express + `ws`)
- **Database:** one JSON file (`server/db.json`), ciphertext only

## Run

```bash
npm run install:all
npm run build
npm start            # http://localhost:3000
```

Tests (server + crypto, ~30 s): `npm test`

### HTTPS (required away from localhost)

Browsers only allow encryption, location, install and service workers on **HTTPS or localhost**.

- Quick LAN test: `npm run cert -- 192.168.1.20` (your server's IP or hostname), then `npm start`.
  The server uses `certs/key.pem` + `certs/cert.pem` automatically. Self-signed certs show a warning and
  **will not let the app install or work offline**.
- Real use: a trusted cert. Either `mkcert`, or a domain with Caddy/nginx in front
  (set `TRUST_PROXY=1` so rate limits see real client IPs). Custom paths: `HTTPS_KEY`, `HTTPS_CERT`.

Other env vars: `PORT` (3000), `DB_FILE` (`server/db.json`).

## Using it

1. **Create new room** → share the invite **link or QR** (🔗) with your team, ideally in person.
2. Others open the link, enter a callsign, and they are in.
3. Pick how long each message lives (10 s – 24 h) before sending.

| Button | What it does |
|---|---|
| 📷 | Send a photo (shrunk to ~170 KB, EXIF/GPS metadata stripped) |
| 📍 | Send your location (coordinates + map link) |
| 🔔/🔕 | Sound + vibration on new messages. In the background it shows a content-free "New message" |
| 🔒 + "Lock …" | Hides the screen now, when the app goes to the background, or after inactivity. Tap to unlock |
| 🧨 | **Panic wipe**: erases the key, queue and settings from this device and returns to the start screen. Also: press **Esc 3×** |

Offline or on a weak signal: messages you send are encrypted, queued on the device, and delivered when
the connection returns (a message whose timer runs out before delivery is dropped). The app shell is
cached, so it opens with no signal once installed.

## How it works

- A room is a random 256-bit key, shared as `https://host/#k=<key>`. Everything after `#` stays in the
  browser; the address bar is cleaned right after joining. There is no passphrase to guess.
- The server only knows `roomId = SHA-256(key)`. Messages (name, text, photo, location **and the expiry
  time**) are AES-256-GCM encrypted in the browser. The server stores `{room, iv, ciphertext, deleteAt}`.
- Clients enforce the expiry that is inside the encrypted message, so a modified server cannot make a
  message live longer than its sender chose. The server deletes expired ciphertext every second.
- Transport is WebSocket with auto-reconnect. Typing/presence are encrypted too and relayed, never stored.
- Abuse limits: per-connection and per-IP rate limits, connection caps, size caps, 50 MB total store.

## Limitations (please read)

- **One shared key = no individual identity.** Anyone with the link can read, write and pick any name.
  To remove someone, create a new room and share the new link.
- **No forward secrecy.** If the key leaks later, ciphertext someone recorded earlier can be read.
- **The server still sees metadata:** IP addresses, which room, message timing/size and chosen lifetime.
- **Nothing stops a screenshot or a photo of the screen** before a message expires.
- **The lock screen is a privacy screen, not authentication.** The room key is stored on the device so the
  app can reopen; use the panic wipe if a device may be taken. Use the phone's own screen lock too.
- **Notifications only work while the app/tab is alive.** There is no push server, so a phone that has
  fully suspended the browser will not alert you.
- Opening a location's "map" link contacts openstreetmap.org. Sharing the invite link through other
  chat apps may leave it in their logs: prefer the QR code or in-person sharing.
- The JSON file store is meant for small teams (tens of users), not large scale.
