import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { isRedisConnected, getRedis } from '../database/redis';
import { isClientIpExplicitlyTrusted, resolveClientIp } from '../auth/trustedIps';
import { extractBearerOrQueryToken, verifyApiToken } from '../auth/tokenManager';
import { checkAuthRateLimit, clearAuthFailures, recordAuthFailure } from '../auth/rateLimiter';

export type DependencyStatus = 'ok' | 'degraded' | 'connecting' | 'setup_mode' | 'standby' | 'unconfigured';

export interface DependencyCheck {
    status: DependencyStatus;
    latency_ms: number | null;
    detail: string;
}

export interface HealthPayload {
    status: 'ok' | 'degraded';
    http_code: number;
    version: string;
    uptime: number;
    uptime_seconds: number;
    discord: string;
    db: string;
    timestamp: string;
    region: string;
    memory: {
        rss_mb: number;
        heap_used_mb: number;
        heap_total_mb: number;
    };
    checks: {
        discord_gateway: DependencyCheck;
        patreon_api: DependencyCheck;
        postgres: DependencyCheck;
        redis_cache: DependencyCheck;
    };
}

export interface LatencyPoint {
    time: string;
    med: number;
    p95: number;
}

export interface HealthProbeRecord {
    ts: string;
    timestampMs: number;
    endpoint: string;
    code: string;
    statusCode: number;
    latencyMs: number;
    region: string;
}

export interface HealthTelemetry {
    passingChecks: number;
    totalChecks: number;
    uptimePercent: number;
    medianLatencyMs: number;
    p95LatencyMs: number;
    series: {
        '1h': LatencyPoint[];
        '6h': LatencyPoint[];
        '24h': LatencyPoint[];
    };
    probes: HealthProbeRecord[];
}

export interface HealthCheckDependencies {
    getDiscordState?: () => Promise<{ status: string; latencyMs: number | null; detail: string }>;
    checkDatabase?: () => Promise<{ connected: boolean; configured: boolean; latencyMs: number | null }>;
    checkPatreon?: () => Promise<DependencyCheck>;
    checkRedis?: () => Promise<DependencyCheck>;
}

const MAX_PROBE_HISTORY = 500;
const PATREON_CACHE_TTL_MS = 60_000;

let probeHistory: HealthProbeRecord[] = [];
let cachedPatreonCheck: { result: DependencyCheck; timestamp: number } | null = null;
let patreonInFlight: Promise<DependencyCheck> | null = null;
let cachedVersion: string | null = null;

function getAppVersion(): string {
    if (cachedVersion) return cachedVersion;
    try {
        const pkgPath = path.join(process.cwd(), 'package.json');
        if (fs.existsSync(pkgPath)) {
            const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            if (parsed?.version) {
                cachedVersion = String(parsed.version);
                return cachedVersion;
            }
        }
    } catch {
        // Fallback below
    }
    cachedVersion = process.env.npm_package_version || '1.0.0';
    return cachedVersion;
}

export function getRegionName(): string {
    const candidates = [
        process.env.DEPLOY_REGION,
        process.env.REGION,
        process.env.AWS_REGION,
        process.env.AWS_DEFAULT_REGION,
        process.env.RAILWAY_REGION,
        process.env.RENDER_REGION,
        process.env.FLY_REGION,
    ];
    for (const val of candidates) {
        const trimmed = val?.trim();
        if (trimmed) return trimmed;
    }
    return 'unconfigured';
}

function formatClockTime(tsMs: number): string {
    const d = new Date(tsMs);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
}

function formatShortTime(tsMs: number): string {
    const d = new Date(tsMs);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
}

function percentile(sortedAsc: number[], p: number): number {
    if (sortedAsc.length === 0) return 0;
    const idx = Math.ceil((p / 100) * sortedAsc.length) - 1;
    const clamped = Math.max(0, Math.min(sortedAsc.length - 1, idx));
    return sortedAsc[clamped];
}

function computeLatencyStats(samples: number[]): { median: number; p95: number } {
    if (samples.length === 0) return { median: 0, p95: 0 };
    const sorted = [...samples].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median =
        sorted.length % 2 === 0
            ? Math.round((sorted[mid - 1] + sorted[mid]) / 2)
            : sorted[mid];
    const p95 = percentile(sorted, 95);
    return { median, p95 };
}

function buildWindowSeries(windowMs: number, nowMs: number): LatencyPoint[] {
    const cutoff = nowMs - windowMs;
    const inWindow = probeHistory.filter((p) => p.timestampMs >= cutoff);
    if (inWindow.length === 0) return [];

    // If few samples, return each sample directly so charts are accurate immediately after boot
    if (inWindow.length <= 12) {
        return inWindow.map((p) => ({
            time: formatShortTime(p.timestampMs),
            med: p.latencyMs,
            p95: p.latencyMs,
        }));
    }

    // Bucket into up to 9 time slices
    const bucketCount = 9;
    const start = inWindow[0].timestampMs;
    const span = Math.max(1, nowMs - start);
    const bucketWidth = span / bucketCount;
    const buckets: number[][] = Array.from({ length: bucketCount }, () => []);

    for (const p of inWindow) {
        const idx = Math.min(bucketCount - 1, Math.floor((p.timestampMs - start) / bucketWidth));
        buckets[idx].push(p.latencyMs);
    }

    const points: LatencyPoint[] = [];
    for (let i = 0; i < bucketCount; i++) {
        if (buckets[i].length === 0) continue;
        const bucketTs = Math.round(start + (i + 0.5) * bucketWidth);
        const { median, p95 } = computeLatencyStats(buckets[i]);
        points.push({
            time: formatShortTime(bucketTs),
            med: median,
            p95,
        });
    }
    return points;
}

async function defaultGetDiscordState(): Promise<{ status: string; latencyMs: number | null; detail: string }> {
    try {
        const { client } = await import('../index');
        if (client?.isReady()) {
            const ping = typeof client.ws?.ping === 'number' && client.ws.ping >= 0
                ? Math.round(client.ws.ping)
                : null;
            const shardId = client.shard?.ids?.[0] ?? 0;
            return {
                status: 'connected',
                latencyMs: ping,
                detail: `Shard ${shardId} · WebSocket connected`,
            };
        }
        if (config._isSetupMode) {
            return { status: 'setup_mode', latencyMs: null, detail: 'Setup mode · awaiting configuration' };
        }
        return { status: 'connecting', latencyMs: null, detail: 'Gateway connecting...' };
    } catch {
        return {
            status: config._isSetupMode ? 'setup_mode' : 'connecting',
            latencyMs: null,
            detail: config._isSetupMode ? 'Setup mode · awaiting configuration' : 'Client initializing...',
        };
    }
}

async function defaultCheckDatabase(): Promise<{ connected: boolean; configured: boolean; latencyMs: number | null }> {
    const configured = Boolean(config.supabaseUrl && config.supabaseKey);
    if (!configured) {
        return { connected: false, configured: false, latencyMs: null };
    }
    try {
        const { isDatabaseConnected } = await import('../database/db');
        const t0 = Date.now();
        const connected = await isDatabaseConnected();
        const latencyMs = Math.max(1, Date.now() - t0);
        return { connected, configured: true, latencyMs };
    } catch {
        return { connected: false, configured: true, latencyMs: null };
    }
}

