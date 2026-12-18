import * as crypto from 'crypto';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getDiagnosticCounters } from '../commands/admin/status';
import { isRedisConnected } from '../database/redis';
import { getWebhookQueue } from '../queue/webhookQueue';
import { getEnvTrustedIps, isIpTrusted, listTrustedIps, resolveClientIp } from '../auth/trustedIps';
import { extractBearerOrQueryToken, getTokenMetadata, verifyApiToken } from '../auth/tokenManager';
import { checkAuthRateLimit, clearAuthFailures, recordAuthFailure } from '../auth/rateLimiter';

export const DEFAULT_LOOPBACK_IPS = ['127.0.0.1', '::1', '::ffff:127.0.0.1'] as const;

export const WEBHOOK_DURATION_BUCKETS = [
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

// Captured once at module load so process_start_time_seconds stays constant across scrapes.
const PROCESS_START_TIME_SECONDS = Math.floor(Date.now() / 1000 - process.uptime());

let webhookDurationBuckets: number[] = WEBHOOK_DURATION_BUCKETS.map(() => 0);
let webhookDurationSum = 0;
let webhookDurationCount = 0;
let discordApiErrorsTotal = 0;
let discordRateLimitsTotal = 0;

export interface MetricsAuthResult {
    authorized: boolean;
    statusCode: 200 | 401 | 403 | 429;
    error?: string;
    challengeBasic?: boolean;
    retryAfterSec?: number;
}

export interface MetricsDependencies {
    getDiagnosticCounters?: typeof getDiagnosticCounters;
    isRedisConnected?: typeof isRedisConnected;
    getWebhookQueue?: typeof getWebhookQueue;
}

export interface MetricsSnapshot {
    processStartTimeSeconds: number;
    webhookDurationCount: number;
    webhookDurationSum: number;
    webhookDurationBuckets: number[];
    discordApiErrorsTotal: number;
    discordRateLimitsTotal: number;
}

function timingSafeEqualStr(a: string, b: string): boolean {
    const hashA = crypto.createHash('sha256').update(a).digest();
    const hashB = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Normalize an IP address string for comparison (trims whitespace, lowercases,
 * and strips the IPv4-mapped IPv6 prefix `::ffff:`).
 */
export function normalizeIp(ip: string): string {
    const trimmed = ip.trim().toLowerCase();
    if (trimmed.startsWith('::ffff:')) {
        return trimmed.slice('::ffff:'.length);
    }
    return trimmed;
}

/**
 * Parse a comma-separated IP allowlist string into trimmed entries.
 */
export function parseAllowedIps(raw: string | undefined): string[] {
    if (!raw) return [];
    return raw
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
}

function extractQueryToken(request: FastifyRequest): string {
    const query = (request.query || {}) as Record<string, unknown>;
    return typeof query.token === 'string' ? query.token : '';
}

function verifyBearerOrQueryToken(request: FastifyRequest, expectedToken: string): boolean {
    if (!expectedToken) return false;

    const authHeader = request.headers['authorization'];
    if (typeof authHeader === 'string') {
        const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
        if (bearerMatch && bearerMatch[1] && timingSafeEqualStr(bearerMatch[1].trim(), expectedToken)) {
            return true;
        }
    }

    const queryToken = extractQueryToken(request);
    if (queryToken && timingSafeEqualStr(queryToken, expectedToken)) {
        return true;
    }

    return false;
}

function verifyBasicAuthHeader(request: FastifyRequest, expectedCredentials: string): boolean {
    const expectedColon = expectedCredentials.indexOf(':');
    if (expectedColon <= 0) {
        return false;
    }

    const authHeader = request.headers['authorization'];
    if (typeof authHeader !== 'string') {
        return false;
    }

    const basicMatch = authHeader.match(/^Basic\s+(.+)$/i);
    if (!basicMatch || !basicMatch[1]) {
        return false;
    }

    let decoded: string;
    try {
        decoded = Buffer.from(basicMatch[1].trim(), 'base64').toString('utf8');
    } catch {
        return false;
    }

    const decodedColon = decoded.indexOf(':');
    if (decodedColon <= 0) {
        return false;
    }

    const expectedUser = expectedCredentials.slice(0, expectedColon);
    const expectedPass = expectedCredentials.slice(expectedColon + 1);
    const providedUser = decoded.slice(0, decodedColon);
    const providedPass = decoded.slice(decodedColon + 1);

    const userMatch = timingSafeEqualStr(providedUser, expectedUser);
    const passMatch = timingSafeEqualStr(providedPass, expectedPass);
    return userMatch && passMatch;
}

/**
 * Authorize a request to `/metrics` (synchronous env/CIDR-only check kept for compatibility).
 */
export function authorizeMetricsRequest(request: FastifyRequest): MetricsAuthResult {
    const metricsToken = (process.env.METRICS_TOKEN || '').trim();
    const metricsBasicAuth = (process.env.METRICS_BASIC_AUTH || '').trim();
    const rawAllowedIps = (process.env.METRICS_ALLOWED_IPS || '').trim();
    const allowPublic = (process.env.METRICS_ALLOW_PUBLIC || '').trim().toLowerCase() === 'true';

    const envTrustedIps = getEnvTrustedIps();
    const hasExplicitIpAllowlist = rawAllowedIps.length > 0;
    const clientIp = resolveClientIp({
        ip: request.ip || '',
        headers: (request.headers || {}) as Record<string, unknown>,
    });

    if (hasExplicitIpAllowlist && !isIpTrusted(clientIp, envTrustedIps)) {
        return {
            authorized: false,
            statusCode: 403,
            error: 'Forbidden',
        };
    }

    const hasTokenAuth = metricsToken.length > 0;
    const hasBasicAuth = metricsBasicAuth.length > 0;

    if (hasTokenAuth || hasBasicAuth) {
        const tokenValid = hasTokenAuth && verifyBearerOrQueryToken(request, metricsToken);
        const basicValid = hasBasicAuth && verifyBasicAuthHeader(request, metricsBasicAuth);
        if (tokenValid || basicValid) {
            return { authorized: true, statusCode: 200 };
        }
        return {
            authorized: false,
            statusCode: 401,
            error: 'Unauthorized',
            challengeBasic: hasBasicAuth,
        };
    }

    if (allowPublic || hasExplicitIpAllowlist) {
        return { authorized: true, statusCode: 200 };
    }

    if (isIpTrusted(clientIp, DEFAULT_LOOPBACK_IPS)) {
        return { authorized: true, statusCode: 200 };
    }

    return {
        authorized: false,
        statusCode: 403,
        error: 'Forbidden',
    };
}

/**
 * Authorize a request to `/metrics` with dynamic trusted IPs and bot-managed API tokens.
 *
 * Rules:
 * 1. If the resolved client IP matches a dynamic `/trustedip` entry, authorize immediately (200).
 * 2. If `METRICS_ALLOWED_IPS` is explicitly set, the client IP must match it via CIDR-aware check (403 otherwise).
 * 3. If `METRICS_TOKEN`, `METRICS_BASIC_AUTH`, or an active bot-generated `'metrics'` API token is configured,
 *    a valid Bearer/`?token=` or Basic credential is required (401 otherwise — including from loopback).
 * 4. When no token/basic auth is configured:
 *    - If `METRICS_ALLOW_PUBLIC=true` or `METRICS_ALLOWED_IPS` allowed the IP, return 200.
 *    - Otherwise allow only `DEFAULT_LOOPBACK_IPS`, returning 403 for all other IPs.
 */
export async function authorizeMetricsRequestAsync(request: FastifyRequest): Promise<MetricsAuthResult> {
    const metricsToken = (process.env.METRICS_TOKEN || '').trim();
    const metricsBasicAuth = (process.env.METRICS_BASIC_AUTH || '').trim();
    const rawAllowedIps = (process.env.METRICS_ALLOWED_IPS || '').trim();
    const allowPublic = (process.env.METRICS_ALLOW_PUBLIC || '').trim().toLowerCase() === 'true';

    const clientIp = resolveClientIp({
        ip: request.ip || '',
        headers: (request.headers || {}) as Record<string, unknown>,
    });

    const { dynamic, env } = await listTrustedIps();
    const dynamicEntries = dynamic.map((record) => record.entry);
    if (dynamicEntries.length > 0 && isIpTrusted(clientIp, dynamicEntries)) {
        await clearAuthFailures(clientIp);
        return { authorized: true, statusCode: 200 };
    }

    const rateLimit = await checkAuthRateLimit(clientIp);
    if (!rateLimit.allowed) {
        return {
            authorized: false,
            statusCode: 429,
            error: 'Too Many Requests',
            retryAfterSec: rateLimit.retryAfterSec,
        };
    }

    const hasExplicitIpAllowlist = rawAllowedIps.length > 0;
    if (hasExplicitIpAllowlist && !isIpTrusted(clientIp, env)) {
        await recordAuthFailure(clientIp);
        return {
            authorized: false,
            statusCode: 403,
            error: 'Forbidden',
        };
    }

    const token = extractBearerOrQueryToken(request, true) || '';
    const hasEnvTokenAuth = metricsToken.length > 0;
    const hasBasicAuth = metricsBasicAuth.length > 0;
    const botTokenValid = token ? await verifyApiToken('metrics', token) : false;
    const tokenMetadata = await getTokenMetadata();
    const hasBotMetricsToken = Boolean(tokenMetadata.metrics);

    if (hasEnvTokenAuth || hasBasicAuth || hasBotMetricsToken) {
        const envTokenValid = hasEnvTokenAuth && Boolean(token) && timingSafeEqualStr(token, metricsToken);
        const basicValid = hasBasicAuth && verifyBasicAuthHeader(request, metricsBasicAuth);
        if (envTokenValid || botTokenValid || basicValid) {
            await clearAuthFailures(clientIp);
            return { authorized: true, statusCode: 200 };
        }
        await recordAuthFailure(clientIp);
        return {
            authorized: false,
            statusCode: 401,
            error: 'Unauthorized',
            challengeBasic: hasBasicAuth,
        };
    }

    if (allowPublic || hasExplicitIpAllowlist) {
        await clearAuthFailures(clientIp);
        return { authorized: true, statusCode: 200 };
    }

    if (isIpTrusted(clientIp, DEFAULT_LOOPBACK_IPS)) {
        await clearAuthFailures(clientIp);
        return { authorized: true, statusCode: 200 };
    }

    await recordAuthFailure(clientIp);
    return {
        authorized: false,
        statusCode: 403,
        error: 'Forbidden',
    };
}

/**
 * Record an observed webhook processing duration (in seconds) in the Prometheus histogram.
 */
export function observeWebhookProcessingDuration(durationSeconds: number): void {
    if (!Number.isFinite(durationSeconds)) return;
    const clamped = Math.max(0, durationSeconds);

    webhookDurationCount += 1;
    webhookDurationSum += clamped;
    for (let i = 0; i < WEBHOOK_DURATION_BUCKETS.length; i++) {
        if (clamped <= WEBHOOK_DURATION_BUCKETS[i]) {
            webhookDurationBuckets[i] += 1;
        }
    }
}

/**
 * Increment the Discord API errors counter.
 */
export function incrementDiscordApiErrors(amount: number = 1): void {
    if (!Number.isFinite(amount) || amount <= 0) return;
    discordApiErrorsTotal += amount;
}

/**
 * Increment the Discord API rate-limit (HTTP 429) counter.
 */
export function incrementDiscordRateLimits(amount: number = 1): void {
    if (!Number.isFinite(amount) || amount <= 0) return;
    discordRateLimitsTotal += amount;
}

export function getProcessStartTimeSeconds(): number {
    return PROCESS_START_TIME_SECONDS;
}

export function getMetricsSnapshot(): MetricsSnapshot {
    return {
        processStartTimeSeconds: PROCESS_START_TIME_SECONDS,
        webhookDurationCount,
        webhookDurationSum,
        webhookDurationBuckets: [...webhookDurationBuckets],
        discordApiErrorsTotal,
        discordRateLimitsTotal,
    };
}

/**
 * Reset in-memory histogram and Discord API counters (for unit tests).
 */
export function resetMetricsForTests(): void {
    webhookDurationBuckets = WEBHOOK_DURATION_BUCKETS.map(() => 0);
    webhookDurationSum = 0;
    webhookDurationCount = 0;
    discordApiErrorsTotal = 0;
    discordRateLimitsTotal = 0;
}

/**
 * Render all Prometheus metrics in text exposition format (`0.0.4`).
 */
export async function formatPrometheusMetrics(deps: MetricsDependencies = {}): Promise<string> {
    const readCounters = deps.getDiagnosticCounters || getDiagnosticCounters;
    const checkRedis = deps.isRedisConnected || isRedisConnected;
    const readQueue = deps.getWebhookQueue || getWebhookQueue;

    const counters = readCounters();
    const mem = process.memoryUsage();
    const formattedDurationSum = Number(webhookDurationSum.toFixed(6));

    const lines: string[] = [
        '# HELP process_start_time_seconds Start time of the process since unix epoch in seconds.',
        '# TYPE process_start_time_seconds gauge',
        `process_start_time_seconds ${PROCESS_START_TIME_SECONDS}`,
        '# HELP disbot_uptime_seconds Process uptime in seconds.',
        '# TYPE disbot_uptime_seconds gauge',
        `disbot_uptime_seconds ${process.uptime().toFixed(2)}`,
        '# HELP disbot_process_resident_memory_bytes Resident memory size in bytes.',
        '# TYPE disbot_process_resident_memory_bytes gauge',
        `disbot_process_resident_memory_bytes ${mem.rss}`,
        '# HELP disbot_process_heap_used_bytes Heap memory currently in use, in bytes.',
        '# TYPE disbot_process_heap_used_bytes gauge',
        `disbot_process_heap_used_bytes ${mem.heapUsed}`,
        '# HELP disbot_webhooks_success_total Lifetime total of webhooks processed successfully (persisted in database across restarts).',
        '# TYPE disbot_webhooks_success_total counter',
        `disbot_webhooks_success_total ${counters.webhookSuccessCount}`,
        '# HELP disbot_webhooks_failed_total Lifetime total of webhooks whose handler threw an error (persisted in database across restarts).',
        '# TYPE disbot_webhooks_failed_total counter',
        `disbot_webhooks_failed_total ${counters.webhookFailCount}`,
        '# HELP disbot_tier_detection_success_total Lifetime total of post tier detections that resolved to a mapped tier (persisted in database across restarts).',
        '# TYPE disbot_tier_detection_success_total counter',
        `disbot_tier_detection_success_total ${counters.tierDetectionSuccess}`,
        '# HELP disbot_tier_detection_failed_total Lifetime total of post tier detections that fell back or failed (persisted in database across restarts).',
        '# TYPE disbot_tier_detection_failed_total counter',
        `disbot_tier_detection_failed_total ${counters.tierDetectionFail}`,
        '# HELP disbot_last_webhook_timestamp_seconds Unix timestamp in seconds of the last received webhook, persisted across restarts (0 = never).',
        '# TYPE disbot_last_webhook_timestamp_seconds gauge',
        `disbot_last_webhook_timestamp_seconds ${counters.lastWebhookTimestamp ? Math.floor(counters.lastWebhookTimestamp / 1000) : 0}`,
        '# HELP disbot_webhook_processing_duration_seconds Duration of webhook event processing in seconds.',
        '# TYPE disbot_webhook_processing_duration_seconds histogram',
        ...WEBHOOK_DURATION_BUCKETS.map(
            (le, idx) => `disbot_webhook_processing_duration_seconds_bucket{le="${le}"} ${webhookDurationBuckets[idx]}`
        ),
        `disbot_webhook_processing_duration_seconds_bucket{le="+Inf"} ${webhookDurationCount}`,
        `disbot_webhook_processing_duration_seconds_sum ${formattedDurationSum}`,
        `disbot_webhook_processing_duration_seconds_count ${webhookDurationCount}`,
        '# HELP disbot_discord_api_errors_total Total Discord API errors encountered since process start.',
        '# TYPE disbot_discord_api_errors_total counter',
        `disbot_discord_api_errors_total ${discordApiErrorsTotal}`,
        '# HELP disbot_discord_rate_limits_total Total Discord API rate limits (HTTP 429) encountered since process start.',
        '# TYPE disbot_discord_rate_limits_total counter',
        `disbot_discord_rate_limits_total ${discordRateLimitsTotal}`,
        '# HELP disbot_redis_connected Whether the Redis connection is up (1) or not (0).',
        '# TYPE disbot_redis_connected gauge',
        `disbot_redis_connected ${checkRedis() ? 1 : 0}`,
    ];

    const queue = readQueue();
    if (queue && checkRedis()) {
        try {
            const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
            lines.push(
                '# HELP disbot_queue_jobs Jobs in the BullMQ webhook queue by state.',
                '# TYPE disbot_queue_jobs gauge',
                `disbot_queue_jobs{state="waiting"} ${counts.waiting ?? 0}`,
                `disbot_queue_jobs{state="active"} ${counts.active ?? 0}`,
                `disbot_queue_jobs{state="delayed"} ${counts.delayed ?? 0}`,
                `disbot_queue_jobs{state="failed"} ${counts.failed ?? 0}`,
            );
        } catch {
            // Queue stats are best-effort — skip on error
        }
    }

    return lines.join('\n') + '\n';
}

/**
 * Register the `/metrics` Prometheus scrape endpoint on the Fastify instance.
 */
export function registerMetricsRoute(
    fastify: FastifyInstance,
    deps: MetricsDependencies = {}
): void {
    fastify.get('/metrics', async (request: FastifyRequest, reply: FastifyReply) => {
        const auth = await authorizeMetricsRequestAsync(request);
        reply.header('Cache-Control', 'no-store');
        if (!auth.authorized) {
            if (auth.retryAfterSec !== undefined) {
                reply.header('Retry-After', String(auth.retryAfterSec));
            }
            if (auth.challengeBasic) {
                reply.header('WWW-Authenticate', 'Basic realm="DISBot Metrics"');
            }
            if (auth.statusCode === 429) {
                return reply.code(429).send({ error: auth.error, retryAfter: auth.retryAfterSec });
            }
            return reply.code(auth.statusCode).send({ error: auth.error });
        }

        const body = await formatPrometheusMetrics(deps);
        return reply.type('text/plain; version=0.0.4').send(body);
    });
}
