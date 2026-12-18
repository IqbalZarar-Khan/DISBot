import Fastify, { FastifyInstance } from 'fastify';
import * as db from '../../database/db';
import {
    MetricsDependencies,
    WEBHOOK_DURATION_BUCKETS,
    formatPrometheusMetrics,
    getMetricsSnapshot,
    observeWebhookProcessingDuration,
    registerMetricsRoute,
    resetMetricsForTests,
} from '../metrics';
import { addTrustedIp, getFastifyTrustProxyConfig, invalidateTrustedIpCache, removeTrustedIp } from '../../auth/trustedIps';
import { generateApiToken, resetTokenCacheForTests, revokeApiToken } from '../../auth/tokenManager';
import {
    recordDiscordApiError,
    recordDiscordRateLimit,
    safeChannelSend,
    sendChannelWithRetry,
} from '../../utils/errorHandler';
import { routeWebhookEvent } from '../router';

jest.mock('../../database/db', () => ({
    getConfig: jest.fn(),
    setConfig: jest.fn(),
}));

jest.mock('../../database/redis', () => ({
    isRedisConnected: jest.fn(() => false),
    getRedis: jest.fn(() => null),
}));

jest.mock('../../database/webhookCache', () => ({
    markWebhookProcessed: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../commands/admin/status', () => ({
    getDiagnosticCounters: jest.fn(() => ({
        lastWebhookTimestamp: 1700000000000,
        webhookSuccessCount: 42,
        webhookFailCount: 3,
        tierDetectionSuccess: 15,
        tierDetectionFail: 2,
    })),
    recordWebhook: jest.fn(),
}));

jest.mock('../handlers/members-delete', () => ({
    handleMembersDelete: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../handlers/posts-delete', () => ({
    handlePostsDelete: jest.fn().mockRejectedValue(new Error('Simulated handler failure')),
}));

const MANAGED_ENV_KEYS = [
    'METRICS_TOKEN',
    'METRICS_BASIC_AUTH',
    'METRICS_ALLOWED_IPS',
    'METRICS_ALLOW_PUBLIC',
    'TRUST_PROXY',
    'CLOUDFLARE_PROXIED',
] as const;