async function defaultCheckPatreon(): Promise<DependencyCheck> {
    if (cachedPatreonCheck && Date.now() - cachedPatreonCheck.timestamp < PATREON_CACHE_TTL_MS) {
        return cachedPatreonCheck.result;
    }

    if (patreonInFlight) {
        return patreonInFlight;
    }

    patreonInFlight = (async (): Promise<DependencyCheck> => {
        let token = config.patreonAccessToken || process.env.PATREON_ACCESS_TOKEN || '';
        try {
            const { getCurrentAccessToken } = await import('../utils/patreonClient');
            token = getCurrentAccessToken() || token;
        } catch {
            // patreonClient not initialized
        }

        if (config._isSetupMode || !token) {
            const result: DependencyCheck = {
                status: 'unconfigured',
                latency_ms: null,
                detail: 'OAuth2 · token not configured',
            };
            cachedPatreonCheck = { result, timestamp: Date.now() };
            return result;
        }

        try {
            const axios = (await import('axios')).default;
            const t0 = Date.now();
            await axios.get('https://www.patreon.com/api/oauth2/v2/identity', {
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Accept-Encoding': 'gzip, deflate',
                },
                params: { 'fields[user]': 'full_name' },
                timeout: 2500,
            });
            const latencyMs = Math.max(1, Date.now() - t0);
            const result: DependencyCheck = {
                status: 'ok',
                latency_ms: latencyMs,
                detail: 'OAuth2 · Identity API reachable',
            };
            cachedPatreonCheck = { result, timestamp: Date.now() };
            return result;
        } catch (err: any) {
            const httpStatus = err?.response?.status;
            const result: DependencyCheck = {
                status: 'degraded',
                latency_ms: null,
                detail: httpStatus ? `OAuth2 · HTTP ${httpStatus}` : 'OAuth2 · unreachable',
            };
            cachedPatreonCheck = { result, timestamp: Date.now() };
            return result;
        }
    })().finally(() => {
        patreonInFlight = null;
    });

    return patreonInFlight;
}

async function defaultCheckRedis(): Promise<DependencyCheck> {
    if (!isRedisConnected()) {
        return {
            status: 'standby',
            latency_ms: null,
            detail: 'Direct mode · Redis not connected',
        };
    }

    const client = getRedis();
    if (!client) {
        return {
            status: 'standby',
            latency_ms: null,
            detail: 'Direct mode · Redis not initialized',
        };
    }

    try {
        const t0 = Date.now();
        await Promise.race([
            client.ping(),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Redis ping timeout')), 500)),
        ]);
        const latencyMs = Math.max(1, Date.now() - t0);
        return {
            status: 'ok',
            latency_ms: latencyMs,
            detail: 'BullMQ · Redis connected',
        };
    } catch {
        return {
            status: 'degraded',
            latency_ms: null,
            detail: 'Redis ping failed',
        };
    }
}

/**
 * Reset in-memory probe history & caches (for unit tests).
 */
export function resetHealthState(): void {
    probeHistory = [];
    cachedPatreonCheck = null;
    patreonInFlight = null;
}

/**
 * Build the /health JSON payload and record a probe sample.
 */
export async function getHealthPayload(
    deps: HealthCheckDependencies = {},
    options: { recordProbe?: boolean; endpoint?: string } = {}
): Promise<HealthPayload> {
    const startMs = Date.now();

    const getDiscord = deps.getDiscordState || defaultGetDiscordState;
    const checkDb = deps.checkDatabase || defaultCheckDatabase;
    const checkPatreon = deps.checkPatreon || defaultCheckPatreon;
    const checkRedis = deps.checkRedis || defaultCheckRedis;

    const [discordRes, dbRes, patreonCheck, redisCheck] = await Promise.all([
        getDiscord().catch(() => ({ status: 'connecting', latencyMs: null, detail: 'Gateway check failed' })),
        checkDb().catch(() => ({ connected: false, configured: true, latencyMs: null })),
        checkPatreon().catch((): DependencyCheck => ({ status: 'degraded', latency_ms: null, detail: 'OAuth2 · check failed' })),
        checkRedis().catch((): DependencyCheck => ({ status: 'degraded', latency_ms: null, detail: 'Redis check failed' })),
    ]);

    const discordStatus = discordRes.status;
    const dbStatus = !dbRes.configured
        ? 'unconfigured'
        : dbRes.connected
            ? 'connected'
            : 'degraded';

    const discordCheck: DependencyCheck = {
        status:
            discordStatus === 'connected'
                ? 'ok'
                : discordStatus === 'setup_mode'
                    ? 'setup_mode'
                    : 'connecting',
        latency_ms: discordRes.latencyMs,
        detail: discordRes.detail,
    };

    const postgresCheck: DependencyCheck = {
        status: !dbRes.configured
            ? 'unconfigured'
            : dbRes.connected
                ? 'ok'
                : 'degraded',
        latency_ms: dbRes.latencyMs,
        detail: !dbRes.configured
            ? 'Supabase · not configured'
            : dbRes.connected
                ? 'Supabase · connected'
                : 'Supabase · degraded',
    };

    const mem = process.memoryUsage();
    const rssMb = Math.round(mem.rss / (1024 * 1024));
    const heapUsedMb = Math.round(mem.heapUsed / (1024 * 1024));
    const heapTotalMb = Math.round(mem.heapTotal / (1024 * 1024));

    const uptimeSeconds = Math.floor(process.uptime());
    const region = getRegionName();
    const overallStatus: 'ok' | 'degraded' =
        postgresCheck.status === 'degraded' ? 'degraded' : 'ok';

    const payload: HealthPayload = {
        status: overallStatus,
        http_code: 200,
        version: getAppVersion(),
        uptime: uptimeSeconds,
        uptime_seconds: uptimeSeconds,
        discord: discordStatus,
        db: dbStatus,
        timestamp: new Date().toISOString(),
        region,
        memory: {
            rss_mb: rssMb,
            heap_used_mb: heapUsedMb,
            heap_total_mb: heapTotalMb,
        },
        checks: {
            discord_gateway: discordCheck,
            patreon_api: patreonCheck,
            postgres: postgresCheck,
            redis_cache: redisCheck,
        },
    };

    if (options.recordProbe !== false) {
        const nowMs = Date.now();
        const elapsedMs = Math.max(1, nowMs - startMs);
        probeHistory.push({
            ts: formatClockTime(nowMs),
            timestampMs: nowMs,
            endpoint: options.endpoint || 'GET /health',
            code: '200 OK',
            statusCode: 200,
            latencyMs: elapsedMs,
            region,
        });
        if (probeHistory.length > MAX_PROBE_HISTORY) {
            probeHistory = probeHistory.slice(-MAX_PROBE_HISTORY);
        }
    }

    return payload;
}

export function getHealthTelemetry(payload: HealthPayload): HealthTelemetry {
    const nowMs = Date.now();
    const checks = Object.values(payload.checks);
    const passingChecks = checks.filter((c) => c.status === 'ok').length;
    const totalChecks = checks.length;

    const okProbes = probeHistory.filter((p) => p.statusCode >= 200 && p.statusCode < 400).length;
    const uptimePercent =
        probeHistory.length > 0
            ? Number(((okProbes / probeHistory.length) * 100).toFixed(2))
            : 100;

    const latencies = probeHistory.map((p) => p.latencyMs);
    const { median, p95 } = computeLatencyStats(latencies);

    return {
        passingChecks,
        totalChecks,
        uptimePercent,
        medianLatencyMs: median,
        p95LatencyMs: p95,
        series: {
            '1h': buildWindowSeries(60 * 60 * 1000, nowMs),
            '6h': buildWindowSeries(6 * 60 * 60 * 1000, nowMs),
            '24h': buildWindowSeries(24 * 60 * 60 * 1000, nowMs),
        },
        probes: [...probeHistory].reverse().slice(0, 12),
    };
}

