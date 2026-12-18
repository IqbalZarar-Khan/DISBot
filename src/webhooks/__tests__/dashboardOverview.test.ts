import Fastify, { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';

const TEST_SECRET = 'test-dashboard-overview-secret';

let mockThrowOnDb = false;
let mockTables: Record<string, any[]> = {};

jest.mock('../../config', () => ({
    config: {
        webhookSecret: TEST_SECRET,
        tierConfig: [{ id: 'tier-gold', name: 'Gold', rank: 75 }],
        supabaseUrl: '',
        supabaseKey: '',
        patreonAccessToken: '',
        _isSetupMode: true,
    },
}));

jest.mock('../../index', () => ({
    client: {
        isReady: () => true,
        ws: { ping: 18 },
        shard: { ids: [0] },
    },
}));

jest.mock('../../database/supabase', () => ({
    getSupabase: () => ({
        from: (table: string) => {
            if (mockThrowOnDb) {
                throw new Error('Simulated DB outage');
            }
            const rows = mockTables[table] || [];
            const builder: any = {
                _rows: [...rows],
                select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
                    if (opts?.head) {
                        return Promise.resolve({ count: rows.length, data: null, error: null });
                    }
                    return builder;
                },
                order: () => builder,
                limit: (n: number) => {
                    builder._rows = builder._rows.slice(0, n);
                    return builder;
                },
                then: (resolve: any, reject: any) =>
                    Promise.resolve({ data: builder._rows, error: null }).then(resolve, reject),
            };
            return builder;
        },
    }),
}));

import {
    getDashboardOverviewData,
    DashboardOverviewDependencies,
    WEBHOOK_STALE_THRESHOLD_MS,
} from '../dashboardOverview';
import {
    dashboardPlugin,
    getDashboardHTML,
    registerDashboardApiRoutes,
} from '../dashboard';
import { resetHealthState } from '../health';
import {
    incrementDiscordApiErrors,
    incrementDiscordRateLimits,
    observeWebhookProcessingDuration,
    resetMetricsForTests,
    WEBHOOK_DURATION_BUCKETS,
} from '../metrics';
import { clearErrorLog, logger } from '../../utils/logger';

function signDashboardJwt(payload: Record<string, any> = { sub: 'admin-1', type: 'dashboard' }): string {
    return jwt.sign(payload, TEST_SECRET, { expiresIn: '1h' });
}

function makeBaseDeps(overrides: Partial<DashboardOverviewDependencies> = {}): DashboardOverviewDependencies {
    const fixedNow = 1_750_000_000_000;
    return {
        now: () => fixedNow,
        recordProbe: true,
        probeEndpoint: 'GET /dashboard/data/system',
        healthDeps: {
            getDiscordState: async () => ({
                status: 'connected',
                latencyMs: 22,
                detail: 'Shard 0 · WebSocket connected',
            }),
            checkDatabase: async () => ({
                connected: true,
                configured: true,
                latencyMs: 5,
            }),
            checkPatreon: async () => ({
                status: 'ok',
                latency_ms: 85,
                detail: 'OAuth2 · Identity API reachable',
            }),
            checkRedis: async () => ({
                status: 'ok',
                latency_ms: 2,
                detail: 'BullMQ · Redis connected',
            }),
        },
        metricsDeps: {
            getDiagnosticCounters: () => ({
                lastWebhookTimestamp: fixedNow - 10 * 60 * 1000,
                webhookSuccessCount: 95,
                webhookFailCount: 5,
                tierDetectionSuccess: 98,
                tierDetectionFail: 2,
            }),
            isRedisConnected: () => true,
            getWebhookQueue: () =>
                ({
                    getJobCounts: async () => ({
                        waiting: 3,
                        active: 1,
                        delayed: 2,
                        failed: 1,
                    }),
                } as any),
        },
        ...overrides,
    };
}

