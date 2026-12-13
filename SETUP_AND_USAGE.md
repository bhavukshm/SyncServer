# Sync Gateway — Setup & Usage Guide

This guide explains how to install, configure, deploy on bare-metal Ubuntu with `systemd`, and use the multi-service Sync Gateway (`logseq`, `notes`, and custom adapters).

---

## Table of Contents

1. [Prerequisites](#1-prerequisites)
2. [Local Development Setup](#2-local-development-setup)
3. [Production Bare-Metal Setup (Ubuntu + systemd)](#3-production-bare-metal-setup-ubuntu--systemd)
4. [Reverse Proxy Setup (Caddy or Nginx)](#4-reverse-proxy-setup-caddy-or-nginx)
5. [Configuration Reference (`.env`)](#5-configuration-reference-env)
6. [How Routing & Edge-Case Normalization Work](#6-how-routing--edge-case-normalization-work)
7. [Using `service=logseq` (Logseq DB Sync)](#7-using-servicelogseq-logseq-db-sync)
8. [Using `service=notes` (Notes / KV Sync)](#8-using-servicenotes-notes--kv-sync)
9. [Admin Operations & Automated SQLite Backups](#9-admin-operations--automated-sqlite-backups)
10. [Adding a New Sync Service Adapter](#10-adding-a-new-sync-service-adapter)
11. [Troubleshooting](#11-troubleshooting)

---

## 1. Prerequisites

On your Ubuntu server (22.04 LTS / 24.04 LTS):

- **Node.js 22 LTS** (or newer, `>=22.0.0`)
- **Build tools** (only needed if `better-sqlite3` compiles from source): `build-essential`, `python3`
- **Backup tools:** `sqlite3`, `rsync`, and `rclone` (optional, for off-site cloud backups)
- **Reverse proxy:** Caddy v2 or Nginx

```bash
sudo apt-get update
sudo apt-get install -y curl build-essential python3 sqlite3 rsync rclone
```

Verify Node.js version:

```bash
node -v   # Should output v22.x.x or higher
```

---

## 2. Local Development Setup

```bash
# 1. Install dependencies and build TypeScript
npm install
npm run build

# 2. Create local environment file
cp .env.example .env
```

Edit `.env` for local testing (for example, storing data inside `./data` instead of `/opt/sync-gateway/data`):

```env
NODE_ENV=development
HOST=127.0.0.1
PORT=8787
BASE_URL=http://127.0.0.1:8787
DATA_DIR=./data
LOGSEQ_DATA_DIR=./data/logseq
LOGSEQ_DB_PATH=./data/logseq/db.sqlite
LOGSEQ_ASSETS_DIR=./data/logseq/assets
NOTES_DATA_DIR=./data/notes
NOTES_DB_PATH=./data/notes/db.sqlite
ADMIN_TOKEN=dev-admin-secret
LOGSEQ_API_TOKEN=dev-logseq-token
NOTES_API_TOKEN=dev-notes-token
```

Run tests or start the server:

```bash
npm test       # Runs tsc build + all unit and integration tests
npm run dev    # Runs with tsx watch (auto-reloads on edits)
npm start      # Runs compiled dist/index.js
```

---

## 3. Production Bare-Metal Setup (Ubuntu + `systemd`)

### Step 1: Create the system user and directories

```bash
sudo useradd --system --home /opt/sync-gateway --shell /usr/sbin/nologin syncgateway
sudo mkdir -p /opt/sync-gateway/data/logseq/assets /opt/sync-gateway/data/notes
```

### Step 2: Copy project, install, and build

```bash
sudo cp -r . /opt/sync-gateway/
cd /opt/sync-gateway
sudo npm install --omit=dev
sudo npm run build
```

### Step 3: Create and secure `.env`

```bash
sudo cp /opt/sync-gateway/.env.example /opt/sync-gateway/.env
```

Generate strong random tokens:

```bash
openssl rand -hex 32
```

Edit `/opt/sync-gateway/.env` and set:

- `BASE_URL=https://mywebaddress.com`
- `ADMIN_TOKEN=<random-secret-1>`
- `LOGSEQ_API_TOKEN=<random-secret-2>` (if using `LOGSEQ_AUTH_MODE=bypass`)
- `NOTES_API_TOKEN=<random-secret-3>`

Restrict permissions and set ownership:

```bash
sudo chown -R syncgateway:syncgateway /opt/sync-gateway
sudo chmod 600 /opt/sync-gateway/.env
```

### Step 4: Install and enable the `systemd` service

```bash
sudo cp /opt/sync-gateway/deploy/sync-gateway.service /etc/systemd/system/sync-gateway.service
sudo systemctl daemon-reload
sudo systemctl enable --now sync-gateway
```

Check status and logs:

```bash
sudo systemctl status sync-gateway
sudo journalctl -u sync-gateway -f
```

Verify local health before configuring TLS/reverse proxy:

```bash
curl -s http://127.0.0.1:8787/health
```

---

## 4. Reverse Proxy Setup (Caddy or Nginx)

The gateway listens on `127.0.0.1:8787`. Expose it over HTTPS (`https://mywebaddress.com`) using either Caddy or Nginx.

### Option A: Caddy (Recommended — Automatic HTTPS)

Copy [deploy/Caddyfile](deploy/Caddyfile) into `/etc/caddy/Caddyfile` (update `mywebaddress.com` to your domain):

```bash
sudo cp /opt/sync-gateway/deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

### Option B: Nginx

Copy [deploy/nginx.conf](deploy/nginx.conf), update `mywebaddress.com` and SSL certificate paths, then enable it:

```bash
sudo cp /opt/sync-gateway/deploy/nginx.conf /etc/nginx/sites-available/sync-gateway.conf
sudo ln -s /etc/nginx/sites-available/sync-gateway.conf /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

Verify over HTTPS:

```bash
curl -s https://mywebaddress.com/health
curl -s "https://mywebaddress.com/type?service=logseq&action=health"
curl -s "https://mywebaddress.com/type?service=notes&action=health"
```

---

## 5. Configuration Reference (`.env`)

| Variable                                                        | Default                 | Description                                              |
| :-------------------------------------------------------------- | :---------------------- | :------------------------------------------------------- |
| `HOST` / `PORT`                                                 | `127.0.0.1` / `8787`    | Bind address and port for the gateway                    |
| `BASE_URL`                                                      | `http://127.0.0.1:8787` | Public URL used to construct asset upload URLs           |
| `TRUST_PROXY`                                                   | `true`                  | Trust `X-Forwarded-*` headers from Caddy/Nginx           |
| `LOG_LEVEL`                                                     | `info`                  | `debug`, `info`, `warn`, or `error`                      |
| `ENABLED_SERVICES`                                              | `logseq,notes`          | Comma-separated adapters from `src/services.config.ts`   |
| `ADMIN_TOKEN`                                                   | _(empty)_               | Token for `/admin/*` endpoints and admin fallback        |
| `ENABLE_SERVICE_COOKIE`                                         | `true`                  | Sets `sync_service` cookie on query/header requests      |
| `SERVICE_COOKIE_NAME`                                           | `sync_service`          | Cookie name used when clients drop `?service=...`        |
| `LOGSEQ_AUTH_MODE`                                              | `bypass`                | `bypass`, `jwt`, or `cognito`                            |
| `LOGSEQ_API_TOKEN`                                              | _(empty)_               | Static Bearer/query token when `LOGSEQ_AUTH_MODE=bypass` |
| `LOGSEQ_ALLOW_ANONYMOUS`                                        | `false`                 | Allow unauthenticated requests in `bypass` mode          |
| `LOGSEQ_JWT_SECRET`                                             | _(empty)_               | HS256 secret when `LOGSEQ_AUTH_MODE=jwt`                 |
| `COGNITO_REGION` / `COGNITO_USER_POOL_ID` / `COGNITO_CLIENT_ID` | —                       | AWS Cognito settings when `LOGSEQ_AUTH_MODE=cognito`     |
| `NOTES_API_TOKEN`                                               | _(empty)_               | Bearer token for `service=notes`                         |
| `NOTES_ALLOW_ANONYMOUS`                                         | `false`                 | Allow unauthenticated requests to `service=notes`        |

---

## 6. How Routing & Edge-Case Normalization Work

The normalizer in [src/core/normalizer.ts](src/core/normalizer.ts) resolves both HTTP and WebSocket `upgrade` traffic using this precedence:

1. **Query parameter (`?service=...`)** — Handles standard and malformed client URLs:
   - `/type?service=logseq` -> `service = "logseq"`, `subPath = "/"`
   - `/type/graphs?service=logseq` -> `service = "logseq"`, `subPath = "/graphs"`
   - `/type?service=logseq/graphs/my-graph` -> `service = "logseq"`, `subPath = "/graphs/my-graph"`
   - `/type?service=logseq/graphs?since=5` -> `service = "logseq"`, `subPath = "/graphs"`, `query.since = "5"`
2. **Path prefix fallback:**
   - `/s/logseq/graphs` or `/type/logseq/graphs` -> `service = "logseq"`, `subPath = "/graphs"`
3. **Header fallback:**
   - `X-Service-Name: notes` on `/notes/doc-1` -> `service = "notes"`, `subPath = "/notes/doc-1"`
4. **Cookie fallback:**
   - When `ENABLE_SERVICE_COOKIE=true`, initial requests with `?service=...` or `X-Service-Name` set an `HttpOnly` cookie (`sync_service=<name>`). Follow-up sub-requests that omit `?service=...` automatically inherit the active service from the cookie.

---

## 7. Using `service=logseq` (Logseq DB Sync)

### Pointing Logseq / Clients to the Gateway

Configure your custom sync URL as:

```text
https://mywebaddress.com/type?service=logseq
```

Pass authentication via one of:

- Header: `Authorization: Bearer <LOGSEQ_API_TOKEN>` (or Cognito/JWT token)
- Query param (useful for WebSockets): `&token=<LOGSEQ_API_TOKEN>`

### Switching Auth Modes

- **Self-hosted static token (simplest):**
  ```env
  LOGSEQ_AUTH_MODE=bypass
  LOGSEQ_ALLOW_ANONYMOUS=false
  LOGSEQ_API_TOKEN=your-secret-token
  ```
- **JWT (HS256 or custom JWKS):**
  ```env
  LOGSEQ_AUTH_MODE=jwt
  LOGSEQ_JWT_SECRET=your-hmac-secret
  LOGSEQ_JWT_ISSUER=https://auth.mywebaddress.com
  ```
- **AWS Cognito:**
  ```env
  LOGSEQ_AUTH_MODE=cognito
  COGNITO_REGION=us-east-1
  COGNITO_USER_POOL_ID=us-east-1_XXXXXXXXX
  COGNITO_CLIENT_ID=xxxxxxxxxxxxxxxxxxxxxxxxxx
  ```

### HTTP API Examples

**Create / Ensure a Graph:**

```bash
curl -X POST "https://mywebaddress.com/type/graphs?service=logseq" \
  -H "Authorization: Bearer $LOGSEQ_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"id":"personal-db","name":"Personal DB"}'
```

**List Graphs:**

```bash
curl "https://mywebaddress.com/type/graphs?service=logseq" \
  -H "Authorization: Bearer $LOGSEQ_API_TOKEN"
```

**Push & Pull Transactions over HTTP:**

```bash
# Push a transaction batch
curl -X POST "https://mywebaddress.com/type/graphs/personal-db/tx/batch?service=logseq" \
  -H "Authorization: Bearer $LOGSEQ_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"clientId":"laptop-1","ops":[{"op":"add","entity":1,"val":"Hello"}]}'

# Pull transactions since tx 0
curl "https://mywebaddress.com/type/graphs/personal-db/txs?service=logseq&since=0" \
  -H "Authorization: Bearer $LOGSEQ_API_TOKEN"
```

**Binary Asset Upload Flow (`prepare` -> `PUT` -> `complete` -> `GET`):**

```bash
SHA=$(sha256sum photo.png | awk '{print $1}')
SIZE=$(stat -c%s photo.png)

# 1. Prepare
PREP=$(curl -s -X POST "https://mywebaddress.com/type/assets?service=logseq" \
  -H "Authorization: Bearer $LOGSEQ_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"action\":\"prepare\",\"graphId\":\"personal-db\",\"filename\":\"photo.png\",\"contentType\":\"image/png\",\"size\":$SIZE,\"checksum\":\"$SHA\"}")

UPLOAD_URL=$(echo "$PREP" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.uploadUrl)")
ASSET_KEY=$(echo "$PREP" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.assetKey)")

# 2. Upload binary
curl -X PUT "$UPLOAD_URL" \
  -H "Authorization: Bearer $LOGSEQ_API_TOKEN" \
  -H "Content-Type: image/png" \
  -H "x-amz-meta-checksum: $SHA" \
  --data-binary @photo.png

# 3. Complete
curl -X POST "https://mywebaddress.com/type/assets?service=logseq" \
  -H "Authorization: Bearer $LOGSEQ_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"action\":\"complete\",\"assetKey\":\"$ASSET_KEY\"}"
```

### Real-Time WebSocket Sync

Connect to:

```text
wss://mywebaddress.com/type?service=logseq&graphId=personal-db&token=<LOGSEQ_API_TOKEN>
```

Supported JSON frames:

- `{"type":"ping"}` -> `{"type":"pong","ts":...}`
- `{"type":"auth","token":"...","graphId":"personal-db"}` -> `{"type":"auth/ok",...}`
- `{"type":"join","graphId":"personal-db"}` -> `{"type":"join/ok","headTx":0}`
- `{"type":"pull","graphId":"personal-db","afterTx":0}` -> `{"type":"pull/ok","headTx":...,"txs":[...]}`
- `{"type":"tx/batch","graphId":"personal-db","ops":[...]}` -> `{"type":"tx/ok","headTx":...,"tx":{...}}` (and broadcasts `tx/batch` to all other sockets subscribed to `personal-db`)

---

## 8. Using `service=notes` (Notes / KV Sync)

### Create or Update a Note (with Optimistic Concurrency)

```bash
# Create note (returns revision: 1)
curl -X PUT "https://mywebaddress.com/type/notes/daily-2026-12-13?service=notes" \
  -H "Authorization: Bearer $NOTES_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title":"Daily Note","content":"# Tasks\n- Deploy gateway","format":"markdown","tags":["daily"]}'

# Update note with conflict check (expectedRevision or If-Match header)
curl -X PUT "https://mywebaddress.com/type/notes/daily-2026-12-13?service=notes" \
  -H "Authorization: Bearer $NOTES_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content":"# Tasks\n- Done!","expectedRevision":1}'
```

If another client updated the note first, the server responds with `409 Conflict` and `{"ok":false,"code":"CONFLICT","current":{...}}`.

### List / Delta Sync / Delete

```bash
# Incremental pull since timestamp (ms)
curl "https://mywebaddress.com/type/notes?service=notes&since=1765600000000&includeDeleted=true" \
  -H "Authorization: Bearer $NOTES_API_TOKEN"

# Batch push + pull
curl -X POST "https://mywebaddress.com/type/notes/sync?service=notes" \
  -H "Authorization: Bearer $NOTES_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"since":0,"changes":[{"id":"note-2","content":"Batch note"}]}'

# Soft delete (creates tombstone for sync clients)
curl -X DELETE "https://mywebaddress.com/type/notes/daily-2026-12-13?service=notes" \
  -H "Authorization: Bearer $NOTES_API_TOKEN"
```

---

## 9. Admin Operations & Automated SQLite Backups

### On-Demand Hot Backup via HTTP

Uses SQLite's online backup API (`db.backup(...)`) without stopping the server:

```bash
curl -X POST "https://mywebaddress.com/admin/backup" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

### Automated `cron` Backup + `rclone` Off-Site Sync

Configure an `rclone` remote first (optional):

```bash
rclone config
```

Test [deploy/backup.sh](deploy/backup.sh) manually:

```bash
sudo RCLONE_REMOTE="b2:my-sync-backups/sync-gateway" /opt/sync-gateway/deploy/backup.sh
```

Schedule hourly backups in `crontab` (`sudo crontab -e`):

```cron
0 * * * * RCLONE_REMOTE="b2:my-sync-backups/sync-gateway" RETENTION_DAYS=14 /opt/sync-gateway/deploy/backup.sh >> /var/log/sync-gateway-backup.log 2>&1
```

The script uses `flock` to avoid overlapping runs, snapshots every `<DATA_DIR>/<service>/db.sqlite` via `sqlite3 .backup`, runs `PRAGMA integrity_check;`, gzips snapshots, syncs `assets/`, prunes old local snapshots, and syncs to `RCLONE_REMOTE` if set.

---

## 10. Adding a New Sync Service Adapter

To add a new backend (e.g., `bookmarks`):

1. Create `src/services/bookmarks/adapter.ts` implementing `ServiceAdapter` from `src/core/types.ts`:
   ```ts
   export class BookmarksAdapter implements ServiceAdapter {
     readonly name = "bookmarks";
     async init() {}
     async handleHttp(req, res) {
       /* use req.syncContext.subPath */
     }
     async handleUpgrade(req, socket, head) {
       socket.destroy();
     }
     healthCheck() {
       return {
         service: this.name,
         status: "ok",
         timestamp: new Date().toISOString(),
       };
     }
     async backup(targetDir?: string) {
       return { service: this.name, ok: true, durationMs: 0 };
     }
   }
   ```
2. Register it in [src/services.config.ts](src/services.config.ts):
   ```ts
   bookmarks: (config, logger) => new BookmarksAdapter(config, logger.child("bookmarks")),
   ```
3. Enable it in `.env`:
   ```env
   ENABLED_SERVICES=logseq,notes,bookmarks
   ```
4. Rebuild and restart:
   ```bash
   npm run build && sudo systemctl restart sync-gateway
   ```
   It is immediately reachable at `https://mywebaddress.com/type?service=bookmarks`.

---

## 11. Troubleshooting

- **`401 Unauthorized`**: Check that `Authorization: Bearer <token>` matches `LOGSEQ_API_TOKEN`, `NOTES_API_TOKEN`, or `ADMIN_TOKEN` in `.env` (or verify `LOGSEQ_AUTH_MODE` / Cognito settings).
- **`400 Missing 'service' parameter`**: Ensure your client hits `/type?service=<name>`, passes `X-Service-Name: <name>`, or sends the `sync_service` cookie.
- **WebSocket connection closes immediately**: Confirm your reverse proxy passes `Upgrade` and `Connection: upgrade` headers (`proxy_http_version 1.1` in Nginx) and that `?token=` or `Authorization` is supplied on the handshake.
- **`systemd` permission errors writing SQLite**: Ensure `/opt/sync-gateway/data` is owned by `syncgateway:syncgateway` and matches `ReadWritePaths` in [deploy/sync-gateway.service](deploy/sync-gateway.service).
- **View live logs**:
  ```bash
  sudo journalctl -u sync-gateway -n 100 --no-pager
  ```
