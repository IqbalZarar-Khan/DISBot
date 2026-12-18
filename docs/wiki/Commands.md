# Commands

All admin commands (`/admin`, `/token`, `/trustedip`) are gated by `checkAdminPermission`
(`ROOT_ADMIN_ID` only, `setDefaultMemberPermissions(0)`, `setDMPermission(false)`) and default
to ephemeral replies. Definitions live in `src/commands/commandData.ts` (and `src/commands/token.ts`);
routing lives in `src/commands/admin/handler.ts` and `src/index.ts`. Commands auto-sync on
`ClientReady` (MD5-fingerprinted to skip redundant Discord API calls), or manually via
`npm run deploy-commands`.

## `/admin` subcommands

### Setup & mapping

| Command | Purpose |
|---|---|
| `/admin setup` | Interactive tier→channel mapping wizard with dropdowns |
| `/admin set-channel <tier_name> <channel>` | Map one tier to a channel |
| `/admin bulk-map` | Guided wizard to map all unmapped tiers |
| `/admin set-event-channel <event> <channel>` | Route member events: join, leave, upgrade, downgrade, pledge create/delete |
| `/admin set-message <type> <content>` | Edit templates: `post_new`, `post_waterfall`, `welcome`, `win_back`, `anniversary`. Placeholders: `{tier} {title} {url} {user} {pledge_amount} {post_snippet} {patron_count}` |
| `/admin sync-tiers` | Fetch tiers from Patreon into the DB (no restart needed) |
| `/admin set-owner <user>` | Transfer bot control to a new root admin |

### Diagnostics & analytics

| Command | Purpose |
|---|---|
| `/admin status` | Patreon API health, DB health, uptime, webhook + tier-detection stats (DB-backed counters that survive restarts) |
| `/admin stats` | Patron analytics: growth, tier distribution, activity |
| `/admin digest [days] [dm_admin]` | Generate and preview the patron community digest on-demand (custom lookback days & DM forward) |
| `/admin server-stats` | Live server CPU/memory/uptime (+PM2 where applicable) |
| `/admin debug-logs` | Last 50 X-Ray debug log entries |
| `/admin error-log [action] [severity] [count]` | Buffered errors with cause/fix explanations from the `explainError()` engine; `action: clear` resets |
| `/admin dashboard` | Generate a secure JWT link to the web analytics dashboard (`/dashboard`) |
| `/admin health` | Generate a secure 1-hour JWT link to the detailed health diagnostics UI (`/health/details`) |
| `/admin export-data` | CSV export of patron data to DMs (root admin) |

### Webhook audit & replay

| Command | Purpose |
|---|---|
| `/admin replay-webhook [action] [log_id] [hours] [limit]` | Audit + replay the `webhook_log` table — see [Webhook Pipeline](Webhook-Pipeline.md#replay-admin-replay-webhook) |

Actions: `view` (last 25 rows), `replay` (one row by `log_id`),
`replay-missed` (all unannounced rows in `hours`, configurable `limit` 1–50 with 300ms rate-limit pacing, hydrating post URLs from `tracked_posts`).

### Operations

| Command | Purpose |
|---|---|
| `/admin test-alert <tier_name> [template_type]` | Send a test announcement to a tier channel |
| `/admin poller <start|stop|status>` | Control the optional Patreon post poller (catches silent tier changes) |
| `/admin role-map <action> [tier_name] [role]` | Manage role sync: enable/disable, status, map tier→role |

## `/token` (Root Admin Only)

Manage bot-generated Bearer API tokens (`src/commands/token.ts`, `src/auth/tokenManager.ts`).
Plaintext tokens are shown **once** in an ephemeral embed and persisted only as **SHA-256 hashes**
in `bot_config` (`disbot_api_tokens`) and Redis (`disbot:api_tokens:state`), never logged or stored in plaintext.

| Command | Purpose |
|---|---|
| `/token health` | Generate a scoped Bearer token (`disbot_ht_...`) for `/health/details` and `/health/data` (immediately invalidates any previous `health` token) |
| `/token metrics` | Generate a scoped Bearer token (`disbot_mt_...`) for `/metrics` (immediately invalidates any previous `metrics` token) |
| `/token revoke [scope]` | Immediately revoke active API token(s) across memory, Redis, and `bot_config` (`scope`: `all` [default], `health`, or `metrics`) |

## `/trustedip` (Root Admin Only)

Manage dynamic trusted IPv4, IPv6, and CIDR allowlists for `/health/details`, `/health/data`, and `/metrics`
without restarting (`src/commands/trustedip.ts`, `src/auth/trustedIps.ts`). Changes take effect
immediately and record an audit trail in `bot_config` (`disbot_trusted_ips_audit`, capped at 50 entries)
plus an optional `LOG_CHANNEL_ID` Discord embed.

| Command | Purpose |
|---|---|
| `/trustedip add <ip>` | Add an IPv4, IPv6, or CIDR range (e.g. `203.0.113.0/24`). Wildcard CIDRs (`0.0.0.0/0` and `::/0`) are rejected |
| `/trustedip remove <ip>` | Remove a dynamic trusted IP or CIDR entry (entries set in `METRICS_ALLOWED_IPS` require updating env vars) |
| `/trustedip list` | List dynamic entries, `METRICS_ALLOWED_IPS`, effective allowlist count, and active `TRUST_PROXY` / `CLOUDFLARE_PROXIED` mode |

## `/link`

Self-service command for patrons: link a Discord account to a Patreon membership using an
email, display name, or member id. Used by role sync to reconcile roles.

## Adding a New Command

1. Add the subcommand chain in `src/commands/commandData.ts`.
2. Create `src/commands/admin/<name>.ts` exporting
   `handle<Name>(interaction: ChatInputCommandInterface)` — start with
   `checkAdminPermission(interaction)` and `deferReply({ ephemeral: true })`.
3. Add the `case` in `src/commands/admin/handler.ts`.

Purely additive — see [Development](Development.md#extension-points).
