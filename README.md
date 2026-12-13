# Sync Server

A simple, zero-build Node.js server (`node server.js`) that listens for HTTP and WebSocket sync requests and routes them dynamically to SQLite-backed adapters (`logseq`, `notes`, or your own).

## Quick Start (2 Commands)

```bash
npm install
node server.js
```

That's it — no build step, no extra users, and SQLite databases are created automatically under `./data/`.

By default it listens on `http://0.0.0.0:8787`. Verify it is running:
```bash
curl http://localhost:8787/health
```

### Optional `.env`
Copy `.env.example` to `.env` if you want to change the port, data folder, or add an `API_TOKEN`:
```bash
cp .env.example .env
```

---

## How Requests Are Routed

Both HTTP and WebSocket requests route to the matching service via `?service=<name>`:

- **Logseq DB Sync:** `https://mywebaddress.com/type?service=logseq` (HTTP + WebSocket)
- **Notes Sync:** `https://mywebaddress.com/type?service=notes` (HTTP + WebSocket)

Malformed client URLs like `/type?service=logseq/graphs` or `/type?service=logseq/graphs?since=0` are automatically normalized, and `X-Service-Name` headers or `sync_service` cookies are used as fallbacks if a client drops query parameters on follow-up requests.

---

## Usage Examples

### Notes Sync (`service=notes`)
```bash
# Save / update a note
curl -X PUT "http://localhost:8787/type/notes/my-note?service=notes" \
  -H "Content-Type: application/json" \
  -d '{"title":"Todo","content":"Buy milk","format":"markdown"}'

# Fetch a note
curl "http://localhost:8787/type/notes/my-note?service=notes"

# Update with revision conflict check (returns 409 if stale)
curl -X PUT "http://localhost:8787/type/notes/my-note?service=notes" \
  -H "Content-Type: application/json" \
  -d '{"content":"Buy oat milk","expectedRevision":1}'
```

### Logseq DB Sync (`service=logseq`)
Set your Logseq Custom Sync Server URL to `https://mywebaddress.com/type?service=logseq`.
- Graphs: `GET/POST /type/graphs?service=logseq`
- Transactions: `GET/POST /type/graphs/:id/txs?service=logseq`
- Assets: `POST /type/assets?service=logseq` (`prepare` / `complete`) and `PUT/GET /type/assets/:key?service=logseq`
- Real-time sync: WebSocket `ws://localhost:8787/type?service=logseq&graphId=<id>` (`pull`, `tx/batch`, `ping`)

---

## Optional Production Setup (Ubuntu)

- **Run in background with `systemd`:** Edit `WorkingDirectory` and `User` in [`sync-gateway.service`](sync-gateway.service), then:
  ```bash
  sudo cp sync-gateway.service /etc/systemd/system/
  sudo systemctl enable --now sync-gateway
  ```
- **HTTPS Reverse Proxy:** Use [`Caddyfile`](Caddyfile) or [`nginx.conf`](nginx.conf).
- **Automated SQLite Backups:** Run [`backup.sh`](backup.sh) via `cron` (uses `sqlite3 .backup` + optional `rclone`).

---

## Adding a New Service

1. Create `services/myservice.js` implementing `init()`, `handleHttp(req, res)`, `handleUpgrade(req, socket, head)`, `healthCheck()`, and `backup()`.
2. Register it in [`services.config.js`](services.config.js).
3. Add it to `ENABLED_SERVICES` in `.env` (or default list) and restart `node server.js`.