function getAcceptQ(acceptHeader: string, mediaType: string): number {
    const parts = acceptHeader.split(',');
    for (let i = 0; i < parts.length; i++) {
        const segments = parts[i].trim().split(';');
        const type = (segments[0] || '').trim().toLowerCase();
        if (type !== mediaType) continue;
        let q = 1;
        for (let j = 1; j < segments.length; j++) {
            const param = segments[j].trim().toLowerCase();
            if (param.startsWith('q=')) {
                const parsed = Number(param.slice(2));
                if (Number.isFinite(parsed)) q = parsed;
            }
        }
        return q;
    }
    return 0;
}

function prefersHtml(request: FastifyRequest): boolean {
    const query = (request.query || {}) as Record<string, string>;
    if (query.format === 'json') return false;
    if (query.format === 'html') return true;
    const accept = String(request.headers['accept'] || '').toLowerCase();
    if (!accept.includes('text/html')) return false;
    const htmlQ = getAcceptQ(accept, 'text/html');
    const jsonQ = getAcceptQ(accept, 'application/json');
    if (htmlQ === 0) return false;
    if (jsonQ > htmlQ) return false;
    if (jsonQ === htmlQ && accept.indexOf('application/json') < accept.indexOf('text/html')) return false;
    return true;
}

export interface PublicHealthPayload {
    status: 'ok' | 'degraded';
}

function timingSafeEqualStr(a: string, b: string): boolean {
    const hashA = crypto.createHash('sha256').update(a).digest();
    const hashB = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

function extractHealthToken(request: FastifyRequest): string {
    const authHeader = request.headers['authorization'];
    if (typeof authHeader === 'string') {
        const match = authHeader.match(/^Bearer\s+(.+)$/i);
        if (match && match[1]) {
            return match[1].trim();
        }
    }
    const query = (request.query || {}) as Record<string, unknown>;
    if (typeof query.token === 'string' && query.token.trim()) {
        return query.token.trim();
    }
    return '';
}

/**
 * Verify authentication for detailed health endpoints (/health/details, /health/data).
 * Fails closed (returns false) unless a valid token or JWT is provided and configured.
 */
export function verifyHealthAuthToken(token: string): boolean {
    if (!token) return false;

    const configuredToken = (
        process.env.HEALTH_TOKEN ||
        process.env.METRICS_TOKEN ||
        ''
    ).trim();

    if (configuredToken && timingSafeEqualStr(token, configuredToken)) {
        return true;
    }

    const jwtSecret = (config.webhookSecret || process.env.WEBHOOK_SECRET || '').trim();
    if (jwtSecret) {
        try {
            const payload = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] }) as { type?: string };
            if (payload && (payload.type === 'dashboard' || payload.type === 'health')) {
                return true;
            }
        } catch {
            // Invalid or expired JWT
        }
    }

    return false;
}

export interface HealthAuthDecision {
    authorized: boolean;
    statusCode: 200 | 401 | 429;
    retryAfterSec?: number;
}

async function authorizeHealthRequest(request: FastifyRequest): Promise<HealthAuthDecision> {
    const clientIp = resolveClientIp({
        ip: request.ip || '',
        headers: (request.headers || {}) as Record<string, unknown>,
    });
    if (clientIp && await isClientIpExplicitlyTrusted(clientIp)) {
        await clearAuthFailures(clientIp);
        return { authorized: true, statusCode: 200 };
    }

    const rateLimit = await checkAuthRateLimit(clientIp);
    if (!rateLimit.allowed) {
        return {
            authorized: false,
            statusCode: 429,
            retryAfterSec: rateLimit.retryAfterSec,
        };
    }

    const token = extractBearerOrQueryToken(request, true) || extractHealthToken(request);
    if (token && (verifyHealthAuthToken(token) || await verifyApiToken('health', token))) {
        await clearAuthFailures(clientIp);
        return { authorized: true, statusCode: 200 };
    }

    await recordAuthFailure(clientIp);
    return { authorized: false, statusCode: 401 };
}

export async function isHealthAuthorized(request: FastifyRequest): Promise<boolean> {
    const clientIp = resolveClientIp({
        ip: request.ip || '',
        headers: (request.headers || {}) as Record<string, unknown>,
    });
    if (clientIp && await isClientIpExplicitlyTrusted(clientIp)) {
        return true;
    }

    const token = extractBearerOrQueryToken(request, true) || extractHealthToken(request);
    if (!token) return false;

    if (verifyHealthAuthToken(token)) {
        return true;
    }

    return verifyApiToken('health', token);
}

export async function getPublicHealthStatus(
    deps: HealthCheckDependencies = {},
    options: { recordProbe?: boolean; endpoint?: string } = {}
): Promise<PublicHealthPayload> {
    const startMs = Date.now();
    const checkDb = deps.checkDatabase || defaultCheckDatabase;
    const dbRes = await checkDb().catch(() => ({ connected: false, configured: true, latencyMs: null }));
    const status: 'ok' | 'degraded' =
        dbRes.configured && !dbRes.connected ? 'degraded' : 'ok';

    if (options.recordProbe) {
        const nowMs = Date.now();
        const elapsedMs = Math.max(1, nowMs - startMs);
        probeHistory.push({
            ts: formatClockTime(nowMs),
            timestampMs: nowMs,
            endpoint: options.endpoint || 'GET /health',
            code: '200 OK',
            statusCode: 200,
            latencyMs: elapsedMs,
            region: getRegionName(),
        });
        if (probeHistory.length > MAX_PROBE_HISTORY) {
            probeHistory = probeHistory.slice(-MAX_PROBE_HISTORY);
        }
    }

    return { status };
}

function sendHealthUnauthorized(
    request: FastifyRequest,
    reply: FastifyReply,
    preferHtmlResponse: boolean
): FastifyReply {
    reply.header('Cache-Control', 'no-store');
    if (preferHtmlResponse && prefersHtml(request)) {
        return reply.code(401).type('text/html; charset=utf-8').send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>401 Unauthorized</title></head><body style="background:#0E0D15;color:#E5E0EC;font-family:'Instrument Sans',system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center;background:#1C1B23;border:1px solid #35343D;border-radius:12px;padding:2rem 2.5rem;max-width:420px"><h1 style="color:#FFB4AB;margin:0 0 0.75rem 0;font-size:1.35rem">🔒 Access Denied</h1><p style="color:#C9C4D6;margin:0 0 0.5rem 0">Valid authentication is required to view health diagnostics.</p><p style="color:#928EA0;font-size:0.9rem;margin:0">Use <code>/admin health</code> (or <code>/admin dashboard</code>) in Discord to generate a link.</p></div></body></html>`);
    }
    return reply.code(401).send({ error: 'Unauthorized' });
}

function sendHealthRateLimited(
    request: FastifyRequest,
    reply: FastifyReply,
    retryAfterSec: number,
    preferHtmlResponse: boolean
): FastifyReply {
    reply.header('Retry-After', String(retryAfterSec));
    reply.header('Cache-Control', 'no-store');
    if (preferHtmlResponse && prefersHtml(request)) {
        return reply.code(429).type('text/html; charset=utf-8').send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>429 Too Many Requests</title></head><body style="background:#0E0D15;color:#E5E0EC;font-family:'Instrument Sans',system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center;background:#1C1B23;border:1px solid #35343D;border-radius:12px;padding:2rem 2.5rem;max-width:420px"><h1 style="color:#FFB4AB;margin:0 0 0.75rem 0;font-size:1.35rem">⏳ Too Many Requests</h1><p style="color:#C9C4D6;margin:0 0 0.5rem 0">Too many failed authentication attempts.</p><p style="color:#928EA0;font-size:0.9rem;margin:0">Please try again in ${retryAfterSec} seconds.</p></div></body></html>`);
    }
    return reply.code(429).send({ error: 'Too Many Requests', retryAfter: retryAfterSec });
}

