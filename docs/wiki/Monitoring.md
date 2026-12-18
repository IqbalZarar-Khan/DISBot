# Monitoring & Operations

Everything an operator needs to keep an eye on a running DISBot.

## HTTP Endpoints

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /` and `GET /health` | none | Minimal public liveness probe (`{"status":"ok"}` or `{"status":"degraded"}`) — used by Docker healthcheck, load balancers, and uptime monitors |
| `GET /health/details` | `HEALTH_TOKEN` / `METRICS_TOKEN` / JWT (`/admin health`) | Detailed Health UI (HTML) with dependency checks, latencies, memory, and probe history |
| `GET /health/data` | `HEALTH_TOKEN` / `METRICS_TOKEN` / JWT (`/admin health`) | Detailed health JSON (`{ payload, telemetry }`) backing `/health/details` |
| `GET /metrics` | Loopback by default; `METRICS_TOKEN` / `METRICS_BASIC_AUTH` / `METRICS_ALLOWED_IPS` | Prometheus text format |
| `GET /dashboard` | JWT (generated via `/admin dashboard`) | Chart.js analytics SPA |
| `GET /setup` | `SETUP_TOKEN` / `DISCORD_TOKEN` | Cloud setup wizard (locked once completed) |
| `GET /oauth/start` → `/oauth/redirect` | none | Patreon OAuth flow; saves tokens to DB |

## Health Endpoints

Health reporting is split between minimal public liveness probes and authenticated detailed telemetry so internal infrastructure metadata is never exposed to unauthenticated visitors.

### Public Liveness Probes (`GET /` and `GET /health`)

- **Auth:** None (public).
- **Response:** HTTP `200` with `{"status":"ok"}` when healthy, or `{"status":"degraded"}` when the core database is degraded.
- **No internal details:** Public responses omit dependency latencies, memory footprint, app version, individual check details, region, uptime, and HTML UI. Safe for Docker `HEALTHCHECK`, reverse proxies, and external monitors such as BetterStack.

```bash
curl https://your-host/health
# {"status":"ok"}
```

### Detailed Health Telemetry (`GET /health/details` and `GET /health/data`)

- **`GET /health/details`** serves the interactive Health HTML UI (which fetches live telemetry from `/health/data`).
- **`GET /health/data`** returns `{ payload, telemetry }` JSON including dependency checks (`discord_gateway`, `patreon_api`, `postgres`, `redis_cache`), latencies, memory usage, app version, uptime, deployment `region`, latency percentiles (`1h` / `6h` / `24h`), and recent probe history.
- **Auth (fail-closed):** Pass a token via `Authorization: Bearer <token>` or `?token=<token>`. Tokens are validated against `HEALTH_TOKEN` (if set; falls back to `METRICS_TOKEN` if `HEALTH_TOKEN` is unset) or a JWT signed with `WEBHOOK_SECRET` (`type: 'dashboard'` or `'health'`). Requests return `401` if unauthenticated or if none of these secrets are configured.
- **In-Discord Link Generation (`/admin health`):** Root admins can run `/admin health` in Discord to generate an ephemeral, 1-hour JWT link (`type: 'health'`, signed with `WEBHOOK_SECRET`) to `${PUBLIC_URL}/health/details?token=<jwt>` (falls back to `http://localhost:<WEBHOOK_PORT>` when `PUBLIC_URL` is unset).
- **Region:** Reads `DEPLOY_REGION` → `REGION` → `AWS_REGION` → `AWS_DEFAULT_REGION` → `RAILWAY_REGION` → `RENDER_REGION` → `FLY_REGION`, falling back to `unconfigured` when unset.

```bash
# Detailed JSON telemetry
curl -H "Authorization: Bearer $HEALTH_TOKEN" https://your-host/health/data

# Open the Health HTML UI in a browser (or generate a 1h JWT link via /admin health)
https://your-host/health/details?token=$HEALTH_TOKEN
```

## `/metrics`

Prometheus exposition format, no extra dependencies. Exposes:

