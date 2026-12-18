import Fastify, { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import {
    AUTH_RATE_LIMIT_FAIL_PREFIX,
    AUTH_RATE_LIMIT_LOCK_PREFIX,
    MAX_IN_MEMORY_RATE_LIMIT_ENTRIES,
    checkAuthRateLimit,
    clearAuthFailures,
    getAuthRateLimitConfig,
    normalizeRateLimitIp,
    recordAuthFailure,
    resetAuthRateLimiterForTests,
} from '../rateLimiter';
import { addTrustedIp, invalidateTrustedIpCache, validateAndNormalizeIpEntry } from '../trustedIps';
import { resetTokenCacheForTests } from '../tokenManager';
import { registerHealthRoutes, resetHealthState, verifyHealthAuthToken } from '../../webhooks/health';
import { registerMetricsRoute, resetMetricsForTests } from '../../webhooks/metrics';
import {
    dashboardPlugin,
    registerDashboardApiRoutes,
    verifyDashboardToken,
} from '../../webhooks/dashboard';
import { redactSecrets } from '../../utils/redact';
import { getCommandData } from '../../commands/commandData';
import { config } from '../../config';
import * as db from '../../database/db';
import * as redisModule from '../../database/redis';

jest.mock('../../database/db', () => ({
    getConfig: jest.fn(),
    setConfig: jest.fn(),
}));

jest.mock('../../database/redis', () => ({
    isRedisConnected: jest.fn(),
    getRedis: jest.fn(),
}));

jest.mock('../../database/supabase', () => ({
    getSupabase: () => ({
        from: () => {
            const builder: any = {
                select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
                    if (opts?.head) {
                        return Promise.resolve({ count: 0, data: null, error: null });
                    }
                    return builder;
                },
                order: () => builder,
                limit: () => builder,
                then: (resolve: any, reject: any) =>
                    Promise.resolve({ data: [], error: null }).then(resolve, reject),
            };
            return builder;
        },
    }),
}));