/**
 * Register public (/, /health) and authenticated (/health/details, /health/data) routes on Fastify.
 */
export function registerHealthRoutes(
    fastify: FastifyInstance,
    deps: HealthCheckDependencies = {}
): void {
    fastify.get('/', async (_request: FastifyRequest, reply: FastifyReply) => {
        const payload = await getPublicHealthStatus(deps, { recordProbe: false });
        return reply.send(payload);
    });

    fastify.get('/health', async (_request: FastifyRequest, reply: FastifyReply) => {
        const payload = await getPublicHealthStatus(deps, { recordProbe: true, endpoint: 'GET /health' });
        return reply.send(payload);
    });

    fastify.get('/health/details', async (request: FastifyRequest, reply: FastifyReply) => {
        const auth = await authorizeHealthRequest(request);
        if (!auth.authorized) {
            if (auth.statusCode === 429) {
                return sendHealthRateLimited(request, reply, auth.retryAfterSec ?? 1, true);
            }
            return sendHealthUnauthorized(request, reply, true);
        }
        reply.header('Cache-Control', 'no-store');
        return reply.type('text/html; charset=utf-8').send(getHealthHTML());
    });

    fastify.get('/health/data', async (request: FastifyRequest, reply: FastifyReply) => {
        const auth = await authorizeHealthRequest(request);
        if (!auth.authorized) {
            if (auth.statusCode === 429) {
                return sendHealthRateLimited(request, reply, auth.retryAfterSec ?? 1, false);
            }
            return sendHealthUnauthorized(request, reply, false);
        }
        reply.header('Cache-Control', 'no-store');
        const payload = await getHealthPayload(deps, { recordProbe: true, endpoint: 'GET /health/data' });
        const telemetry = getHealthTelemetry(payload);
        return reply.send({ payload, telemetry });
    });
}