| Metric | Type | Scope | Meaning |
|---|---|---|---|
| `process_start_time_seconds` | gauge | Process | Unix timestamp in seconds when the process started |
| `disbot_uptime_seconds` | gauge | Process | Process uptime in seconds |
| `disbot_process_resident_memory_bytes` / `disbot_process_heap_used_bytes` | gauge | Process | Resident and heap memory usage in bytes |
| `disbot_webhooks_success_total` / `disbot_webhooks_failed_total` | counter | Lifetime (DB) | Lifetime webhooks processed successfully / failed, persisted in `webhook_log` across restarts |
| `disbot_tier_detection_success_total` / `disbot_tier_detection_failed_total` | counter | Lifetime (DB) | Lifetime post tier detection outcomes, persisted in `bot_config` across restarts |
| `disbot_last_webhook_timestamp_seconds` | gauge | Lifetime (DB) | Unix timestamp in seconds of the last received webhook, persisted across restarts (`0` = never) |
| `disbot_webhook_processing_duration_seconds` | histogram | Process | Webhook execution latency (`_bucket{le="..."}` with bounds `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, +Inf`, `_sum`, `_count`) around `routeWebhookEvent` for both direct and BullMQ-queued processing |
| `disbot_discord_api_errors_total` | counter | Process | Total Discord API errors encountered since process start |
| `disbot_discord_rate_limits_total` | counter | Process | Total Discord API rate limits (HTTP 429) encountered since process start |
| `disbot_redis_connected` | gauge | Live | Redis connection state (`1` = connected, `0` = disconnected) |
| `disbot_queue_jobs{state=…}` | gauge | Live | BullMQ webhook queue depth by state (`waiting`, `active`, `delayed`, `failed`) — present only when Redis is up |