describe('Prometheus /metrics endpoint & instrumentation', () => {
    let app: FastifyInstance;
    let savedEnv: Record<string, string | undefined>;
    let deps: MetricsDependencies;
    let memStore: Map<string, string>;

    beforeEach(async () => {
        savedEnv = {};
        for (const key of MANAGED_ENV_KEYS) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }

        memStore = new Map<string, string>();
        (db.getConfig as jest.Mock).mockImplementation(async (key: string) => memStore.get(key) ?? null);
        (db.setConfig as jest.Mock).mockImplementation(async (key: string, value: string) => {
            memStore.set(key, value);
        });
        invalidateTrustedIpCache();
        resetTokenCacheForTests();
        resetMetricsForTests();

        deps = {
            getDiagnosticCounters: () => ({
                lastWebhookTimestamp: 1700000123000,
                webhookSuccessCount: 100,
                webhookFailCount: 5,
                tierDetectionSuccess: 30,
                tierDetectionFail: 1,
            }),
            isRedisConnected: () => true,
            getWebhookQueue: () => ({
                getJobCounts: async () => ({
                    waiting: 2,
                    active: 1,
                    delayed: 0,
                    failed: 4,
                }),
            } as any),
        };

        app = Fastify({ logger: false });
        registerMetricsRoute(app, deps);
        await app.ready();
    });

    afterEach(async () => {
        await app.close();
        invalidateTrustedIpCache();
        resetTokenCacheForTests();
        for (const key of MANAGED_ENV_KEYS) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
    });

    describe('/metrics authentication & IP allowlisting', () => {
        it('allows loopback IPs by default and blocks external IPs with 403', async () => {
            for (const loopbackIp of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
                const okRes = await app.inject({
                    method: 'GET',
                    url: '/metrics',
                    remoteAddress: loopbackIp,
                });
                expect(okRes.statusCode).toBe(200);
                expect(okRes.headers['content-type']).toContain('text/plain');
            }

            const blockedRes = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
            });
            expect(blockedRes.statusCode).toBe(403);
            expect(blockedRes.json()).toEqual({ error: 'Forbidden' });
        });

        it('allows external IPs when METRICS_ALLOW_PUBLIC=true and no auth is set', async () => {
            process.env.METRICS_ALLOW_PUBLIC = 'true';

            const res = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
            });
            expect(res.statusCode).toBe(200);
        });

        it('enforces METRICS_ALLOWED_IPS allowlist when configured', async () => {
            process.env.METRICS_ALLOWED_IPS = '10.0.0.5, 192.168.1.10';

            const allowed1 = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '10.0.0.5',
            });
            expect(allowed1.statusCode).toBe(200);

            const allowedMapped = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '::ffff:192.168.1.10',
            });
            expect(allowedMapped.statusCode).toBe(200);

            const blockedLoopback = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '127.0.0.1',
            });
            expect(blockedLoopback.statusCode).toBe(403);

            const blockedExternal = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
            });
            expect(blockedExternal.statusCode).toBe(403);
        });

        it('enforces METRICS_TOKEN via Bearer header and ?token= query param', async () => {
            process.env.METRICS_TOKEN = 'super-secret-prom-token';

            const unauth = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '127.0.0.1',
            });
            expect(unauth.statusCode).toBe(401);

            const wrongToken = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
                headers: { authorization: 'Bearer wrong-token' },
            });
            expect(wrongToken.statusCode).toBe(401);

            const bearerOk = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
                headers: { authorization: 'Bearer super-secret-prom-token' },
            });
            expect(bearerOk.statusCode).toBe(200);

            const queryOk = await app.inject({
                method: 'GET',
                url: '/metrics?token=super-secret-prom-token',
                remoteAddress: '203.0.113.42',
            });
            expect(queryOk.statusCode).toBe(200);
        });

        it('enforces METRICS_BASIC_AUTH with timing-safe comparison', async () => {
            process.env.METRICS_BASIC_AUTH = 'prometheus:s3cr3t:with:colons';

            const noAuth = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
            });
            expect(noAuth.statusCode).toBe(401);
            expect(noAuth.headers['www-authenticate']).toContain('Basic');

            const wrongCreds = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
                headers: {
                    authorization: `Basic ${Buffer.from('prometheus:wrong').toString('base64')}`,
                },
            });
            expect(wrongCreds.statusCode).toBe(401);

            const validCreds = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
                headers: {
                    authorization: `Basic ${Buffer.from('prometheus:s3cr3t:with:colons').toString('base64')}`,
                },
            });
            expect(validCreds.statusCode).toBe(200);
        });

        it('fails closed if METRICS_BASIC_AUTH is malformed (missing colon)', async () => {
            process.env.METRICS_BASIC_AUTH = 'malformed_no_colon';

            const res = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '127.0.0.1',
                headers: {
                    authorization: `Basic ${Buffer.from('malformed_no_colon:').toString('base64')}`,
                },
            });
            expect(res.statusCode).toBe(401);
        });

        it('accepts either METRICS_TOKEN or METRICS_BASIC_AUTH when both are configured', async () => {
            process.env.METRICS_TOKEN = 'tok-123';
            process.env.METRICS_BASIC_AUTH = 'user:pass';

            const bearerRes = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
                headers: { authorization: 'Bearer tok-123' },
            });
            expect(bearerRes.statusCode).toBe(200);

            const basicRes = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
                headers: {
                    authorization: `Basic ${Buffer.from('user:pass').toString('base64')}`,
                },
            });
            expect(basicRes.statusCode).toBe(200);
        });

        it('requires both IP allowlist and auth when METRICS_ALLOWED_IPS and METRICS_TOKEN are both set', async () => {
            process.env.METRICS_ALLOWED_IPS = '10.0.0.5';
            process.env.METRICS_TOKEN = 'tok-123';

            const badIp = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
                headers: { authorization: 'Bearer tok-123' },
            });
            expect(badIp.statusCode).toBe(403);

            const goodIpNoToken = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '10.0.0.5',
            });
            expect(goodIpNoToken.statusCode).toBe(401);

            const goodBoth = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '10.0.0.5',
                headers: { authorization: 'Bearer tok-123' },
            });
            expect(goodBoth.statusCode).toBe(200);
        });

        it('supports CIDR ranges in METRICS_ALLOWED_IPS', async () => {
            process.env.METRICS_ALLOWED_IPS = '10.20.0.0/16';

            const inRange = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '10.20.5.9',
            });
            expect(inRange.statusCode).toBe(200);

            const mappedInRange = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '::ffff:10.20.5.9',
            });
            expect(mappedInRange.statusCode).toBe(200);

            const outOfRange = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '10.21.0.1',
            });
            expect(outOfRange.statusCode).toBe(403);
        });

        it('authorizes dynamic /trustedip entries immediately and revokes on removal', async () => {
            await addTrustedIp('198.51.100.0/24', { actorId: 'admin-1', actorTag: 'Admin#0001' });

            const trustedRes = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '198.51.100.42',
            });
            expect(trustedRes.statusCode).toBe(200);

            await removeTrustedIp('198.51.100.0/24', { actorId: 'admin-1', actorTag: 'Admin#0001' });

            const removedRes = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '198.51.100.42',
            });
            expect(removedRes.statusCode).toBe(403);
        });

        it('enforces bot-generated metrics API token (including on loopback) and restores fallback on revoke', async () => {
            const generated = await generateApiToken('metrics', 'admin-1');

            const loopbackNoToken = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '127.0.0.1',
            });
            expect(loopbackNoToken.statusCode).toBe(401);

            const loopbackWrongToken = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '127.0.0.1',
                headers: { authorization: 'Bearer wrong-token' },
            });
            expect(loopbackWrongToken.statusCode).toBe(401);

            const externalValidBearer = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
                headers: { authorization: `Bearer ${generated.token}` },
            });
            expect(externalValidBearer.statusCode).toBe(200);

            const externalValidQuery = await app.inject({
                method: 'GET',
                url: `/metrics?token=${generated.token}`,
                remoteAddress: '203.0.113.42',
            });
            expect(externalValidQuery.statusCode).toBe(200);

            await revokeApiToken('metrics', 'admin-1');

            const externalAfterRevoke = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '203.0.113.42',
                headers: { authorization: `Bearer ${generated.token}` },
            });
            expect(externalAfterRevoke.statusCode).toBe(403);

            const loopbackFallback = await app.inject({
                method: 'GET',
                url: '/metrics',
                remoteAddress: '127.0.0.1',
            });
            expect(loopbackFallback.statusCode).toBe(200);
        });

        it('blocks X-Forwarded-For spoofing under TRUST_PROXY=loopback and honors CF-Connecting-IP only when CLOUDFLARE_PROXIED=true', async () => {
            const proxyApp = Fastify({
                logger: false,
                trustProxy: getFastifyTrustProxyConfig({ warn: false }),
            });
            registerMetricsRoute(proxyApp, deps);
            await proxyApp.ready();

            try {
                // External attacker spoofing X-Forwarded-For: 127.0.0.1 is rejected with 403
                const spoofedXff = await proxyApp.inject({
                    method: 'GET',
                    url: '/metrics',
                    remoteAddress: '203.0.113.99',
                    headers: { 'x-forwarded-for': '127.0.0.1' },
                });
                expect(spoofedXff.statusCode).toBe(403);

                // Spoofed CF-Connecting-IP is ignored while CLOUDFLARE_PROXIED is false/unset
                process.env.METRICS_ALLOWED_IPS = '198.51.100.5';
                const spoofedCf = await proxyApp.inject({
                    method: 'GET',
                    url: '/metrics',
                    remoteAddress: '203.0.113.99',
                    headers: { 'cf-connecting-ip': '198.51.100.5' },
                });
                expect(spoofedCf.statusCode).toBe(403);

                process.env.CLOUDFLARE_PROXIED = 'true';
                const validCf = await proxyApp.inject({
                    method: 'GET',
                    url: '/metrics',
                    remoteAddress: '173.245.48.1',
                    headers: { 'cf-connecting-ip': '198.51.100.5' },
                });
                expect(validCf.statusCode).toBe(200);
            } finally {
                await proxyApp.close();
            }
        });
    });

    describe('Prometheus exposition output & counter wording', () => {
        it('emits process_start_time_seconds as a constant Unix timestamp gauge', async () => {
            const res1 = await app.inject({ method: 'GET', url: '/metrics' });
            const res2 = await app.inject({ method: 'GET', url: '/metrics' });

            expect(res1.statusCode).toBe(200);
            const match1 = res1.body.match(/^process_start_time_seconds (\d+)$/m);
            const match2 = res2.body.match(/^process_start_time_seconds (\d+)$/m);
            expect(match1).not.toBeNull();
            expect(match2).not.toBeNull();

            const startSec = Number(match1![1]);
            expect(startSec).toBeGreaterThan(1_700_000_000);
            expect(startSec).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 1);
            expect(match1![1]).toBe(match2![1]);
            expect(res1.body).toContain('# TYPE process_start_time_seconds gauge');
        });

        it('documents persisted counters accurately as lifetime totals persisted across restarts', async () => {
            const body = await formatPrometheusMetrics(deps);

            expect(body).not.toContain('since last counter load');
            expect(body).toContain(
                '# HELP disbot_webhooks_success_total Lifetime total of webhooks processed successfully (persisted in database across restarts).'
            );
            expect(body).toContain(
                '# HELP disbot_webhooks_failed_total Lifetime total of webhooks whose handler threw an error (persisted in database across restarts).'
            );
            expect(body).toContain(
                '# HELP disbot_tier_detection_success_total Lifetime total of post tier detections that resolved to a mapped tier (persisted in database across restarts).'
            );
            expect(body).toContain(
                '# HELP disbot_tier_detection_failed_total Lifetime total of post tier detections that fell back or failed (persisted in database across restarts).'
            );
            expect(body).toContain('disbot_webhooks_success_total 100');
            expect(body).toContain('disbot_webhooks_failed_total 5');
            expect(body).toContain('disbot_queue_jobs{state="failed"} 4');
        });
    });

    describe('Webhook processing duration histogram', () => {
        it('records cumulative histogram buckets, _sum, and _count', async () => {
            observeWebhookProcessingDuration(0.02);
            observeWebhookProcessingDuration(1.5);

            const body = await formatPrometheusMetrics(deps);

            expect(body).toContain('# TYPE disbot_webhook_processing_duration_seconds histogram');
            for (const le of WEBHOOK_DURATION_BUCKETS) {
                const expectedCount = le >= 1.5 ? 2 : le >= 0.02 ? 1 : 0;
                expect(body).toContain(
                    `disbot_webhook_processing_duration_seconds_bucket{le="${le}"} ${expectedCount}`
                );
            }
            expect(body).toContain('disbot_webhook_processing_duration_seconds_bucket{le="+Inf"} 2');
            expect(body).toContain('disbot_webhook_processing_duration_seconds_sum 1.52');
            expect(body).toContain('disbot_webhook_processing_duration_seconds_count 2');
        });

        it('observes duration around routeWebhookEvent for both success and error paths', async () => {
            await routeWebhookEvent('members:delete', { data: { id: 'm1' } }, 1);
            await expect(
                routeWebhookEvent('posts:delete', { data: { id: 'p1' } }, 2)
            ).rejects.toThrow('Simulated handler failure');

            const snapshot = getMetricsSnapshot();
            expect(snapshot.webhookDurationCount).toBe(2);
            expect(snapshot.webhookDurationSum).toBeGreaterThanOrEqual(0);
            expect(snapshot.webhookDurationBuckets[snapshot.webhookDurationBuckets.length - 1]).toBe(2);
        });
    });

    describe('Discord API error & rate-limit counters', () => {
        it('increments disbot_discord_api_errors_total on Discord REST errors in sendChannelWithRetry', async () => {
            const permErr = Object.assign(new Error('Missing Permissions'), { code: 50013 });
            const mockChannel = { send: jest.fn().mockRejectedValue(permErr) };

            await expect(sendChannelWithRetry(mockChannel, { content: 'hi' }, 3, 'test')).rejects.toThrow(
                'Missing Permissions'
            );

            const body = await formatPrometheusMetrics(deps);
            expect(body).toContain('disbot_discord_api_errors_total 1');
            expect(body).toContain('disbot_discord_rate_limits_total 0');
        });

        it('increments disbot_discord_rate_limits_total on HTTP 429 errors in sendChannelWithRetry', async () => {
            const rateLimitErr = Object.assign(new Error('Too Many Requests'), { status: 429 });
            const mockChannel = { send: jest.fn().mockRejectedValue(rateLimitErr) };

            await expect(sendChannelWithRetry(mockChannel, { content: 'hi' }, 3, 'test')).rejects.toThrow(
                'Too Many Requests'
            );

            const body = await formatPrometheusMetrics(deps);
            expect(body).toContain('disbot_discord_rate_limits_total 1');
            expect(body).toContain('disbot_discord_api_errors_total 1');
        });

        it('records fetch errors in safeChannelSend without double-counting sendChannelWithRetry errors', async () => {
            const fetchErr = Object.assign(new Error('Unknown Channel'), { code: 10003 });
            const mockClient = {
                channels: {
                    fetch: jest.fn().mockRejectedValue(fetchErr),
                },
            } as any;

            const ok = await safeChannelSend(mockClient, 'chan-1', { content: 'hi' });
            expect(ok).toBe(false);
            expect(getMetricsSnapshot().discordApiErrorsTotal).toBe(1);

            const rateLimitSendErr = Object.assign(new Error('Rate limit hit'), { status: 429 });
            const mockClient2 = {
                channels: {
                    fetch: jest.fn().mockResolvedValue({
                        isTextBased: () => true,
                        send: jest.fn().mockRejectedValue(rateLimitSendErr),
                    }),
                },
            } as any;

            const ok2 = await safeChannelSend(mockClient2, 'chan-2', { content: 'hi' });
            expect(ok2).toBe(false);
            expect(getMetricsSnapshot().discordApiErrorsTotal).toBe(2);
            expect(getMetricsSnapshot().discordRateLimitsTotal).toBe(1);
        });

        it('exposes standalone helper functions for REST hooks', async () => {
            recordDiscordApiError();
            recordDiscordRateLimit(2);

            const body = await formatPrometheusMetrics(deps);
            expect(body).toContain('disbot_discord_api_errors_total 1');
            expect(body).toContain('disbot_discord_rate_limits_total 2');
        });
    });
});
