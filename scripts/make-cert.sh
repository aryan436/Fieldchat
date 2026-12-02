#!/bin/sh
# Self-signed certificate for quick LAN testing.
# usage: npm run cert -- 192.168.1.20      (your server's LAN IP or hostname; default: localhost)
# For installable/offline use (service workers) browsers need a TRUSTED cert: use mkcert or a real domain.
set -e
HOST="${1:-localhost}"
if echo "$HOST" | grep -Eq '^[0-9.]+$'; then SAN="IP:$HOST,DNS:localhost,IP:127.0.0.1"; else SAN="DNS:$HOST,DNS:localhost,IP:127.0.0.1"; fi
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -keyout certs/key.pem -out certs/cert.pem -subj "/CN=$HOST" -addext "subjectAltName=$SAN"
echo "Created certs/key.pem and certs/cert.pem (server uses them automatically)."
