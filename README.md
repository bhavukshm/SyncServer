# Sync Gateway — Bare-Metal Multi-Service Sync Server

A lightweight, plugin-based Node.js (TypeScript) sync gateway built to run natively via `systemd` on Ubuntu (no Docker required). A single server process routes HTTP and WebSocket traffic dynamically to independent SQLite-backed sync adapters via query parameters, headers, fallback cookies, or path prefixes.

## Architecture

- **Dynamic Router & Edge-Case Normalizer** ([`src/core/normalizer.ts`](src/core/normalizer.ts))
  - Primary routing: `GET/POST/PUT/DELETE/WS /type?service=<service_name>`
  - Handles malformed client appends like `/type?service=logseq/graphs/my-graph` or `/type?service=logseq/graphs?since=0`
  - Preserves subpaths (`/type/api/graphs?service=logseq`), reads `X-Service-Name` headers, and optionally sets/reads an `HttpOnly` fallback cookie (`sync_service`) so sub-requests that drop query params keep their service context
- **Plugin Registry** ([`src/services.config.ts`](src/services.config.ts))
  - Register new `ServiceAdapter` implementations (`init()`, `handleHttp()`, `handleUpgrade()`, `healthCheck()`, `backup()`) without modifying the core server
- **Included Service Modules**
  - `service=logseq` ([`src/services/logseq/`](src/services/logseq/adapter.ts)): Logseq DB sync compatible backend with SQLite journal (`db.sqlite`), binary asset `prepare`/`PUT`/`complete`/`GET` storage (`assets/`), real-time WebSocket `pull` / `tx/batch` sync, and `bypass` / `jwt` / `cognito` auth modes.
  - `service=notes` ([`src/services/notes/`](src/services/notes/adapter.ts)): Generic JSON/Markdown document & KV sync reference adapter with Bearer auth, revision/timestamp optimistic concurrency (`409 Conflict`), soft-delete tombstones, and batch delta `/notes/sync`.

## Quick Start (Local Development)

```bash
cp .env.example .env
npm install
npm run build
npm test
npm start
```

## Bare-Metal Ubuntu Deployment (`systemd`)

1. **Install Node.js 22 LTS & SQLite CLI:**
   ```bash
   sudo apt-get update && sudo apt-get install -y sqlite3 rsync rclone build-essential
   # Install Node.js 22 LTS (e.g. via NodeSource or nvm/tarball)
   ```

2. **Create system user and directories:**
   ```bash
   sudo useradd --system --home /opt/sync-gateway --shell /usr/sbin/nologin syncgateway
   sudo mkdir -p /opt/sync-gateway/data/logseq/assets /opt/sync-gateway/data/notes
   sudo cp -r . /opt/sync-gateway/
   cd /opt/sync-gateway
   sudo npm ci --omit=dev || sudo npm install
   sudo npm run build
   sudo cp .env.example .env
   # Edit /opt/sync-gateway/.env with your tokens, domain, and auth settings
   sudo chown -R syncgateway:syncgateway /opt/sync-gateway
   ```

3. **Enable and start `systemd` service:**
   ```bash
   sudo cp /opt/sync-gateway/deploy/sync-gateway.service /etc/systemd/system/sync-gateway.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now sync-gateway
   sudo journalctl -u sync-gateway -f
   ```

4. **Configure Reverse Proxy:**
   - **Caddy:** Use [`deploy/Caddyfile`](deploy/Caddyfile)
   - **Nginx:** Use [`deploy/nginx.conf`](deploy/nginx.conf)

5. **Schedule SQLite Hot Backups (`cron`):**
   ```bash
   # Hourly SQLite .backup + optional rclone off-site sync
   0 * * * * RCLONE_REMOTE="b2:my-backups/sync-gateway" /opt/sync-gateway/deploy/backup.sh >> /var/log/sync-gateway-backup.log 2>&1
   ```