describe('getDashboardOverviewData', () => {
    beforeEach(() => {
        resetHealthState();
        resetMetricsForTests();
        clearErrorLog();
    });

    it('aggregates all /health and /metrics fields with Prometheus text parity', async () => {
        observeWebhookProcessingDuration(0.02);
        observeWebhookProcessingDuration(0.5);
        incrementDiscordApiErrors(3);
        incrementDiscordRateLimits(2);
        await logger.error('Simulated dashboard test error', new Error('Request timeout'));

        const data = await getDashboardOverviewData(makeBaseDeps());

        // Health fields
        expect(data.health.status).toBe('ok');
        expect(data.health.httpCode).toBe(200);
        expect(typeof data.health.version).toBe('string');
        expect(typeof data.health.uptime).toBe('number');
        expect(typeof data.health.uptimeSeconds).toBe('number');
        expect(typeof data.health.timestamp).toBe('string');
        expect(typeof data.health.region).toBe('string');
        expect(data.health.discord).toBe('connected');
        expect(data.health.db).toBe('connected');
        expect(data.health.checks).toEqual({
            discord_gateway: { status: 'ok', latency_ms: 22, detail: 'Shard 0 · WebSocket connected' },
            patreon_api: { status: 'ok', latency_ms: 85, detail: 'OAuth2 · Identity API reachable' },
            postgres: { status: 'ok', latency_ms: 5, detail: 'Supabase · connected' },
            redis_cache: { status: 'ok', latency_ms: 2, detail: 'BullMQ · Redis connected' },
        });
        expect(data.health.process).toEqual(
            expect.objectContaining({
                pid: expect.any(Number),
                rss: expect.any(Number),
                heapTotal: expect.any(Number),
                heapUsed: expect.any(Number),
                external: expect.any(Number),
            })
        );
        expect(data.health.system).toMatchObject({
            platform: expect.any(String),
            arch: expect.any(String),
            nodeVersion: expect.any(String),
            cpuCount: expect.any(Number),
            totalMemBytes: expect.any(Number),
            freeMemBytes: expect.any(Number),
            usedMemBytes: expect.any(Number),
        });
        expect(Array.isArray(data.health.system.loadAvg)).toBe(true);
        expect(data.health.logs.recentErrorCount).toBeGreaterThanOrEqual(1);
        expect(data.health.logs.recentErrors[0]).toEqual(
            expect.objectContaining({
                message: 'Simulated dashboard test error',
                errorMessage: 'Request timeout',
                severity: expect.any(String),
            })
        );
        expect(data.health.telemetry.passingChecks).toBe(4);
        expect(data.health.telemetry.totalChecks).toBe(4);
        expect(data.health.payload.status).toBe('ok');

        // Metrics fields
        expect(data.metrics.processStartTimeSeconds).toBeGreaterThan(0);
        expect(data.metrics.uptimeSeconds).toBeGreaterThanOrEqual(0);
        expect(data.metrics.memory).toEqual({
            rssBytes: expect.any(Number),
            heapUsedBytes: expect.any(Number),
            heapTotalBytes: expect.any(Number),
            externalBytes: expect.any(Number),
        });
        expect(data.metrics.webhooks).toEqual({
            success: 95,
            failed: 5,
            total: 100,
            successRate: 95,
        });
        expect(data.metrics.tierDetection).toEqual({
            success: 98,
            failed: 2,
            total: 100,
            fallbackPct: 2,
            fallbackAlert: false,
        });
        expect(data.metrics.lastWebhook.stale).toBe(false);
        expect(data.metrics.lastWebhook.humanReadable).toBe('10m ago');
        expect(data.metrics.redisConnected).toBe(true);
        expect(data.metrics.queueJobs).toEqual({
            available: true,
            waiting: 3,
            active: 1,
            delayed: 2,
            failed: 1,
        });
        expect(data.metrics.webhookDuration.count).toBe(2);
        expect(data.metrics.webhookDuration.sumSeconds).toBeCloseTo(0.52, 6);
        expect(data.metrics.webhookDuration.avgSeconds).toBeCloseTo(0.26, 6);
        expect(data.metrics.webhookDuration.buckets).toHaveLength(WEBHOOK_DURATION_BUCKETS.length + 1);
        expect(data.metrics.webhookDuration.buckets[data.metrics.webhookDuration.buckets.length - 1]).toEqual({
            le: '+Inf',
            count: 2,
        });
        expect(data.metrics.discordApi).toEqual({
            errorsTotal: 3,
            rateLimitsTotal: 2,
        });

        // Prometheus text parity
        const prom = data.prometheusText;
        expect(prom).toContain(`process_start_time_seconds ${data.metrics.processStartTimeSeconds}`);
        expect(prom).toContain('disbot_webhooks_success_total 95');
        expect(prom).toContain('disbot_webhooks_failed_total 5');
        expect(prom).toContain('disbot_tier_detection_success_total 98');
        expect(prom).toContain('disbot_tier_detection_failed_total 2');
        expect(prom).toContain(
            `disbot_last_webhook_timestamp_seconds ${data.metrics.lastWebhook.timestampSeconds}`
        );
        expect(prom).toContain('disbot_webhook_processing_duration_seconds_bucket{le="0.025"} 1');
        expect(prom).toContain('disbot_webhook_processing_duration_seconds_bucket{le="0.5"} 2');
        expect(prom).toContain('disbot_webhook_processing_duration_seconds_bucket{le="+Inf"} 2');
        expect(prom).toContain('disbot_webhook_processing_duration_seconds_sum 0.52');
        expect(prom).toContain('disbot_webhook_processing_duration_seconds_count 2');
        expect(prom).toContain('disbot_discord_api_errors_total 3');
        expect(prom).toContain('disbot_discord_rate_limits_total 2');
        expect(prom).toContain('disbot_redis_connected 1');
        expect(prom).toContain('disbot_queue_jobs{state="waiting"} 3');
        expect(prom).toContain('disbot_queue_jobs{state="active"} 1');
        expect(prom).toContain('disbot_queue_jobs{state="delayed"} 2');
        expect(prom).toContain('disbot_queue_jobs{state="failed"} 1');
    });

    it('calculates tierDetection fallbackPct and fallbackAlert (>5%) accurately', async () => {
        // 0 total -> 0%, no alert
        const zeroData = await getDashboardOverviewData(
            makeBaseDeps({
                metricsDeps: {
                    getDiagnosticCounters: () => ({
                        lastWebhookTimestamp: null,
                        webhookSuccessCount: 0,
                        webhookFailCount: 0,
                        tierDetectionSuccess: 0,
                        tierDetectionFail: 0,
                    }),
                    isRedisConnected: () => false,
                    getWebhookQueue: () => null,
                },
            })
        );
        expect(zeroData.metrics.tierDetection).toEqual({
            success: 0,
            failed: 0,
            total: 0,
            fallbackPct: 0,
            fallbackAlert: false,
        });

        // Exactly 5.00% -> fallbackAlert must be false (> 5%)
        const exactFive = await getDashboardOverviewData(
            makeBaseDeps({
                metricsDeps: {
                    getDiagnosticCounters: () => ({
                        lastWebhookTimestamp: 1_750_000_000_000,
                        webhookSuccessCount: 1,
                        webhookFailCount: 0,
                        tierDetectionSuccess: 95,
                        tierDetectionFail: 5,
                    }),
                    isRedisConnected: () => false,
                    getWebhookQueue: () => null,
                },
            })
        );
        expect(exactFive.metrics.tierDetection.fallbackPct).toBe(5);
        expect(exactFive.metrics.tierDetection.fallbackAlert).toBe(false);

        // Above 5% -> fallbackAlert must be true
        const overFive = await getDashboardOverviewData(
            makeBaseDeps({
                metricsDeps: {
                    getDiagnosticCounters: () => ({
                        lastWebhookTimestamp: 1_750_000_000_000,
                        webhookSuccessCount: 1,
                        webhookFailCount: 0,
                        tierDetectionSuccess: 94,
                        tierDetectionFail: 6,
                    }),
                    isRedisConnected: () => false,
                    getWebhookQueue: () => null,
                },
            })
        );
        expect(overFive.metrics.tierDetection.fallbackPct).toBe(6);
        expect(overFive.metrics.tierDetection.fallbackAlert).toBe(true);
    });

    it('marks lastWebhook stale when never received or > 6 hours old', async () => {
        const nowMs = 1_750_000_000_000;

        // Never received (null and 0)
        for (const ts of [null, 0]) {
            const neverRes = await getDashboardOverviewData(
                makeBaseDeps({
                    now: () => nowMs,
                    metricsDeps: {
                        getDiagnosticCounters: () => ({
                            lastWebhookTimestamp: ts,
                            webhookSuccessCount: 0,
                            webhookFailCount: 0,
                            tierDetectionSuccess: 0,
                            tierDetectionFail: 0,
                        }),
                        isRedisConnected: () => false,
                        getWebhookQueue: () => null,
                    },
                })
            );
            expect(neverRes.metrics.lastWebhook).toEqual({
                timestampMs: null,
                timestampSeconds: 0,
                iso: null,
                humanReadable: 'Never received',
                stale: true,
                staleReason: 'No webhooks received yet',
            });
        }

        // Exactly 6h old -> not stale (> 6 hours triggers staleness)
        const atSixHours = await getDashboardOverviewData(
            makeBaseDeps({
                now: () => nowMs,
                metricsDeps: {
                    getDiagnosticCounters: () => ({
                        lastWebhookTimestamp: nowMs - WEBHOOK_STALE_THRESHOLD_MS,
                        webhookSuccessCount: 1,
                        webhookFailCount: 0,
                        tierDetectionSuccess: 1,
                        tierDetectionFail: 0,
                    }),
                    isRedisConnected: () => false,
                    getWebhookQueue: () => null,
                },
            })
        );
        expect(atSixHours.metrics.lastWebhook.stale).toBe(false);
        expect(atSixHours.metrics.lastWebhook.staleReason).toBeNull();

        // 6h + 1ms old -> stale
        const pastSixHours = await getDashboardOverviewData(
            makeBaseDeps({
                now: () => nowMs,
                metricsDeps: {
                    getDiagnosticCounters: () => ({
                        lastWebhookTimestamp: nowMs - WEBHOOK_STALE_THRESHOLD_MS - 1,
                        webhookSuccessCount: 1,
                        webhookFailCount: 0,
                        tierDetectionSuccess: 1,
                        tierDetectionFail: 0,
                    }),
                    isRedisConnected: () => false,
                    getWebhookQueue: () => null,
                },
            })
        );
        expect(pastSixHours.metrics.lastWebhook.stale).toBe(true);
        expect(pastSixHours.metrics.lastWebhook.staleReason).toBe('Last webhook was more than 6 hours ago');
    });

    it('handles Redis disconnected and queue errors null-safely', async () => {
        const redisDown = await getDashboardOverviewData(
            makeBaseDeps({
                metricsDeps: {
                    getDiagnosticCounters: () => ({
                        lastWebhookTimestamp: null,
                        webhookSuccessCount: 0,
                        webhookFailCount: 0,
                        tierDetectionSuccess: 0,
                        tierDetectionFail: 0,
                    }),
                    isRedisConnected: () => false,
                    getWebhookQueue: () => null,
                },
            })
        );
        expect(redisDown.metrics.redisConnected).toBe(false);
        expect(redisDown.metrics.queueJobs).toEqual({
            available: false,
            waiting: null,
            active: null,
            delayed: null,
            failed: null,
        });
        expect(redisDown.prometheusText).toContain('disbot_redis_connected 0');
        expect(redisDown.prometheusText).not.toContain('disbot_queue_jobs');
    });
});