jest.mock('../../utils/logger', () => ({
    logger: {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
    getErrorSummary: jest.fn(() => ({ low: 0, medium: 0, high: 0, critical: 0 })),
    getRecentErrors: jest.fn(() => []),
}));

const MANAGED_ENV_KEYS = [
    'AUTH_RATE_LIMIT_MAX',
    'AUTH_RATE_LIMIT_WINDOW_SEC',
    'AUTH_LOCKOUT_SEC',
    'HEALTH_TOKEN',
    'METRICS_TOKEN',
    'METRICS_BASIC_AUTH',
    'METRICS_ALLOWED_IPS',
    'METRICS_ALLOW_PUBLIC',
    'TRUST_PROXY',
    'CLOUDFLARE_PROXIED',
    'WEBHOOK_SECRET',
] as const;

describe('auth rateLimiter & security review regressions', () => {
    let savedEnv: Record<string, string | undefined>;
    let savedWebhookSecret: string;
    let memConfigStore: Map<string, string>;
    let redisConnected: boolean;
    let redisData: Map<string, { value: string; expiresAt: number }>;
    let mockRedis: {
        ttl: jest.Mock;
        get: jest.Mock;
        incr: jest.Mock;
        expire: jest.Mock;
        set: jest.Mock;
        del: jest.Mock;
    };

    beforeEach(() => {
        jest.clearAllMocks();
        savedEnv = {};
        for (const key of MANAGED_ENV_KEYS) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }
        savedWebhookSecret = config.webhookSecret;
        config.webhookSecret = '';

        memConfigStore = new Map<string, string>();
        (db.getConfig as jest.Mock).mockImplementation(async (key: string) => memConfigStore.get(key) ?? null);
        (db.setConfig as jest.Mock).mockImplementation(async (key: string, val: string) => {
            memConfigStore.set(key, val);
        });

        redisConnected = false;
        redisData = new Map();

        const getValidRedisEntry = (key: string) => {
            const item = redisData.get(key);
            if (!item) return null;
            if (item.expiresAt > 0 && Date.now() >= item.expiresAt) {
                redisData.delete(key);
                return null;
            }
            return item;
        };

        mockRedis = {
            ttl: jest.fn(async (key: string) => {
                const item = getValidRedisEntry(key);
                if (!item) return -2;
                if (item.expiresAt === 0) return -1;
                return Math.max(1, Math.ceil((item.expiresAt - Date.now()) / 1000));
            }),
            get: jest.fn(async (key: string) => {
                const item = getValidRedisEntry(key);
                return item ? item.value : null;
            }),
            incr: jest.fn(async (key: string) => {
                const item = getValidRedisEntry(key);
                const next = item ? Number(item.value) + 1 : 1;
                redisData.set(key, {
                    value: String(next),
                    expiresAt: item ? item.expiresAt : 0,
                });
                return next;
            }),
            expire: jest.fn(async (key: string, seconds: number) => {
                const item = getValidRedisEntry(key);
                if (!item) return 0;
                item.expiresAt = Date.now() + seconds * 1000;
                return 1;
            }),
            set: jest.fn(async (key: string, val: string, mode?: string, ttlSec?: number) => {
                const expiresAt = mode === 'EX' && typeof ttlSec === 'number'
                    ? Date.now() + ttlSec * 1000
                    : 0;
                redisData.set(key, { value: val, expiresAt });
                return 'OK';
            }),
            del: jest.fn(async (...keys: string[]) => {
                let count = 0;
                for (const k of keys) {
                    if (redisData.delete(k)) count += 1;
                }
                return count;
            }),
        };

        (redisModule.isRedisConnected as jest.Mock).mockImplementation(() => redisConnected);
        (redisModule.getRedis as jest.Mock).mockImplementation(() => (redisConnected ? mockRedis : null));

        resetAuthRateLimiterForTests();
        invalidateTrustedIpCache();
        resetTokenCacheForTests();
        resetHealthState();
        resetMetricsForTests();
    });

    afterEach(() => {
        jest.useRealTimers();
        resetAuthRateLimiterForTests();
        invalidateTrustedIpCache();
        resetTokenCacheForTests();
        config.webhookSecret = savedWebhookSecret;
        for (const key of MANAGED_ENV_KEYS) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
    });

    describe('config & IP normalization', () => {
        it('uses defaults (10 / 300s / 900s) and ignores invalid env values', () => {
            expect(getAuthRateLimitConfig()).toEqual({
                maxFailures: 10,
                windowSec: 300,
                lockoutSec: 900,
            });

            process.env.AUTH_RATE_LIMIT_MAX = '5';
            process.env.AUTH_RATE_LIMIT_WINDOW_SEC = '60';
            process.env.AUTH_LOCKOUT_SEC = '120';
            expect(getAuthRateLimitConfig()).toEqual({
                maxFailures: 5,
                windowSec: 60,
                lockoutSec: 120,
            });

            process.env.AUTH_RATE_LIMIT_MAX = '0';
            process.env.AUTH_RATE_LIMIT_WINDOW_SEC = '-5';
            process.env.AUTH_LOCKOUT_SEC = 'abc';
            expect(getAuthRateLimitConfig()).toEqual({
                maxFailures: 10,
                windowSec: 300,
                lockoutSec: 900,
            });
        });

        it('normalizes IPv4-mapped IPv6 and canonicalizes IPv6', () => {
            expect(normalizeRateLimitIp('::ffff:203.0.113.5')).toBe('203.0.113.5');
            expect(normalizeRateLimitIp('2001:0db8:0000:0000:0000:0000:0000:0001')).toBe('2001:db8::1');
            expect(normalizeRateLimitIp('')).toBe('unknown');
        });
    });

    describe('in-memory fallback path', () => {
        it('locks out after N failures, computes Retry-After, clears on success, and expires after lockout', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

            process.env.AUTH_RATE_LIMIT_MAX = '3';
            process.env.AUTH_RATE_LIMIT_WINDOW_SEC = '60';
            process.env.AUTH_LOCKOUT_SEC = '120';

            const f1 = await recordAuthFailure('203.0.113.10');
            expect(f1).toEqual({ count: 1, lockedOut: false, retryAfterSec: 0 });

            // Equivalent IPv4-mapped IPv6 shares the same counter
            const f2 = await recordAuthFailure('::ffff:203.0.113.10');
            expect(f2).toEqual({ count: 2, lockedOut: false, retryAfterSec: 0 });

            const preCheck = await checkAuthRateLimit('203.0.113.10');
            expect(preCheck).toEqual({
                allowed: true,
                lockedOut: false,
                retryAfterSec: 0,
                remainingAttempts: 1,
            });

            // 3rd failure triggers lockout
            const f3 = await recordAuthFailure('203.0.113.10');
            expect(f3).toEqual({ count: 3, lockedOut: true, retryAfterSec: 120 });

            jest.advanceTimersByTime(15_000);
            const lockedCheck = await checkAuthRateLimit('203.0.113.10');
            expect(lockedCheck).toEqual({
                allowed: false,
                lockedOut: true,
                retryAfterSec: 105,
                remainingAttempts: 0,
            });

            // After lockout expires, IP is allowed again
            jest.advanceTimersByTime(106_000);
            const unlockedCheck = await checkAuthRateLimit('203.0.113.10');
            expect(unlockedCheck.allowed).toBe(true);
            expect(unlockedCheck.lockedOut).toBe(false);

            // Failure followed by clearAuthFailures resets counter
            await recordAuthFailure('203.0.113.10');
            await clearAuthFailures('203.0.113.10');
            const afterClear = await checkAuthRateLimit('203.0.113.10');
            expect(afterClear.remainingAttempts).toBe(3);
        });

        it('bounds in-memory storage under distinct IP floods', async () => {
            process.env.AUTH_RATE_LIMIT_MAX = '5';
            for (let i = 0; i < MAX_IN_MEMORY_RATE_LIMIT_ENTRIES + 50; i++) {
                const b3 = Math.floor(i / 256) % 256;
                const b4 = i % 256;
                await recordAuthFailure(`198.51.${b3}.${b4}`);
            }
            // Most recent IP is still tracked
            const recent = await checkAuthRateLimit(
                `198.51.${Math.floor((MAX_IN_MEMORY_RATE_LIMIT_ENTRIES + 49) / 256) % 256}.${(MAX_IN_MEMORY_RATE_LIMIT_ENTRIES + 49) % 256}`
            );
            expect(recent.remainingAttempts).toBe(4);
        });
    });

    describe('Redis-backed path', () => {
        beforeEach(() => {
            redisConnected = true;
        });

        it('tracks failures in Redis, triggers lockout, returns Retry-After, and clears keys on success', async () => {
            process.env.AUTH_RATE_LIMIT_MAX = '3';
            process.env.AUTH_RATE_LIMIT_WINDOW_SEC = '300';
            process.env.AUTH_LOCKOUT_SEC = '600';

            const ip = '198.51.100.77';
            expect(await recordAuthFailure(ip)).toEqual({ count: 1, lockedOut: false, retryAfterSec: 0 });
            expect(mockRedis.incr).toHaveBeenCalledWith(`${AUTH_RATE_LIMIT_FAIL_PREFIX}${ip}`);
            expect(mockRedis.expire).toHaveBeenCalledWith(`${AUTH_RATE_LIMIT_FAIL_PREFIX}${ip}`, 300);

            expect(await recordAuthFailure(ip)).toEqual({ count: 2, lockedOut: false, retryAfterSec: 0 });

            const midStatus = await checkAuthRateLimit(ip);
            expect(midStatus).toEqual({
                allowed: true,
                lockedOut: false,
                retryAfterSec: 0,
                remainingAttempts: 1,
            });

            const lockResult = await recordAuthFailure(ip);
            expect(lockResult).toEqual({ count: 3, lockedOut: true, retryAfterSec: 600 });
            expect(mockRedis.set).toHaveBeenCalledWith(
                `${AUTH_RATE_LIMIT_LOCK_PREFIX}${ip}`,
                '1',
                'EX',
                600
            );
            expect(mockRedis.del).toHaveBeenCalledWith(`${AUTH_RATE_LIMIT_FAIL_PREFIX}${ip}`);

            const blockedStatus = await checkAuthRateLimit(ip);
            expect(blockedStatus.allowed).toBe(false);
            expect(blockedStatus.lockedOut).toBe(true);
            expect(blockedStatus.retryAfterSec).toBeGreaterThan(0);
            expect(blockedStatus.retryAfterSec).toBeLessThanOrEqual(600);

            await clearAuthFailures(ip);
            expect(mockRedis.del).toHaveBeenCalledWith(
                `${AUTH_RATE_LIMIT_FAIL_PREFIX}${ip}`,
                `${AUTH_RATE_LIMIT_LOCK_PREFIX}${ip}`
            );
            const afterClear = await checkAuthRateLimit(ip);
            expect(afterClear.allowed).toBe(true);
        });

        it('falls back cleanly to in-memory store if Redis throws mid-request', async () => {
            process.env.AUTH_RATE_LIMIT_MAX = '2';
            mockRedis.ttl.mockRejectedValue(new Error('Redis ECONNRESET'));
            mockRedis.incr.mockRejectedValue(new Error('Redis ECONNRESET'));

            const r1 = await recordAuthFailure('192.0.2.5');
            expect(r1).toEqual({ count: 1, lockedOut: false, retryAfterSec: 0 });

            const r2 = await recordAuthFailure('192.0.2.5');
            expect(r2).toEqual({ count: 2, lockedOut: true, retryAfterSec: 900 });

            const check = await checkAuthRateLimit('192.0.2.5');
            expect(check.allowed).toBe(false);
            expect(check.lockedOut).toBe(true);
        });
    });

    describe('Fastify endpoint integration (401/403 -> 429 + Retry-After, trusted IPs, public probes)', () => {
        let app: FastifyInstance;

        beforeEach(async () => {
            process.env.AUTH_RATE_LIMIT_MAX = '3';
            process.env.AUTH_RATE_LIMIT_WINDOW_SEC = '300';
            process.env.AUTH_LOCKOUT_SEC = '450';
            process.env.HEALTH_TOKEN = 'health-valid-secret';
            process.env.METRICS_TOKEN = 'metrics-valid-secret';
            config.webhookSecret = 'jwt-valid-secret';

            app = Fastify({ logger: false });
            registerHealthRoutes(app, {
                getDiscordState: async () => ({ status: 'connected', latencyMs: 10, detail: 'ok' }),
                checkDatabase: async () => ({ connected: true, configured: true, latencyMs: 5 }),
                checkPatreon: async () => ({ status: 'ok', latency_ms: 20, detail: 'ok' }),
                checkRedis: async () => ({ status: 'ok', latency_ms: 2, detail: 'ok' }),
            });
            registerMetricsRoute(app, {
                getDiagnosticCounters: () => ({
                    lastWebhookTimestamp: null,
                    webhookSuccessCount: 0,
                    webhookFailCount: 0,
                    tierDetectionSuccess: 0,
                    tierDetectionFail: 0,
                }),
                isRedisConnected: () => false,
                getWebhookQueue: () => null,
            });
            await app.register(dashboardPlugin, { prefix: '/dashboard' });
            registerDashboardApiRoutes(app);
            await app.ready();
        });

        afterEach(async () => {
            await app.close();
        });

        it('rejects unauthenticated requests on all protected endpoints while keeping / and /health minimal', async () => {
            const rootRes = await app.inject({ method: 'GET', url: '/' });
            expect(rootRes.statusCode).toBe(200);
            expect(rootRes.json()).toEqual({ status: 'ok' });

            const healthRes = await app.inject({ method: 'GET', url: '/health' });
            expect(healthRes.statusCode).toBe(200);
            expect(healthRes.json()).toEqual({ status: 'ok' });

            for (const url of [
                '/health/details',
                '/health/data',
                '/metrics',
                '/dashboard',
                '/dashboard/data/overview',
                '/api/dashboard/overview',
            ]) {
                const res = await app.inject({
                    method: 'GET',
                    url,
                    remoteAddress: '198.51.100.1',
                });
                expect([401, 403]).toContain(res.statusCode);
                resetAuthRateLimiterForTests();
            }
        });

        it('locks out /health/details and /health/data with 429 + Retry-After after N failures', async () => {
            const attackerIp = '203.0.113.50';
            for (let i = 0; i < 3; i++) {
                const res = await app.inject({
                    method: 'GET',
                    url: '/health/data',
                    remoteAddress: attackerIp,
                    headers: { authorization: 'Bearer wrong' },
                });
                expect(res.statusCode).toBe(401);
            }

            // Subsequent JSON request gets 429 immediately even with a valid token during lockout
            const lockedJson = await app.inject({
                method: 'GET',
                url: '/health/data',
                remoteAddress: attackerIp,
                headers: { authorization: 'Bearer health-valid-secret' },
            });
            expect(lockedJson.statusCode).toBe(429);
            expect(Number(lockedJson.headers['retry-after'])).toBeGreaterThan(0);
            expect(lockedJson.json().error).toBe('Too Many Requests');

            // Subsequent HTML request on /health/details gets 429 HTML + Retry-After
            const lockedHtml = await app.inject({
                method: 'GET',
                url: '/health/details',
                remoteAddress: attackerIp,
                headers: { accept: 'text/html' },
            });
            expect(lockedHtml.statusCode).toBe(429);
            expect(Number(lockedHtml.headers['retry-after'])).toBeGreaterThan(0);
            expect(lockedHtml.headers['content-type']).toContain('text/html');
            expect(lockedHtml.body).toContain('Too Many Requests');

            // Public / and /health remain accessible for uptime probes
            const probeRes = await app.inject({
                method: 'GET',
                url: '/health',
                remoteAddress: attackerIp,
            });
            expect(probeRes.statusCode).toBe(200);
            expect(probeRes.json()).toEqual({ status: 'ok' });
        });

        it('allows explicitly trusted IPs on /health/* and /metrics without triggering 429', async () => {
            const trustedIp = '198.51.100.88';
            await addTrustedIp(trustedIp, { actorId: 'admin-1', actorTag: 'Admin#0001' });

            // Even if failures were recorded earlier, an explicitly trusted IP works cleanly
            for (let i = 0; i < 5; i++) {
                await recordAuthFailure(trustedIp);
            }

            const healthRes = await app.inject({
                method: 'GET',
                url: '/health/data',
                remoteAddress: trustedIp,
            });
            expect(healthRes.statusCode).toBe(200);

            const metricsRes = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: trustedIp,
            });
            expect(metricsRes.statusCode).toBe(200);
        });

        it('locks out /metrics after N failures and clears counter on valid auth', async () => {
            const ip1 = '203.0.113.60';
            for (let i = 0; i < 2; i++) {
                const bad = await app.inject({
                    method: 'GET',
                    url: '/metrics',
                    remoteAddress: ip1,
                    headers: { authorization: 'Bearer wrong' },
                });
                expect(bad.statusCode).toBe(401);
            }

            // Valid auth clears counter before lockout
            const good = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: ip1,
                headers: { authorization: 'Bearer metrics-valid-secret' },
            });
            expect(good.statusCode).toBe(200);

            // Needs full 3 fresh failures to trigger lockout
            for (let i = 0; i < 3; i++) {
                const bad = await app.inject({
                    method: 'GET',
                    url: '/metrics',
                    remoteAddress: ip1,
                    headers: { authorization: 'Bearer wrong' },
                });
                expect(bad.statusCode).toBe(401);
            }

            const locked = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: ip1,
            });
            expect(locked.statusCode).toBe(429);
            expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
            expect(locked.json().error).toBe('Too Many Requests');
        });

        it('locks out /dashboard* and /api/dashboard/overview after N failures and never leaks JWT in HTML', async () => {
            const validJwt = jwt.sign({ sub: 'admin-1', type: 'dashboard' }, 'jwt-valid-secret', {
                expiresIn: '1h',
            });

            // Verify GET /dashboard does not embed the raw token in HTML response body
            const dashOk = await app.inject({
                method: 'GET',
                url: `/dashboard?token=${validJwt}`,
                remoteAddress: '198.51.100.12',
            });
            expect(dashOk.statusCode).toBe(200);
            expect(dashOk.headers['cache-control']).toBe('no-store');
            expect(dashOk.body).not.toContain(validJwt);

            const attackerIp = '203.0.113.70';
            for (let i = 0; i < 3; i++) {
                const fail = await app.inject({
                    method: 'GET',
                    url: '/api/dashboard/overview',
                    remoteAddress: attackerIp,
                    headers: { authorization: 'Bearer bad.jwt.token' },
                });
                expect(fail.statusCode).toBe(401);
            }

            const lockedApi = await app.inject({
                method: 'GET',
                url: '/api/dashboard/overview',
                remoteAddress: attackerIp,
                headers: { authorization: `Bearer ${validJwt}` },
            });
            expect(lockedApi.statusCode).toBe(429);
            expect(Number(lockedApi.headers['retry-after'])).toBeGreaterThan(0);
            expect(lockedApi.json().error).toBe('Too Many Requests');

            const lockedDashData = await app.inject({
                method: 'GET',
                url: '/dashboard/data/overview',
                remoteAddress: attackerIp,
            });
            expect(lockedDashData.statusCode).toBe(429);
            expect(lockedDashData.json().error).toBe('Too Many Requests');

            const lockedDashHtml = await app.inject({
                method: 'GET',
                url: '/dashboard',
                remoteAddress: attackerIp,
            });
            expect(lockedDashHtml.statusCode).toBe(429);
            expect(lockedDashHtml.headers['content-type']).toContain('text/html');
            expect(lockedDashHtml.body).toContain('Too Many Requests');
        });
    });

    describe('security audit hardening checks', () => {
        it('redacts JWTs, URL userinfo, and env-style secret assignments', () => {
            const sampleJwt = jwt.sign({ sub: 'admin-1', type: 'dashboard' }, 'secret-key');
            const out = redactSecrets(
                `leak jwt=${sampleJwt} raw ${sampleJwt} url=https://admin:s3cr3t@metrics.internal/metrics HEALTH_TOKEN=abc123`
            );
            expect(out).not.toContain(sampleJwt);
            expect(out).not.toContain('s3cr3t');
            expect(out).not.toContain('abc123');
            expect(out).toContain('https://[REDACTED]:[REDACTED]@metrics.internal/metrics');
        });

        it('rejects IPv4-mapped IPv6 CIDRs with prefix < 96', () => {
            const badMapped = validateAndNormalizeIpEntry('::ffff:10.0.0.0/80');
            expect(badMapped.valid).toBe(false);
        });

        it('rejects alg=none JWTs on health and dashboard verifiers', () => {
            config.webhookSecret = 'secret-123';
            const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
            const payload = Buffer.from(JSON.stringify({ sub: 'attacker', type: 'dashboard' })).toString('base64url');
            const unsignedJwt = `${header}.${payload}.`;

            expect(verifyDashboardToken(unsignedJwt)).toBeNull();
            expect(verifyHealthAuthToken(unsignedJwt)).toBe(false);
        });

        it('enforces default_member_permissions=0 and dm_permission=false on /admin, /token, and /trustedip', () => {
            const commands = getCommandData() as Array<Record<string, any>>;
            for (const name of ['admin', 'token', 'trustedip']) {
                const cmd = commands.find((c) => c.name === name);
                expect(cmd).toBeDefined();
                expect(cmd?.default_member_permissions).toBe('0');
                expect(cmd?.dm_permission).toBe(false);
            }
        });
    });
});
