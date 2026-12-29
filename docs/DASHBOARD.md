# Dashboard (self-hosted & public demo)

> The dashboard (history, flaky detection, coverage map, Slack digests, repo scans) is a self-hosted Node + Postgres app
> that serves both the API and the built frontend on the same origin.

### Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `DATABASE_URL` | ✓ | Postgres connection string |
| `ADMIN_PASSWORD` | ✓ (unless demo) | Admin password. The API refuses **every** `/api` request until it is set (unless `DEMO_READ_ONLY=true`) |
| `PORT` | | HTTP port (default `3001`) |
| `HOST` | | Bind address (default `0.0.0.0`) |
| `STATIC_DIR` | | Path to built dashboard assets (`apps/web/dist`). Auto-detected when `apps/web/dist/index.html` exists; set `false` to disable |
| `CORS_ORIGIN` | | Dashboard origin(s) when served from a different origin than the API (default: same-origin only) |
| `TRUST_PROXY` | | `true` (one proxy) or the number of reverse proxies, so rate limits and login lockouts use the real client IP |
| `GAP_ANALYZE_MAX_ENDPOINTS` | | Most endpoints one gap-analysis request sends to the model (default `100`) |
| `COVERAGE_BASE_PATHS` | | Base paths your tests put in front of spec paths, comma separated; `/api`, `/rest` and `/vN` are built in |
| `HISTORY_RUN_LIMIT` | | Latest runs that flaky, slowest, health and coverage history are computed from (default `200`) |
| `WEBHOOK_ALLOWED_HOSTS` | | Extra hosts allowed for outbound webhooks (`hooks.slack.com` always allowed) |
| `ANTHROPIC_API_KEY` | | Required for LLM gap analysis |
| `ENCRYPTION_KEY` | ✓ (prod / auth) | 64 hex chars for AES-256-GCM column encryption. Generate: `openssl rand -hex 32`. Required in production and in any non-test deployment where `ADMIN_PASSWORD` is set (unless `TESTPULSE_ALLOW_PLAINTEXT_SECRETS=true`) |
| `ENCRYPTION_KEY_PREVIOUS` | | Optional decrypt-only 64-hex rotation key tried when decrypting existing secrets encrypted under an older `ENCRYPTION_KEY` |
| `DB_POOL_MAX` | | Postgres connection pool cap (default `20`, clamped to `1–200`) |
| `AUTO_SEED` | | Set `true` to auto-seed `demo-acme-bank` demo project on first start |
| `DEMO_READ_ONLY` | | Set `true` to enable public read-only demo mode (disabled by default) |
| `DEMO_PROJECT_SLUG` | | Project slug to scope demo reads to (fail-closed default: `demo-acme-bank` unless `DEMO_ALLOW_ALL_PROJECTS=true`) |
| `DEMO_ALLOW_ALL_PROJECTS` | | Set `true` to allow `DEMO_READ_ONLY=true` to expose all projects when `DEMO_PROJECT_SLUG` is unset or blank |

### Local setup (three terminals)

```bash
# 1. Postgres
docker compose up -d postgres

# 2. Install workspace deps and build the CLI engine (imported by @testpulse/api)
pnpm install --frozen-lockfile
pnpm --filter testpulse run build

# 3. API (port 3001) — migrations run automatically on startup
cd apps/api
cp .env.example .env   # then fill in ADMIN_PASSWORD and ENCRYPTION_KEY
set -a && . ./.env && set +a   # the API reads real environment variables, not .env files
pnpm dev

# 4. Dashboard (port 5173, proxies /api → :3001)
cd apps/web
pnpm dev
```

Migrations run automatically on every startup via `drizzle-orm/node-postgres/migrator` — no manual `drizzle-kit migrate` needed. To re-seed the demo project manually: `pnpm --filter @testpulse/api db:seed`.

### Hosting

The root [`Dockerfile`](../Dockerfile) builds the CLI workspace dependency, `@testpulse/api`, and `@testpulse/web` into a single non-root container (`node:20-alpine`). `@testpulse/api` serves the built dashboard (`apps/web/dist`) on the same origin as `/api/*` (via `STATIC_DIR=/app/apps/web/dist`, or automatically when `apps/web/dist/index.html` exists):

- All `/api/*` routes still match first and pass through `apps/api/src/gate.ts`, keeping Helmet's strict `default-src 'none'` CSP.
- Static dashboard assets and clean SPA routes serve with a same-origin browser CSP (`script-src 'self'`, `connect-src 'self'`, `frame-ancestors 'none'`) and never fall back to `index.html` for `/api/*` or missing asset files.
- Always set `TRUST_PROXY=true` (or the hop count) when running behind a reverse proxy (Render, Fly.io, nginx, Caddy, Cloudflare).

### Admin setup

All `/api` routes require authentication: an admin session (password login, plus TOTP code once MFA is on) or a project token
scoped to its own project. Project tokens can push runs and read their own project's data; they cannot reach admin endpoints,
the project list, Slack/repo settings or server-side scans. See `docs/SECURITY.md`.

1. Open `https://your-dashboard/` → sign in with `ADMIN_PASSWORD`.
2. Enable MFA: **Admin → Multi-factor authentication → Set up MFA**.
3. Create a project: **Admin → Create project** — a bearer token is shown once.
4. Store the token as a secret in your CI.

### Public read-only demo mode

To host a public, unauthenticated read-only showcase (for example at `https://demo.testpulse.app`), enable `DEMO_READ_ONLY=true` alongside `AUTO_SEED=true` and `DEMO_PROJECT_SLUG=demo-acme-bank`:

```bash
export DATABASE_URL="postgres://user:pass@host:5432/testpulse"
export ENCRYPTION_KEY="$(openssl rand -hex 32)"
export AUTO_SEED=true
export DEMO_READ_ONLY=true
export DEMO_PROJECT_SLUG=demo-acme-bank
```

When `DEMO_READ_ONLY=true`:

- **Fail-closed API gate**: Anonymous visitors are permitted **only** on an explicit allowlist of safe dashboard `GET`/`HEAD` endpoints (`/api/admin/session`, `/api/projects`, `/api/runs`, `/api/runs/:id*`, and project read views such as `health`, `health-trend`, `flaky`, `slowest`, `coverage`, `coverage-history`, `coverage-trend`, `branches`, `branch-comparison`, `digest`, `ignores`, `docs`, and `gap-suggestions`).
- **Hard-blocked writes & admin routes**: All `POST`, `PUT`, `PATCH`, and `DELETE` requests, all `/api/admin/*` endpoints (except `/api/admin/session`), `/api/projects/:slug/repo`, `/api/projects/:slug/scan`, `/api/projects/:slug/codebase-scan`, `/api/projects/:slug/digest/send`, and any non-allowlisted `GET` route return `403 Forbidden`. Setting `TESTPULSE_INSECURE_NO_AUTH=true` cannot bypass `DEMO_READ_ONLY=true`.
- **Single-project scoping**: Demo reads default fail-closed to `DEMO_PROJECT_SLUG=demo-acme-bank` when `DEMO_PROJECT_SLUG` is unset or blank (only `DEMO_ALLOW_ALL_PROJECTS=true` exposes all projects). `/api/projects` returns only the scoped project and project/run-scoped routes reject any other slug with `403 Forbidden`.
- **Dashboard UI**: `GET /api/admin/session` returns `demoReadOnly: true` and `demoProjectSlug`, prompting the frontend to bypass the login screen, open the demo project immediately with a top read-only banner, and hide the Admin tab, Log out button, and all mutating actions.

### Deploying `demo.testpulse.app`

All manifests below preconfigure `DEMO_READ_ONLY=true`, `DEMO_PROJECT_SLUG=demo-acme-bank`, `AUTO_SEED=true`, `TRUST_PROXY=true`, and single-origin static dashboard serving with **no secrets committed**.

#### Option 1: Docker Compose (VPS or local verification)

Uses [`docker-compose.demo.yml`](../docker-compose.demo.yml) (Postgres 16 + hardened read-only app container bound to `127.0.0.1:3001` by default for a reverse proxy like Caddy or nginx):

```bash
ENCRYPTION_KEY=$(openssl rand -hex 32) \
POSTGRES_PASSWORD=$(openssl rand -hex 16) \
docker compose -f docker-compose.demo.yml up --build -d
```

Verify the live demo container:

```bash
curl -sSf http://127.0.0.1:3001/health
curl -sSf http://127.0.0.1:3001/ | grep -q '<div id="root"></div>' && echo "Dashboard HTML OK"
curl -sSf http://127.0.0.1:3001/api/admin/session
curl -sSf http://127.0.0.1:3001/api/projects
# All of these must return 403 Forbidden:
curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:3001/api/runs
curl -s -o /dev/null -w "%{http_code}\n" -X DELETE http://127.0.0.1:3001/api/projects/demo-acme-bank
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3001/api/admin/projects
```

Tear down cleanly:

```bash
docker compose -f docker-compose.demo.yml down -v
```

#### Option 2: Render (Blueprint)

Uses [`render.yaml`](../render.yaml) to provision Postgres (`testpulse-demo-db`) and the Docker web service (`testpulse-demo`):

1. In the Render Dashboard, click **New → Blueprint** and connect `testpulse-dev/testpulse`.
2. When prompted for `ENCRYPTION_KEY`, paste the output of:
   ```bash
   openssl rand -hex 32
   ```
3. Click **Apply**. Render builds `Dockerfile`, runs migrations, auto-seeds `demo-acme-bank`, and verifies `/health`.
4. Add the DNS record below to point `demo.testpulse.app` at Render.

#### Option 3: Fly.io

Uses [`fly.toml`](../fly.toml) and the root [`Dockerfile`](../Dockerfile):

```bash
# 1. Authenticate (first time)
fly auth login

# 2. Provision app, Postgres, and ENCRYPTION_KEY secret
fly launch --no-deploy --copy-config --name testpulse-demo
fly postgres create --name testpulse-demo-db --region ams
fly postgres attach testpulse-demo-db --app testpulse-demo
fly secrets set ENCRYPTION_KEY="$(openssl rand -hex 32)" --app testpulse-demo

# 3. Build and deploy
fly deploy --app testpulse-demo

# 4. Provision TLS certificate for custom domain
fly certs add demo.testpulse.app --app testpulse-demo
```

#### DNS CNAME setup for `demo.testpulse.app`

At your DNS provider (e.g. Cloudflare for `testpulse.app`), create a `CNAME` record for `demo`:

- **Render**:
  - Type: `CNAME`
  - Name: `demo`
  - Target: `<your-service>.onrender.com` (shown under **Settings → Custom Domains** in Render)
  - Proxy status: **DNS only** while Render issues the TLS certificate (or **Proxied** after cert issuance; if proxied through Cloudflare + Render, set `TRUST_PROXY=2`).
- **Fly.io**:
  - Type: `CNAME`
  - Name: `demo`
  - Target: `testpulse-demo.fly.dev` (or the `A`/`AAAA` values printed by `fly certs show demo.testpulse.app`)
  - Proxy status: **DNS only** during Let's Encrypt verification (if later proxied through Cloudflare, set `TRUST_PROXY=2`).