describe('dashboard routes, Bearer auth & shared overview API', () => {
    let app: FastifyInstance;

    beforeEach(async () => {
        mockThrowOnDb = false;
        mockTables = {
            tracked_members: [
                { member_id: 'm1', full_name: 'Alice', current_tier_id: 'tier-gold', joined_at: Date.now() },
            ],
            tracked_posts: [{ post_id: 'p1' }],
            tier_mappings: [{ tier_id: 'tier-gold', tier_name: 'Gold' }],
            role_mappings: [{ tier_id: 'tier-gold', tier_name: 'Gold' }],
        };

        app = Fastify({ logger: false });
        await app.register(dashboardPlugin, { prefix: '/dashboard' });
        registerDashboardApiRoutes(app);
        await app.ready();
    });

    afterEach(async () => {
        await app.close();
    });

    it('accepts both Authorization: Bearer and ?token= on /dashboard/data/overview and /dashboard/data/system', async () => {
        const token = signDashboardJwt();

        const queryOverview = await app.inject({
            method: 'GET',
            url: `/dashboard/data/overview?token=${token}`,
        });
        expect(queryOverview.statusCode).toBe(200);
        expect(queryOverview.json()).toEqual({
            totalMembers: 1,
            totalPosts: 1,
            activeTiers: 1,
            roleMappings: 1,
            recentMembers30d: 1,
            totalTiers: 1,
        });

        const bearerOverview = await app.inject({
            method: 'GET',
            url: '/dashboard/data/overview',
            headers: { authorization: `Bearer ${token}` },
        });
        expect(bearerOverview.statusCode).toBe(200);
        expect(bearerOverview.json()).toEqual(queryOverview.json());

        const bearerSystem = await app.inject({
            method: 'GET',
            url: '/dashboard/data/system',
            headers: { authorization: `Bearer ${token}` },
        });
        expect(bearerSystem.statusCode).toBe(200);
        const sysBody = bearerSystem.json();
        expect(sysBody.analyticsAvailable).toBe(true);
        expect(sysBody.totalMembers).toBe(1);
        expect(sysBody.telemetry.health.status).toBeDefined();
        expect(sysBody.telemetry.metrics.tierDetection).toBeDefined();
        expect(sysBody.telemetry.prometheusText).toContain('process_start_time_seconds');
    });

    it('rejects unauthenticated or wrong-type tokens on /dashboard/data/overview and /api/dashboard/overview', async () => {
        const badTypeToken = signDashboardJwt({ sub: 'admin-1', type: 'health' });

        const unauthOverview = await app.inject({
            method: 'GET',
            url: '/dashboard/data/overview',
        });
        expect(unauthOverview.statusCode).toBe(401);

        const wrongTypeBearer = await app.inject({
            method: 'GET',
            url: '/dashboard/data/overview',
            headers: { authorization: `Bearer ${badTypeToken}` },
        });
        expect(wrongTypeBearer.statusCode).toBe(401);

        const unauthApi = await app.inject({
            method: 'GET',
            url: '/api/dashboard/overview',
        });
        expect(unauthApi.statusCode).toBe(401);
        expect(unauthApi.json()).toEqual({ error: 'Unauthorized' });
    });

    it('/api/dashboard/overview degrades analytics DB counts gracefully while returning live telemetry', async () => {
        mockThrowOnDb = true;
        const token = signDashboardJwt();

        const res = await app.inject({
            method: 'GET',
            url: '/api/dashboard/overview',
            headers: { authorization: `Bearer ${token}` },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.analyticsAvailable).toBe(false);
        expect(body.analyticsError).toContain('Simulated DB outage');
        expect(body.telemetry).toBeDefined();
        expect(body.telemetry.health).toBeDefined();
        expect(body.telemetry.metrics).toBeDefined();
        expect(body.telemetry.prometheusText).toContain('disbot_uptime_seconds');
    });

    it('supports custom verifyFn in registerDashboardApiRoutes', async () => {
        const customApp = Fastify({ logger: false });
        registerDashboardApiRoutes(customApp, (req) => req.headers['x-custom-auth'] === 'allow');
        await customApp.ready();

        const denied = await customApp.inject({ method: 'GET', url: '/api/dashboard/overview' });
        expect(denied.statusCode).toBe(401);

        const allowed = await customApp.inject({
            method: 'GET',
            url: '/api/dashboard/overview',
            headers: { 'x-custom-auth': 'allow' },
        });
        expect(allowed.statusCode).toBe(200);
        expect(allowed.json().telemetry).toBeDefined();

        await customApp.close();
    });

    it('renders Overview, Health, and Metrics tabs and sends Bearer auth headers in frontend JS', () => {
        const html = getDashboardHTML('sample-jwt-token');
        expect(html).toContain('id="tab-btn-overview"');
        expect(html).toContain('id="tab-btn-health"');
        expect(html).toContain('id="tab-btn-metrics"');
        expect(html).toContain('id="panel-overview"');
        expect(html).toContain('id="panel-health"');
        expect(html).toContain('id="panel-metrics"');
        expect(html).toContain('id="prometheus-raw-pre"');
        expect(html).toContain('id="copy-prom-btn"');
        expect(html).toContain('id="auto-refresh-toggle"');
        expect(html).toContain("'Authorization': 'Bearer ' + TOKEN");
        expect(html).not.toContain("'?token=' + encodeURIComponent(TOKEN)");
    });
});