export function getHealthHTML(): string {
    return `<!DOCTYPE html><html lang="en"><head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>DISBot /Health</title>
  <script src="https://cdn.tailwindcss.com?plugins=forms,container-queries"></script>
  <script id="tailwind-config">/** @type {import('tailwindcss').Config} */
globalThis.tailwind = globalThis.tailwind || {};
globalThis.tailwind.config = {
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        'primary': '#C7BFFF',
        'on-primary': '#2B009E',
        'primary-container': '#432AB6',
        'on-primary-container': '#E5DEFF',
        'secondary': '#C7BFFD',
        'on-secondary': '#30295C',
        'secondary-container': '#494277',
        'on-secondary-container': '#E5DEFF',
        'tertiary': '#FFB869',
        'on-tertiary': '#482900',
        'tertiary-container': '#683D00',
        'on-tertiary-container': '#FFDCBB',
        'accent': '#7C6AF2',
        'on-accent': '#151515',
        'success': '#22C55E',
        'on-success': '#052E16',
        'success-container': '#14532D',
        'on-success-container': '#BBF7D0',
        'error': '#FFB4AB',
        'on-error': '#690005',
        'error-container': '#93000A',
        'on-error-container': '#FFDAD6',
        'background': '#0E0D15',
        'on-background': '#E5E0EC',
        'surface': '#14121A',
        'on-surface': '#E5E0EC',
        'surface-container-lowest': '#0E0D15',
        'surface-container-low': '#1C1B23',
        'surface-container': '#201F27',
        'surface-container-high': '#2A2932',
        'surface-container-highest': '#35343D',
        'on-surface-variant': '#C9C4D6',
        'outline': '#928EA0',
        'outline-variant': '#35343D',
        'chart-violet': '#8F7FFF',
        'chart-indigo': '#6B72FF',
        'chart-sky': '#38BDF8',
        'chart-cyan': '#22D3EE',
        'chart-teal': '#2DD4BF',
        'chart-emerald': '#22C55E',
        'chart-amber': '#FBBF24',
      },
      borderRadius: {
        'sm': '6px',
        'DEFAULT': '8px',
        'md': '12px',
        'lg': '16px',
        'full': '9999px',
      },
      spacing: {
        'gutter-xs': '4px',
        'gutter-sm': '8px',
        'gutter-md': '16px',
        'gutter-lg': '20px',
        'gutter-xl': '24px',
        'section': '32px',
        'page-margin': '24px',
      },
      fontFamily: {
        'display': ['"Jost"', 'sans-serif'],
        'headline': ['"Jost"', 'sans-serif'],
        'title': ['"Instrument Sans"', 'sans-serif'],
        'body': ['"Instrument Sans"', 'sans-serif'],
        'label': ['"Instrument Sans"', 'sans-serif'],
        'mono': ['"Source Code Pro"', 'monospace'],
      },
      fontSize: {
        'display-md': ['36px', { lineHeight: '40px', letterSpacing: '-0.5px', fontWeight: '600' }],
        'display-md-mobile': ['28px', { lineHeight: '32px', letterSpacing: '-0.25px', fontWeight: '600' }],
        'headline-lg': ['24px', { lineHeight: '30px', letterSpacing: '-0.25px', fontWeight: '600' }],
        'headline-md': ['18px', { lineHeight: '24px', letterSpacing: '0px', fontWeight: '600' }],
        'title-md': ['15px', { lineHeight: '20px', letterSpacing: '0px', fontWeight: '600' }],
        'body-md': ['14px', { lineHeight: '20px', letterSpacing: '0px', fontWeight: '400' }],
        'body-sm': ['13px', { lineHeight: '18px', letterSpacing: '0px', fontWeight: '400' }],
        'label-lg': ['13px', { lineHeight: '18px', letterSpacing: '0.1px', fontWeight: '600' }],
        'label-md': ['12px', { lineHeight: '16px', letterSpacing: '0.2px', fontWeight: '500' }],
        'label-sm': ['11px', { lineHeight: '14px', letterSpacing: '0.4px', fontWeight: '600' }],
        'mono-sm': ['12px', { lineHeight: '16px', letterSpacing: '0px', fontWeight: '500' }],
      },
      transitionDuration: {
        'state-change': '120ms',
        'surface-enter': '200ms',
      },
      transitionDelay: {
        'state-change': '0ms',
        'surface-enter': '0ms',
      },
      transitionTimingFunction: {
        'state-change': 'ease-out',
        'surface-enter': 'cubic-bezier(0.2, 0, 0, 1)',
      },
    },
  },
};
if (typeof module !== 'undefined') module.exports = globalThis.tailwind.config;
</script>
  <link href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600;700&amp;family=Jost:wght@500;600;700&amp;family=Source+Code+Pro:wght@500;600&amp;display=swap" rel="stylesheet">
  <link href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:wght,FILL@100..700,0..1&amp;display=block" rel="stylesheet">
  <style>
    .material-symbols-outlined {
      display: inline-block;
      width: 1em;
      height: 1em;
      line-height: 1 !important;
      box-sizing: content-box;
      overflow: hidden;
      white-space: nowrap;
      direction: ltr;
      vertical-align: middle;
    }
    [hidden] { display: none !important; }
  </style>
</head>
<body class="bg-background text-on-background font-body antialiased selection:bg-primary-container selection:text-on-primary-container">
  <div class="min-h-[1024px] flex flex-col" data-stitch-vh="min-h-[1024px]===min-h-screen">

    <!-- Top Header -->
    <header class="sticky top-0 z-20 bg-surface border-b border-outline-variant">
      <div class="max-w-7xl mx-auto px-page-margin py-gutter-md flex flex-wrap items-center justify-between gap-gutter-md">
        <div class="flex items-center gap-gutter-md">
          <div class="w-9 h-9 rounded bg-primary-container text-on-primary-container border border-outline-variant flex items-center justify-center" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
              <rect x="2.5" y="10.5" width="3.5" height="7" rx="1" fill="currentColor" opacity="0.65"></rect>
              <rect x="8.25" y="5.5" width="3.5" height="12" rx="1" fill="currentColor"></rect>
              <rect x="14" y="2.5" width="3.5" height="15" rx="1" fill="#22C55E"></rect>
            </svg>
          </div>
          <div class="flex items-center gap-gutter-sm">
            <h1 data-design-text-token="headline-lg" class="font-headline text-headline-lg text-on-surface">DISBot /Health</h1>
            <!-- COMPONENT: badge-success -->
            <span id="overall-badge" data-component-id="badge-success" data-component-type="badge" data-component-variant="success" role="status" class="inline-flex items-center gap-gutter-xs rounded-full bg-success-container text-on-success-container px-gutter-sm py-gutter-xs">
              <span id="overall-badge-dot" class="w-2 h-2 rounded-full bg-success" aria-hidden="true"></span>
              <span id="overall-badge-text" data-design-text-token="label-sm" class="font-label text-label-sm uppercase">CHECKING</span>
            </span>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-gutter-md">
          <!-- Time-Range Segmented Pill -->
          <div class="inline-flex items-center rounded bg-surface-container-low border border-outline-variant p-gutter-xs gap-gutter-xs" role="group" aria-label="Latency time window">
            <button type="button" data-range="1h" class="range-btn rounded-sm px-gutter-sm py-gutter-xs font-label text-label-md text-on-surface-variant transition-colors duration-state-change ease-state-change hover:text-on-surface hover:bg-surface-container">
              <span data-design-text-token="label-md">1h</span>
            </button>
            <button type="button" data-range="6h" class="range-btn rounded-sm px-gutter-sm py-gutter-xs font-label text-label-md text-on-surface-variant transition-colors duration-state-change ease-state-change hover:text-on-surface hover:bg-surface-container">
              <span data-design-text-token="label-md">6h</span>
            </button>
            <button type="button" data-range="24h" aria-pressed="true" class="range-btn rounded-sm px-gutter-sm py-gutter-xs font-label text-label-md bg-primary text-on-primary transition-colors duration-state-change ease-state-change">
              <span data-design-text-token="label-md">24h</span>
            </button>
          </div>

          <div class="flex items-center gap-gutter-sm">
            <span data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface-variant tabular-nums">Last checked: <span id="last-checked-time">—</span></span>
            <!-- COMPONENT: button-icon -->
            <button id="refresh-btn" data-component-id="button-icon" data-component-type="button" data-component-variant="icon" type="button" aria-label="Run health check" class="inline-flex items-center justify-center w-9 h-9 rounded bg-surface-container-low text-on-surface-variant border border-outline-variant transition-colors duration-state-change ease-state-change hover:bg-surface-container-high hover:text-on-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
              <span class="material-symbols-outlined text-headline-md">refresh</span>
            </button>
          </div>
        </div>
      </div>
    </header>

    <!-- Main Content -->
    <main class="flex-1 max-w-7xl w-full mx-auto px-page-margin py-gutter-xl flex flex-col gap-gutter-xl">

      <!-- KPI Strip (4 Equal Cards) -->
      <section aria-label="Endpoint health summary" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-gutter-md items-stretch">
        <!-- KPI 1: Overall Status -->
        <article data-component-id="card-elevated" data-component-type="card" data-component-variant="elevated" class="h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
          <header class="flex items-center justify-between gap-gutter-sm">
            <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Endpoint Status</span>
            <span id="kpi-status-icon" class="material-symbols-outlined text-title-md text-success" aria-hidden="true">verified</span>
          </header>
          <div class="flex items-baseline justify-between gap-gutter-sm">
            <span id="kpi-http-status" data-design-text-token="display-md" class="font-display text-display-md text-on-surface tabular-nums">—</span>
            <span id="kpi-checks-passing" data-design-text-token="label-md" class="font-label text-label-md text-success">—</span>
          </div>
        </article>

        <!-- KPI 2: Uptime -->
        <article data-component-id="card-elevated" data-component-type="card" data-component-variant="elevated" class="h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
          <header class="flex items-center justify-between gap-gutter-sm">
            <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Uptime (Session)</span>
            <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">schedule</span>
          </header>
          <div class="flex items-baseline justify-between gap-gutter-sm">
            <span id="kpi-uptime-pct" data-design-text-token="display-md" class="font-display text-display-md text-on-surface tabular-nums">—</span>
            <span id="kpi-uptime-duration" data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant tabular-nums">—</span>
          </div>
        </article>

        <!-- KPI 3: Median Latency -->
        <article data-component-id="card-elevated" data-component-type="card" data-component-variant="elevated" class="h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
          <header class="flex items-center justify-between gap-gutter-sm">
            <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Median Latency</span>
            <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">speed</span>
          </header>
          <div class="flex items-baseline justify-between gap-gutter-sm">
            <span id="kpi-median-latency" data-design-text-token="display-md" class="font-display text-display-md text-on-surface tabular-nums">—</span>
            <span id="kpi-p95-latency" data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant tabular-nums">—</span>
          </div>
        </article>

        <!-- KPI 4: Memory Footprint -->
        <article data-component-id="card-elevated" data-component-type="card" data-component-variant="elevated" class="h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
          <header class="flex items-center justify-between gap-gutter-sm">
            <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Memory Usage</span>
            <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">memory</span>
          </header>
          <div class="flex items-baseline justify-between gap-gutter-sm">
            <span id="kpi-memory-rss" data-design-text-token="display-md" class="font-display text-display-md text-on-surface tabular-nums">—</span>
            <span id="kpi-memory-heap" data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant tabular-nums">—</span>
          </div>
        </article>
      </section>

      <!-- Middle 6/6 Grid: Service Dependencies & Latency Chart -->
      <section aria-label="Dependencies and latency telemetry" class="grid grid-cols-1 lg:grid-cols-12 gap-gutter-md items-stretch">

        <!-- Left: Service Dependencies -->
        <article data-component-id="card-action" data-component-type="card" data-component-variant="action" class="lg:col-span-6 h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
          <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
            <div class="flex items-center gap-gutter-sm">
              <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">dns</span>
              <h2 data-design-text-token="headline-md" class="font-headline text-headline-md text-on-surface">Service Dependencies</h2>
            </div>
            <span id="env-meta" data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface-variant">v1.0.0 · —</span>
          </header>

          <div id="dependencies-list" class="flex-1 flex flex-col gap-gutter-sm">
            <!-- Populated by script -->
          </div>
        </article>

        <!-- Right: Endpoint Latency Chart -->
        <article data-component-id="card-action" data-component-type="card" data-component-variant="action" class="lg:col-span-6 h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
          <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
            <div class="flex items-center gap-gutter-sm">
              <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">monitoring</span>
              <h2 id="latency-title" data-design-text-token="headline-md" class="font-headline text-headline-md text-on-surface">Response Latency (24h)</h2>
            </div>
            <div class="flex items-center gap-gutter-md">
              <span class="inline-flex items-center gap-gutter-xs">
                <span class="w-2.5 h-2.5 rounded-full bg-chart-violet" aria-hidden="true"></span>
                <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Median (ms)</span>
              </span>
              <span class="inline-flex items-center gap-gutter-xs">
                <span class="w-2.5 h-2.5 rounded-full bg-chart-emerald" aria-hidden="true"></span>
                <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">p95 (ms)</span>
              </span>
            </div>
          </header>

          <div class="relative flex-1 rounded bg-surface-container-lowest border border-outline-variant p-gutter-md flex flex-col justify-center">
            <svg id="latency-chart" viewBox="0 0 560 230" class="w-full h-56 overflow-visible" role="img" aria-label="Endpoint response latency chart">
              <!-- Rendered by inline script -->
            </svg>
            <!-- Hover Tooltip -->
            <div id="latency-tooltip" hidden class="pointer-events-none absolute z-10 rounded bg-surface-container-high border border-outline-variant px-gutter-sm py-gutter-xs flex flex-col gap-gutter-xs">
              <span id="tooltip-time" data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface"></span>
              <div class="flex items-center gap-gutter-md">
                <span id="tooltip-med" data-design-text-token="label-md" class="font-label text-label-md text-primary tabular-nums"></span>
                <span id="tooltip-p95" data-design-text-token="label-md" class="font-label text-label-md text-success tabular-nums"></span>
              </div>
            </div>
          </div>
        </article>

      </section>

      <!-- Endpoint Payload & Recent Probes -->
      <section aria-label="Endpoint payload and probe history" class="grid grid-cols-1 lg:grid-cols-12 gap-gutter-md items-stretch">

        <!-- Left: Live /health/data JSON Payload -->
        <article data-component-id="card-payload" data-component-type="card" data-component-variant="action" class="lg:col-span-5 h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
          <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
            <div class="flex items-center gap-gutter-sm">
              <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">terminal</span>
              <h2 data-design-text-token="headline-md" class="font-headline text-headline-md text-on-surface">GET /health/data</h2>
            </div>
            <button id="copy-json-btn" data-component-id="button-with-icon" data-component-type="button" data-component-variant="with-icon" type="button" class="inline-flex items-center justify-center gap-gutter-xs rounded bg-surface-container-high text-on-surface border border-outline-variant px-gutter-sm py-gutter-xs font-label text-label-md transition-colors duration-state-change ease-state-change hover:bg-surface-container-highest focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
              <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">content_copy</span>
              <span id="copy-json-label" data-design-text-token="label-md">Copy JSON</span>
            </button>
          </header>

          <pre id="health-json" class="flex-1 rounded bg-surface-container-lowest border border-outline-variant p-gutter-md font-mono text-mono-sm text-on-surface overflow-x-auto leading-relaxed"><code>Loading...</code></pre>
        </article>

        <!-- Right: Recent Probe Log -->
        <article data-component-id="card-table" data-component-type="card" data-component-variant="action" class="lg:col-span-7 h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
          <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
            <div class="flex items-center gap-gutter-sm">
              <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">fact_check</span>
              <h2 data-design-text-token="headline-md" class="font-headline text-headline-md text-on-surface">Recent Health Probes</h2>
            </div>
            <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">30s polling interval</span>
          </header>

          <div data-component-id="table-standard" data-component-type="table" data-component-variant="standard" class="w-full overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b border-outline-variant text-on-surface-variant">
                  <th scope="col" class="py-gutter-sm px-gutter-md font-label text-label-md">
                    <span data-design-text-token="label-md">Timestamp</span>
                  </th>
                  <th scope="col" class="py-gutter-sm px-gutter-md font-label text-label-md">
                    <span data-design-text-token="label-md">Endpoint</span>
                  </th>
                  <th scope="col" class="py-gutter-sm px-gutter-md font-label text-label-md">
                    <span data-design-text-token="label-md">Status</span>
                  </th>
                  <th scope="col" class="py-gutter-sm px-gutter-md font-label text-label-md">
                    <span data-design-text-token="label-md">Latency</span>
                  </th>
                  <th scope="col" class="py-gutter-sm px-gutter-md font-label text-label-md text-right">
                    <span data-design-text-token="label-md">Region</span>
                  </th>
                </tr>
              </thead>
              <tbody id="probes-tbody" class="divide-y divide-outline-variant">
                <tr>
                  <td colspan="5" class="py-gutter-xl px-gutter-md text-center">
                    <span data-design-text-token="body-sm" class="font-body text-body-sm text-on-surface-variant">Running initial probe...</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </article>

      </section>

    </main>
  </div>

  <script>
    (function () {
      let activeRange = '24h';
      let currentData = null;
      let rawJsonText = '';

      function escapeHtml(str) {
        return String(str)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function formatDuration(sec) {
        const s = Math.max(0, Math.floor(sec || 0));
        const d = Math.floor(s / 86400);
        const h = Math.floor((s % 86400) / 3600);
        const m = Math.floor((s % 3600) / 60);
        if (d > 0) return d + 'd ' + h + 'h';
        if (h > 0) return h + 'h ' + m + 'm';
        if (m > 0) return m + 'm ' + (s % 60) + 's';
        return s + 's';
      }

      function getStatusBadge(status) {
        if (status === 'ok') {
          return {
            container: 'bg-success-container text-on-success-container',
            dot: 'bg-success',
            label: 'Operational'
          };
        }
        if (status === 'degraded') {
          return {
            container: 'bg-error-container text-on-error-container',
            dot: 'bg-error',
            label: 'Degraded'
          };
        }
        if (status === 'standby') {
          return {
            container: 'bg-tertiary-container text-on-tertiary-container',
            dot: 'bg-tertiary',
            label: 'Standby'
          };
        }
        if (status === 'setup_mode') {
          return {
            container: 'bg-tertiary-container text-on-tertiary-container',
            dot: 'bg-tertiary',
            label: 'Setup Mode'
          };
        }
        if (status === 'unconfigured') {
          return {
            container: 'bg-surface-container-high text-on-surface-variant border border-outline-variant',
            dot: 'bg-outline',
            label: 'Unconfigured'
          };
        }
        return {
          container: 'bg-tertiary-container text-on-tertiary-container',
          dot: 'bg-tertiary',
          label: 'Connecting'
        };
      }

      function highlightJson(obj) {
        const pretty = JSON.stringify(obj, null, 2);
        rawJsonText = pretty;
        return pretty.split('\\n').map(function (line) {
          const kvMatch = line.match(/^(\\s*)("([^"]+)")(: )(.*)$/);
          if (!kvMatch) return escapeHtml(line);
          const indent = kvMatch[1];
          const key = kvMatch[2];
          const colon = kvMatch[4];
          const val = kvMatch[5];
          const cleanVal = val.replace(/,$/, '');
          const comma = val.endsWith(',') ? ',' : '';
          let valHtml = escapeHtml(cleanVal);
          if (/^"/.test(cleanVal)) {
            const unquoted = cleanVal.slice(1, -1);
            let cls = 'text-on-surface-variant';
            if (unquoted === 'ok' || unquoted === 'healthy' || unquoted === 'connected') cls = 'text-success';
            else if (unquoted === 'degraded' || unquoted === 'standby' || unquoted === 'connecting' || unquoted === 'setup_mode') cls = 'text-tertiary';
            else if (unquoted === 'error') cls = 'text-error';
            valHtml = '<span class="' + cls + '">' + escapeHtml(cleanVal) + '</span>';
          } else if (/^(true|false|null|-?\\d+(\\.\\d+)?)$/.test(cleanVal)) {
            valHtml = '<span class="text-tertiary">' + escapeHtml(cleanVal) + '</span>';
          }
          return indent + '<span class="text-primary">' + escapeHtml(key) + '</span>' + colon + valHtml + comma;
        }).join('\\n');
      }

      function renderHeaderAndKpis(payload, telemetry) {
        const badge = document.getElementById('overall-badge');
        const badgeDot = document.getElementById('overall-badge-dot');
        const badgeText = document.getElementById('overall-badge-text');
        const statusIcon = document.getElementById('kpi-status-icon');
        const checksPassing = document.getElementById('kpi-checks-passing');

        if (payload.status === 'ok') {
          badge.className = 'inline-flex items-center gap-gutter-xs rounded-full bg-success-container text-on-success-container px-gutter-sm py-gutter-xs';
          badgeDot.className = 'w-2 h-2 rounded-full bg-success';
          badgeText.textContent = 'HEALTHY';
          statusIcon.className = 'material-symbols-outlined text-title-md text-success';
          statusIcon.textContent = 'verified';
        } else {
          badge.className = 'inline-flex items-center gap-gutter-xs rounded-full bg-tertiary-container text-on-tertiary-container px-gutter-sm py-gutter-xs';
          badgeDot.className = 'w-2 h-2 rounded-full bg-tertiary';
          badgeText.textContent = 'DEGRADED';
          statusIcon.className = 'material-symbols-outlined text-title-md text-tertiary';
          statusIcon.textContent = 'warning';
        }

        document.getElementById('kpi-http-status').textContent = (payload.http_code || 200) + ' OK';
        checksPassing.textContent = telemetry.passingChecks + '/' + telemetry.totalChecks + ' passing';
        checksPassing.className = telemetry.passingChecks === telemetry.totalChecks
          ? 'font-label text-label-md text-success'
          : 'font-label text-label-md text-tertiary';

        document.getElementById('kpi-uptime-pct').textContent = telemetry.uptimePercent.toFixed(2) + '%';
        document.getElementById('kpi-uptime-duration').textContent = formatDuration(payload.uptime_seconds);

        document.getElementById('kpi-median-latency').textContent = telemetry.medianLatencyMs + ' ms';
        document.getElementById('kpi-p95-latency').textContent = 'p95: ' + telemetry.p95LatencyMs + ' ms';

        document.getElementById('kpi-memory-rss').textContent = payload.memory.rss_mb + ' MB';
        document.getElementById('kpi-memory-heap').textContent = 'heap ' + payload.memory.heap_used_mb + ' MB';

        document.getElementById('env-meta').textContent = 'v' + payload.version + ' · ' + payload.region;
      }

      function renderDependencies(payload) {
        const list = document.getElementById('dependencies-list');
        const items = [
          { icon: 'hub', name: 'Discord Gateway', check: payload.checks.discord_gateway },
          { icon: 'api', name: 'Patreon API v2', check: payload.checks.patreon_api },
          { icon: 'database', name: 'PostgreSQL Primary', check: payload.checks.postgres },
          { icon: 'bolt', name: 'Redis Cache', check: payload.checks.redis_cache }
        ];

        list.innerHTML = items.map(function (item) {
          const b = getStatusBadge(item.check.status);
          const latText = item.check.latency_ms !== null && item.check.latency_ms !== undefined
            ? item.check.latency_ms + ' ms'
            : '—';
          return '<div class="rounded bg-surface-container-lowest border border-outline-variant px-gutter-md py-gutter-sm flex items-center justify-between gap-gutter-md">' +
            '<div class="flex items-center gap-gutter-sm min-w-0">' +
              '<span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">' + item.icon + '</span>' +
              '<div class="flex flex-col min-w-0">' +
                '<span data-design-text-token="title-md" class="font-title text-title-md text-on-surface">' + escapeHtml(item.name) + '</span>' +
                '<span data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface-variant truncate">' + escapeHtml(item.check.detail) + '</span>' +
              '</div>' +
            '</div>' +
            '<div class="flex items-center gap-gutter-md shrink-0">' +
              '<span data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface-variant tabular-nums">' + escapeHtml(latText) + '</span>' +
              '<span data-component-id="badge-status" data-component-type="badge" role="status" class="inline-flex items-center gap-gutter-xs rounded-full px-gutter-sm py-gutter-xs ' + b.container + '">' +
                '<span class="w-2 h-2 rounded-full ' + b.dot + '" aria-hidden="true"></span>' +
                '<span data-design-text-token="label-sm" class="font-label text-label-sm">' + escapeHtml(b.label) + '</span>' +
              '</span>' +
            '</div>' +
          '</div>';
        }).join('');
      }

      function renderLatency() {
        const svg = document.getElementById('latency-chart');
        const tooltip = document.getElementById('latency-tooltip');
        const tTime = document.getElementById('tooltip-time');
        const tMed = document.getElementById('tooltip-med');
        const tP95 = document.getElementById('tooltip-p95');

        const series = currentData && currentData.telemetry && currentData.telemetry.series
          ? currentData.telemetry.series[activeRange] || []
          : [];

        const W = 560, H = 230;
        const padL = 38, padR = 20, padT = 16, padB = 28;
        const plotW = W - padL - padR;
        const plotH = H - padT - padB;

        if (series.length === 0) {
          svg.innerHTML = '<text x="' + (W / 2) + '" y="' + (H / 2) + '" text-anchor="middle" fill="#928EA0" font-family="Instrument Sans, sans-serif" font-size="13">No probe latency samples recorded yet.</text>';
          return;
        }

        const maxVal = Math.max(100, Math.ceil(Math.max.apply(null, series.map(function (d) { return Math.max(d.med, d.p95); })) * 1.2 / 10) * 10);
        const minY = 0;
        const maxY = maxVal;
        const xFor = function (i) {
          if (series.length === 1) return padL + plotW / 2;
          return padL + (i / (series.length - 1)) * plotW;
        };
        const yFor = function (v) {
          return padT + plotH - ((v - minY) / (maxY - minY)) * plotH;
        };

        let html = '<defs>' +
          '<linearGradient id="medAreaGrad" x1="0" y1="0" x2="0" y2="1">' +
            '<stop offset="0%" stop-color="#8F7FFF" stop-opacity="0.28"/>' +
            '<stop offset="100%" stop-color="#8F7FFF" stop-opacity="0.0"/>' +
          '</linearGradient>' +
        '</defs>';

        const steps = 4;
        for (let i = 0; i <= steps; i++) {
          const y = padT + (i / steps) * plotH;
          const val = Math.round(maxY - (i / steps) * (maxY - minY));
          html += '<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="#35343D" stroke-dasharray="3 3" stroke-width="1"/>';
          html += '<text x="' + (padL - 8) + '" y="' + (y + 4) + '" text-anchor="end" fill="#928EA0" font-family="Source Code Pro, monospace" font-size="11">' + val + '</text>';
        }

        series.forEach(function (d, i) {
          html += '<text x="' + xFor(i) + '" y="' + (H - 6) + '" text-anchor="middle" fill="#928EA0" font-family="Source Code Pro, monospace" font-size="11">' + escapeHtml(d.time) + '</text>';
        });

        if (series.length >= 2) {
          const medPoints = series.map(function (d, i) { return xFor(i) + ',' + yFor(d.med); });
          const areaPath = 'M ' + xFor(0) + ',' + (padT + plotH) + ' L ' + medPoints.join(' L ') + ' L ' + xFor(series.length - 1) + ',' + (padT + plotH) + ' Z';
          html += '<path d="' + areaPath + '" fill="url(#medAreaGrad)"/>';
          html += '<polyline fill="none" stroke="#8F7FFF" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="' + medPoints.join(' ') + '"/>';

          const p95Points = series.map(function (d, i) { return xFor(i) + ',' + yFor(d.p95); });
          html += '<polyline fill="none" stroke="#22C55E" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="' + p95Points.join(' ') + '"/>';
        }

        series.forEach(function (d, i) {
          const cx = xFor(i);
          html += '<g class="latency-point cursor-pointer" data-idx="' + i + '">' +
            '<circle cx="' + cx + '" cy="' + yFor(d.med) + '" r="3.5" fill="#8F7FFF"/>' +
            '<circle cx="' + cx + '" cy="' + yFor(d.p95) + '" r="3" fill="#22C55E"/>' +
            '<rect x="' + (cx - 18) + '" y="' + padT + '" width="36" height="' + plotH + '" fill="transparent"/>' +
          '</g>';
        });

        svg.innerHTML = html;

        svg.querySelectorAll('.latency-point').forEach(function (g) {
          g.addEventListener('mouseenter', function () {
            const idx = Number(g.getAttribute('data-idx'));
            const pt = series[idx];
            if (!pt) return;
            tTime.textContent = pt.time;
            tMed.textContent = 'Median: ' + pt.med + ' ms';
            tP95.textContent = 'p95: ' + pt.p95 + ' ms';
            tooltip.hidden = false;
            const leftPct = (xFor(idx) / W) * 100;
            tooltip.style.left = 'min(calc(' + leftPct + '% - 40px), calc(100% - 170px))';
            tooltip.style.top = '12px';
          });
          g.addEventListener('mouseleave', function () {
            tooltip.hidden = true;
          });
        });
      }

      function renderProbes(probes) {
        const tbody = document.getElementById('probes-tbody');
        if (!probes || probes.length === 0) {
          tbody.innerHTML = '<tr><td colspan="5" class="py-gutter-xl px-gutter-md text-center"><span class="font-body text-body-sm text-on-surface-variant">No probes recorded yet.</span></td></tr>';
          return;
        }
        tbody.innerHTML = probes.map(function (p) {
          return '<tr class="transition-colors duration-state-change ease-state-change hover:bg-surface-container">' +
            '<td class="py-gutter-sm px-gutter-md"><span data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface tabular-nums">' + escapeHtml(p.ts) + '</span></td>' +
            '<td class="py-gutter-sm px-gutter-md"><span data-design-text-token="mono-sm" class="font-mono text-mono-sm text-primary">' + escapeHtml(p.endpoint) + '</span></td>' +
            '<td class="py-gutter-sm px-gutter-md">' +
              '<span data-component-id="badge-success" data-component-type="badge" data-component-variant="success" role="status" class="inline-flex items-center gap-gutter-xs rounded-full bg-success-container text-on-success-container px-gutter-sm py-gutter-xs">' +
                '<span class="w-2 h-2 rounded-full bg-success" aria-hidden="true"></span>' +
                '<span data-design-text-token="label-sm" class="font-label text-label-sm tabular-nums">' + escapeHtml(p.code) + '</span>' +
              '</span>' +
            '</td>' +
            '<td class="py-gutter-sm px-gutter-md"><span data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface-variant tabular-nums">' + escapeHtml(p.latencyMs + ' ms') + '</span></td>' +
            '<td class="py-gutter-sm px-gutter-md text-right"><span data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface-variant">' + escapeHtml(p.region) + '</span></td>' +
          '</tr>';
        }).join('');
      }

      async function loadHealth() {
        try {
          const authToken = new URLSearchParams(window.location.search).get('token') || '';
          const fetchOpts = authToken
            ? { headers: { Authorization: 'Bearer ' + authToken } }
            : {};
          const res = await fetch('/health/data', fetchOpts);
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const data = await res.json();
          currentData = data;
          renderHeaderAndKpis(data.payload, data.telemetry);
          renderDependencies(data.payload);
          renderLatency();
          document.getElementById('health-json').innerHTML = '<code>' + highlightJson(data.payload) + '</code>';
          renderProbes(data.telemetry.probes);

          const now = new Date();
          const hh = String(now.getHours()).padStart(2, '0');
          const mm = String(now.getMinutes()).padStart(2, '0');
          const ss = String(now.getSeconds()).padStart(2, '0');
          document.getElementById('last-checked-time').textContent = hh + ':' + mm + ':' + ss;
        } catch (err) {
          const badge = document.getElementById('overall-badge');
          const badgeDot = document.getElementById('overall-badge-dot');
          const badgeText = document.getElementById('overall-badge-text');
          badge.className = 'inline-flex items-center gap-gutter-xs rounded-full bg-error-container text-on-error-container px-gutter-sm py-gutter-xs';
          badgeDot.className = 'w-2 h-2 rounded-full bg-error';
          badgeText.textContent = 'ERROR';
          document.getElementById('health-json').innerHTML = '<code>' + escapeHtml(String(err.message || err)) + '</code>';
        }
      }

      document.querySelectorAll('.range-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          activeRange = btn.getAttribute('data-range');
          document.getElementById('latency-title').textContent = 'Response Latency (' + activeRange + ')';
          document.querySelectorAll('.range-btn').forEach(function (b) {
            const active = b.getAttribute('data-range') === activeRange;
            b.setAttribute('aria-pressed', active ? 'true' : 'false');
            b.className = active
              ? 'range-btn rounded-sm px-gutter-sm py-gutter-xs font-label text-label-md bg-primary text-on-primary transition-colors duration-state-change ease-state-change'
              : 'range-btn rounded-sm px-gutter-sm py-gutter-xs font-label text-label-md text-on-surface-variant transition-colors duration-state-change ease-state-change hover:text-on-surface hover:bg-surface-container';
          });
          renderLatency();
        });
      });

      let copyResetTimer = null;
      document.getElementById('copy-json-btn').addEventListener('click', function () {
        const raw = rawJsonText || document.getElementById('health-json').textContent;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(raw).catch(function () {});
        } else {
          try {
            const ta = document.createElement('textarea');
            ta.value = raw;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
          } catch (_e) {}
        }
        const lbl = document.getElementById('copy-json-label');
        lbl.textContent = 'Copied';
        if (copyResetTimer) clearTimeout(copyResetTimer);
        copyResetTimer = setTimeout(function () { lbl.textContent = 'Copy JSON'; }, 1500);
      });

      document.getElementById('refresh-btn').addEventListener('click', function () {
        loadHealth();
      });

      loadHealth();
      setInterval(loadHealth, 30000);
    })();
  </script>
</body></html>`;
}
