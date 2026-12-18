# Configuration

All configuration is environment-based (`.env` locally; platform env vars in the cloud).
`src/config.ts` loads and validates everything at boot. Template: [`.env.example`](../../.env.example).

## Environment Variables

### Discord

| Variable | Required | Purpose |
|---|---|---|
| `DISCORD_TOKEN` | ✅ | Bot token from the Discord Developer Portal |
| `GUILD_ID` | ✅ | Server the bot operates in |
| `ROOT_ADMIN_ID` | ✅ | Discord user id that passes `checkAdminPermission` for `/admin *` |
| `LOG_CHANNEL_ID` | — | Admin log channel for warnings (e.g., tier-detection fallbacks) |

### Patreon

| Variable | Required | Purpose |
|---|---|---|
| `PATREON_CLIENT_ID` / `PATREON_CLIENT_SECRET` | ✅ | OAuth app credentials |
| `PATREON_ACCESS_TOKEN` | ✅ | Creator API token (can be obtained via `/oauth/start` instead of Postman) |
| `PATREON_REFRESH_TOKEN` | — | Enables automatic token refresh (`src/utils/patreonClient.ts`) |
| `PATREON_CAMPAIGN_ID` | ✅ | Campaign to operate on |

### Webhooks & Web

| Variable | Required | Purpose |
|---|---|---|
| `WEBHOOK_SECRET` | ✅ | Patreon webhook signing secret (HMAC-MD5 verification) and JWT signing key for `/dashboard` & detailed health endpoints |
| `WEBHOOK_PORT` | — | HTTP port; overridden by platform `PORT`. Default 3000 |
| `PUBLIC_URL` | — | Public base URL for OAuth redirects, `/admin dashboard`, and `/admin health` links |
| `METRICS_TOKEN` | — | Static Bearer/`?token=` secret for `/metrics` (`401` on failure). Also used as fallback token for `/health/details` and `/health/data` when `HEALTH_TOKEN` is unset. For runtime-rotatable tokens without restarts, use `/token metrics` |
| `METRICS_BASIC_AUTH` | — | `username:password` for HTTP Basic Auth on `/metrics` (`401` with `WWW-Authenticate: Basic` on failure) |
| `METRICS_ALLOWED_IPS` | — | Comma-separated IP/CIDR allowlist for `/metrics` (normalizes `::ffff:` IPv4-mapped IPv6; `403` on mismatch). Defaults to loopback (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`) when no token/basic auth is active. Runtime entries can also be managed via `/trustedip` |
| `METRICS_ALLOW_PUBLIC` | — | Set to `true` to allow unauthenticated public access to `/metrics` when neither `METRICS_TOKEN`, `METRICS_BASIC_AUTH`, `/token metrics`, nor `METRICS_ALLOWED_IPS` is configured |
| `HEALTH_TOKEN` | — | Static token for authenticated health endpoints (`/health/details` and `/health/data`) via `Authorization: Bearer <token>` or `?token=<token>`. Also accepts `/token health` tokens, `METRICS_TOKEN` fallback, `/trustedip` allowlisted IPs, or a `WEBHOOK_SECRET`-signed JWT (`type: 'dashboard'` or `'health'`); fails closed (`401`) otherwise |

### Reverse Proxy & Auth Rate Limiting

| Variable | Required | Purpose |
|---|---|---|
| `TRUST_PROXY` | — | Fastify `trustProxy` setting for `X-Forwarded-For` resolution. Defaults to `loopback` (safe for nginx/Caddy on localhost; prevents external `X-Forwarded-For` spoofing). Use hop count (e.g. `1` for Railway/Render), comma-separated proxy IPs/CIDRs, `linklocal`, `uniquelocal`, `false`, or `true` |
| `CLOUDFLARE_PROXIED` | — | Set to `true` **only** when traffic is routed exclusively through Cloudflare so `CF-Connecting-IP` is used for client IP resolution (`false` by default — header ignored) |
| `AUTH_RATE_LIMIT_MAX` | — | Failed auth attempts per client IP before temporary lockout across `/health/details`, `/health/data`, `/metrics`, `/dashboard*`, and `/api/dashboard/overview` (default `10`) |
| `AUTH_RATE_LIMIT_WINDOW_SEC` | — | Sliding failure count window in seconds (default `300`) |
| `AUTH_LOCKOUT_SEC` | — | Lockout duration in seconds returning HTTP `429 Too Many Requests` + `Retry-After` (default `900`; Redis-backed with bounded in-memory fallback) |

> **Runtime Token & Trusted IP Management:** In addition to static env vars, Root Admins can manage scoped Bearer tokens via `/token <health|metrics|revoke>` (persisted as SHA-256 hashes in `bot_config` + Redis) and IPv4/IPv6/CIDR allowlists via `/trustedip <add|remove|list>` (rejects `0.0.0.0/0` & `::/0`; audit-logged in `bot_config`). See [Commands](Commands.md) and [Monitoring](Monitoring.md).

### Observability & Tunnels

| Variable | Required | Purpose |
|---|---|---|
| `DEPLOY_REGION` | — | Deployment region label reported by `/health/details` and `/health/data` (e.g., `us-east-1` on AWS EC2). See [Deployment Region](#deployment-region) below |
| `SENTRY_DSN` | — | Sentry error tracking & breadcrumbs (no-op if unset) |
| `TUNNEL_TOKEN` | — | Cloudflare named tunnel token for portable ingress |
| `CLOUDFLARE_TUNNEL_URL` | — | Custom Cloudflare Tunnel URL override |

### Storage

| Variable | Required | Purpose |
|---|---|---|
| `SUPABASE_URL` / `SUPABASE_KEY` | ✅ | Supabase project (Postgres via REST). For docker-compose self-hosting use the PostgREST URL/JWT |
| `REDIS_URL` | — | Enables BullMQ queue + distributed cache. Default `redis://localhost:6379` |
| `DB_PASSWORD` | — | docker-compose Postgres password (compose fails fast if unset — no insecure default) |
| `POSTGREST_JWT_SECRET` | — | docker-compose PostgREST JWT signing secret |

### Behavior

| Variable | Required | Purpose |
|---|---|---|
| `TIER_CONFIG` | ✅ | JSON tier definitions — see below |
| `DISCORD_ROLE_SYNC_ENABLED` | — | `true` enables automatic role management + boot reconciliation |
| `BOT_LOCALE` | — | i18n locale. Shipped: `en`, `es`, `de`, `fr`, `ja`, `zh-CN`, `ru`, `id`. Missing locale/keys fall back to English |
| `DISABLE_SETUP_WIZARD` | — | `true` disables the `/setup` web route entirely |
| `ALLOW_WIZARD_RECONFIG` | — | `true` allows re-running `/setup` wizard after initial completion |
| `ALLOW_RANK_INVERSION` | — | `true` bypasses fatal boot exit on tier rank/cents inversion |

### Event Routing Overrides (Optional)

| Variable | Required | Purpose |
|---|---|---|
| `WELCOME_CHANNEL_ID` | — | Fallback welcome channel for member joins |
| `EVENT_CHANNEL_MEMBER_JOIN` | — | Channel ID for new member joins |
| `EVENT_CHANNEL_MEMBER_LEAVE` | — | Channel ID for member departure notices |
| `EVENT_CHANNEL_PLEDGE_CREATE` | — | Channel ID for new pledges |
| `EVENT_CHANNEL_PLEDGE_DELETE` | — | Channel ID for pledge cancellations |
| `EVENT_CHANNEL_PLEDGE_UPGRADE` | — | Channel ID for tier upgrades |
| `EVENT_CHANNEL_PLEDGE_DOWNGRADE` | — | Channel ID for tier downgrades |

Runtime-only: `RAILWAY_PUBLIC_DOMAIN` / `RAILWAY_STATIC_URL` are read by the setup wizard for
URL detection on Railway.

## Deployment Region

The detailed health endpoints (`/health/details` and `/health/data`) report a `region` label so
operators can identify which host/region is serving traffic. It resolves in this order:

1. `DEPLOY_REGION`
2. `REGION`
3. `AWS_REGION`
4. `AWS_DEFAULT_REGION`
5. `RAILWAY_REGION`
6. `RENDER_REGION`
7. `FLY_REGION`

If none of these environment variables is set, it falls back to `unconfigured`.

> **AWS EC2 / VPS note:** EC2 instances do not inject `AWS_REGION` automatically unless your
> runtime or unit file sets it. Add `DEPLOY_REGION=us-east-1` (or `REGION` / `AWS_REGION`) to
> `.env` so health telemetry displays your real deployment region instead of `unconfigured`.

## `TIER_CONFIG`

A JSON array describing your Patreon tiers. **`rank` drives everything** — higher number =
higher priority = narrower audience:

```json
[
  {"name": "Diamond", "id": "123456", "rank": 100, "cents": 1000},
  {"name": "Gold",    "id": "234567", "rank": 75,  "cents": 500},
  {"name": "Free",    "id": "345678", "rank": 0,   "cents": 0}
]
```

- `name` — display name; must match tier names used in `/admin set-channel` mappings.
- `id` — Patreon tier id (watch bot logs when creating posts, or use `/admin sync-tiers`).
- `rank` — priority. Waterfall unlocks go **from high rank to low rank** over time.
- `cents` — optional pledge amount in cents; powers the cents-based tier-detection fallback.

At boot, `src/utils/tierRanking.ts` builds three lookup maps from this: `tierIdMap`
(id → name), `tierRankings` (name → rank), and `centsMap` (cents → name).

Boot validation **aborts with a fatal error (`process.exit(1)`)** if a **cheaper tier outranks a more expensive one** — that inversion would break waterfall distribution and risk leaking premium content. Set `ALLOW_RANK_INVERSION=true` in environment variables if non-standard inverted tier rankings are intentionally required.

## Setup Mode

If any of `DISCORD_TOKEN`, `GUILD_ID`, `ROOT_ADMIN_ID`, Patreon credentials, or `WEBHOOK_SECRET`
are missing, `config._isSetupMode` is set: the bot starts **only** the web server and the
cloud Setup Wizard at `/setup`.

**Authentication in Setup Mode:**
- When `DISCORD_TOKEN` is configured, it acts as the unlock password.
- When `DISCORD_TOKEN` is missing (fresh cloud deployment), the bot generates a secure, one-time random `SETUP_TOKEN` printed to the server console upon boot. This token must be entered into `/setup` to unlock the wizard, preventing unauthorized hijacking of fresh deployments on public URLs.
- After configuring credentials in the wizard, the owner runs `!claim` in Discord to bind `ROOT_ADMIN_ID`.