> **Lifetime vs. process-scoped counters:** `disbot_webhooks_*`, `disbot_tier_detection_*`, and `disbot_last_webhook_timestamp_seconds` reflect **lifetime persisted totals** loaded from the database on startup (see [Database](Database.md#persistence-of-counters)), so they do **not** reset to `0` on process restart. `disbot_webhook_processing_duration_seconds`, `disbot_discord_api_errors_total`, and `disbot_discord_rate_limits_total` are in-memory and reset when the process restarts (`process_start_time_seconds`).

### Access Control & Auth

`/metrics` is restricted by default so internal telemetry is not openly exposed on public hosts:

- **Default loopback-only mode:** When neither `METRICS_TOKEN` nor `METRICS_BASIC_AUTH` is set (and `METRICS_ALLOW_PUBLIC` is not `true`), `/metrics` only accepts requests from `METRICS_ALLOWED_IPS`, which defaults to loopback addresses (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`). Requests from any other IP receive HTTP `403`.
- **IP allowlist (`METRICS_ALLOWED_IPS`):** Comma-separated list of permitted client IPs (IPv4-mapped IPv6 `::ffff:` prefixes are normalized). When configured, requests from unlisted IPs receive `403`.
- **Bearer / Query Token (`METRICS_TOKEN`):** Timing-safe check accepting `Authorization: Bearer <token>` or `?token=<token>`. Unauthenticated requests receive HTTP `401`.
- **HTTP Basic Auth (`METRICS_BASIC_AUTH`):** Set to `username:password` for timing-safe HTTP Basic Auth. Unauthenticated requests receive HTTP `401` with `WWW-Authenticate: Basic`.
- **Public override (`METRICS_ALLOW_PUBLIC=true`):** Allows unauthenticated public access when neither `METRICS_TOKEN`, `METRICS_BASIC_AUTH`, nor `METRICS_ALLOWED_IPS` is set (intended only for trusted private networks).

```bash
# Scrape with Bearer token
curl -H "Authorization: Bearer $METRICS_TOKEN" https://your-host/metrics

# Scrape with HTTP Basic Auth
curl -u "$METRICS_BASIC_AUTH" https://your-host/metrics
```

```yaml
# Example Prometheus scrape_config (Bearer token)
scrape_configs:
  - job_name: disbot
    scrape_interval: 30s
    authorization:
      type: Bearer
      credentials: "<METRICS_TOKEN>"
    static_configs:
      - targets: ["your-host"]
```

## Alerting (Prometheus & Grafana)

Recommended alert rules to catch queue stalls, Redis outages, and silent webhook pipelines early:

| Condition | PromQL Expression | Why it matters |
|---|---|---|
| Redis disconnected | `disbot_redis_connected == 0` | BullMQ queueing and Redis cross-instance dedup have degraded to direct processing / DB dedup; `disbot_queue_jobs` is unavailable |
| Failed webhook jobs | `disbot_queue_jobs{state="failed"} > 0` | One or more queued webhooks failed after BullMQ retries — audit via `/admin replay-webhook` and `/admin error-log` |
| No webhook in `N` hours | `disbot_last_webhook_timestamp_seconds > 0 and (time() - disbot_last_webhook_timestamp_seconds) > 21600` | No Patreon webhook has arrived in the last 6 hours (`21600s`; tune `N * 3600` to your campaign volume). Drop the `> 0` guard if you also want to alert before the first-ever webhook arrives |

```yaml
# Example Prometheus alerting rules (rules.yml)
groups:
  - name: disbot
    rules:
      - alert: DisbotRedisDisconnected
        expr: disbot_redis_connected == 0
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "DISBot Redis connection is down"
          description: "disbot_redis_connected has been 0 for 5m; webhook queueing is degraded to direct processing."

      - alert: DisbotQueueFailedJobs
        expr: disbot_queue_jobs{state="failed"} > 0
        for: 1m
        labels:
          severity: critical
        annotations:
          summary: "DISBot has failed BullMQ webhook jobs"
          description: "{{ $value }} job(s) in failed state. Check /admin error-log and /admin replay-webhook."

      - alert: DisbotNoRecentWebhooks
        # Replace 21600 (6h) with N * 3600 for your expected webhook cadence
        expr: disbot_last_webhook_timestamp_seconds > 0 and (time() - disbot_last_webhook_timestamp_seconds) > 21600
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "DISBot has not received a webhook in over 6 hours"
          description: "Check Patreon webhook delivery logs and /health/details."
```

> **Grafana tip:** In Grafana Alerting, paste the same PromQL expressions into a **Prometheus** data source query (`Instant` type) with a `Reduce` (`Last`) + `Threshold` expression (`Is above 0` / `Equal 0`), or compute hours since last webhook via `(time() - disbot_last_webhook_timestamp_seconds) / 3600`.

## In-Discord Tooling

- **`/admin health`** — generates an ephemeral, 1-hour JWT link (`type: 'health'`, signed with `WEBHOOK_SECRET`) to `/health/details?token=...` for viewing live health telemetry without sharing static tokens.
- **`/admin status`** — Patreon API health (cached 60s), DB health, uptime, webhook + tier
  detection rates, recent errors, tier mappings.
- **`/admin error-log`** — ring buffer of the last 100 errors with severity badges and
  `explainError()` cause/fix explanations (20+ recognized patterns; add new patterns as `if`
  blocks before the fallback in `src/utils/logger.ts`). Persisted to `bot_config` to survive restarts.
- **`/admin replay-webhook`** — audit `webhook_log` and re-dispatch missed announcements;
  see [Webhook Pipeline](Webhook-Pipeline.md#replay-admin-replay-webhook).
- **`/admin debug-logs`** / **`/admin server-stats`** — raw debug trail and host vitals.

## Scheduled Reports

- **Weekly digest** (`src/utils/weeklyDigest.ts`) — hourly check, fires once on Sundays (persisted to DB to catch up if restarted):
  four embeds to the root admin with totals/new/changes from `tracked_members`, plus
  **paid joined members**, cancellations, and tier changes derived from `webhook_log`.
- **Anniversary checker** — daily 1yr/2yr pledge celebrations (persists execution date to DB).
- **Proactive Token Refresh** — runs every 25 days and on boot to keep Patreon OAuth tokens refreshed.
- **Keyword detector** — configurable keyword alerts on post content.
- **Health checks** — periodic self-tests logged to the admin log channel.

## Failure Modes & Recovery

| Symptom | Where to look | Fix |
|---|---|---|
| Post announced to wrong/no tier | `/admin error-log`, tier-detection DMs | Fix `TIER_CONFIG` / mappings; `/admin replay-webhook action:replay log_id:<id>` |
| Webhook verified but no announcement | `webhook_log` row: `processed=true, announced=false` | Replay it; check tier mappings exist |
| Handler threw | notes: `Handler threw: …` | Check `/admin error-log` explanation; replay after fixing |
| Phantom 401s from Patreon API | `/admin status` Patreon field | Proactive refresh runs every 25d; re-run `/oauth/start` if refresh token was revoked |
| Queue backlog | `disbot_queue_jobs{state="waiting"}` | Check Redis health / worker logs |
| Duplicate announcements | dedup guard covers Redis SETNX 60s | Check for multiple distinct deployments without Redis connectivity |

## Logs

Runtime logs go to stdout (`logger.ts`). The error ring buffer (100 entries) powers
`/admin error-log`; `webhook_log` is the persistent audit trail. On hosts like Railway,
`logs.<ts>.json` snapshots can be exported from the platform console — keep them out of the
repo (they're gitignore candidates, not commits).
