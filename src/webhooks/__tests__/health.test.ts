import Fastify, { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import { config } from '../../config';
import * as db from '../../database/db';
import {
    registerHealthRoutes,
    resetHealthState,
    getRegionName,
    HealthCheckDependencies,
} from '../health';
import { addTrustedIp, invalidateTrustedIpCache, removeTrustedIp } from '../../auth/trustedIps';
import { generateApiToken, resetTokenCacheForTests, revokeApiToken } from '../../auth/tokenManager';

jest.mock('../../database/db', () => ({
    getConfig: jest.fn(),
    setConfig: jest.fn(),
}));

jest.mock('../../database/redis', () => ({
    isRedisConnected: jest.fn(() => false),
    getRedis: jest.fn(() => null),
}));

function extractInlineScripts(html: string): string[] {
    const scripts: string[] = [];
    const regex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(html)) !== null) {
        scripts.push(match[1]);
    }
    return scripts;
}

const MANAGED_ENV_KEYS = [
    'HEALTH_TOKEN',
    'METRICS_TOKEN',
    'METRICS_ALLOWED_IPS',
    'TRUST_PROXY',
    'CLOUDFLARE_PROXIED',
    'WEBHOOK_SECRET',
    'DEPLOY_REGION',
    'REGION',
    'AWS_REGION',
    'AWS_DEFAULT_REGION',
    'RAILWAY_REGION',
    'RENDER_REGION',
    'FLY_REGION',
] as const;

describe('health routes', () => {
    let app: FastifyInstance;
    let deps: HealthCheckDependencies;
    let savedEnv: Record<string, string | undefined>;
    let savedWebhookSecret: string;
    let memStore: Map<string, string>;

    beforeEach(async () => {
        savedEnv = {};
        for (const key of MANAGED_ENV_KEYS) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }
        savedWebhookSecret = config.webhookSecret;
        config.webhookSecret = '';

        memStore = new Map<string, string>();
        (db.getConfig as jest.Mock).mockImplementation(async (key: string) => memStore.get(key) ?? null);
        (db.setConfig as jest.Mock).mockImplementation(async (key: string, value: string) => {
            memStore.set(key, value);
        });
        invalidateTrustedIpCache();
        resetTokenCacheForTests();

        resetHealthState();
        deps = {
            getDiscordState: async () => ({
                status: 'connected',
                latencyMs: 24,
                detail: 'Shard 0 · WebSocket connected',
            }),
            checkDatabase: async () => ({
                connected: true,
                configured: true,
                latencyMs: 6,
            }),
            checkPatreon: async () => ({
                status: 'ok',
                latency_ms: 112,
                detail: 'OAuth2 · Identity API reachable',
            }),
            checkRedis: async () => ({
                status: 'ok',
                latency_ms: 2,
                detail: 'BullMQ · Redis connected',
            }),
        };

        app = Fastify({ logger: false });
        registerHealthRoutes(app, deps);
        await app.ready();
    });

    afterEach(async () => {
        await app.close();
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

    describe('public GET / and GET /health', () => {
        it('GET / returns minimal {"status":"ok"} with no internal fields', async () => {
            const res = await app.inject({ method: 'GET', url: '/' });
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toContain('application/json');
            expect(res.json()).toEqual({ status: 'ok' });
        });

        it('GET /health returns minimal {"status":"ok"} for JSON, */*, and HTML Accept headers', async () => {
            for (const accept of [
                'application/json',
                '*/*',
                'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            ]) {
                const res = await app.inject({
                    method: 'GET',
                    url: '/health',
                    headers: { accept },
                });
                expect(res.statusCode).toBe(200);
                expect(res.headers['content-type']).toContain('application/json');
                expect(res.json()).toEqual({ status: 'ok' });
            }

            const htmlOverrideAttempt = await app.inject({
                method: 'GET',
                url: '/health?format=html',
                headers: { accept: 'text/html' },
            });
            expect(htmlOverrideAttempt.statusCode).toBe(200);
            expect(htmlOverrideAttempt.headers['content-type']).toContain('application/json');
            expect(htmlOverrideAttempt.json()).toEqual({ status: 'ok' });
        });

        it('returns minimal {"status":"degraded"} on public endpoints when core DB is degraded', async () => {
            deps.checkDatabase = async () => ({ connected: false, configured: true, latencyMs: null });

            const rootRes = await app.inject({ method: 'GET', url: '/' });
            expect(rootRes.statusCode).toBe(200);
            expect(rootRes.json()).toEqual({ status: 'degraded' });

            const healthRes = await app.inject({ method: 'GET', url: '/health' });
            expect(healthRes.statusCode).toBe(200);
            expect(healthRes.json()).toEqual({ status: 'degraded' });
        });

        it('returns {"status":"degraded"} if checkDatabase throws on public endpoints', async () => {
            deps.checkDatabase = async () => {
                throw new Error('DB connection error');
            };

            const res = await app.inject({ method: 'GET', url: '/health' });
            expect(res.statusCode).toBe(200);
            expect(res.json()).toEqual({ status: 'degraded' });
        });
    });

    describe('authentication on /health/details and /health/data', () => {
        it('fails closed with 401 when no auth secrets are configured', async () => {
            const detailsRes = await app.inject({ method: 'GET', url: '/health/details' });
            expect(detailsRes.statusCode).toBe(401);

            const detailsWithToken = await app.inject({
                method: 'GET',
                url: '/health/details?token=anything',
                headers: { authorization: 'Bearer anything' },
            });
            expect(detailsWithToken.statusCode).toBe(401);

            const dataRes = await app.inject({ method: 'GET', url: '/health/data' });
            expect(dataRes.statusCode).toBe(401);

            const dataWithToken = await app.inject({
                method: 'GET',
                url: '/health/data?token=anything',
                headers: { authorization: 'Bearer anything' },
            });
            expect(dataWithToken.statusCode).toBe(401);
        });

        it('rejects unauthenticated or invalid-token requests with 401 even when secrets are set', async () => {
            process.env.HEALTH_TOKEN = 'super-secret-health-token';
            config.webhookSecret = 'jwt-signing-secret';

            const unauthDetailsJson = await app.inject({ method: 'GET', url: '/health/details' });
            expect(unauthDetailsJson.statusCode).toBe(401);
            expect(unauthDetailsJson.json()).toEqual({ error: 'Unauthorized' });

            const unauthDetailsHtml = await app.inject({
                method: 'GET',
                url: '/health/details',
                headers: { accept: 'text/html' },
            });
            expect(unauthDetailsHtml.statusCode).toBe(401);
            expect(unauthDetailsHtml.headers['content-type']).toContain('text/html');
            expect(unauthDetailsHtml.body).toContain('Access Denied');

            const unauthData = await app.inject({ method: 'GET', url: '/health/data' });
            expect(unauthData.statusCode).toBe(401);
            expect(unauthData.json()).toEqual({ error: 'Unauthorized' });

            const wrongToken = await app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: 'Bearer wrong-token' },
            });
            expect(wrongToken.statusCode).toBe(401);

            const wrongJwtType = jwt.sign({ sub: 'u1', type: 'other' }, 'jwt-signing-secret', { expiresIn: '1h' });
            const wrongJwtRes = await app.inject({
                method: 'GET',
                url: `/health/data?token=${wrongJwtType}`,
            });
            expect(wrongJwtRes.statusCode).toBe(401);
        });

        it('accepts HEALTH_TOKEN via Bearer header or ?token= query parameter', async () => {
            process.env.HEALTH_TOKEN = 'health-secret-123';

            const bearerData = await app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: 'Bearer health-secret-123' },
            });
            expect(bearerData.statusCode).toBe(200);
            expect(bearerData.json().payload.status).toBe('ok');

            const queryDetails = await app.inject({
                method: 'GET',
                url: '/health/details?token=health-secret-123',
            });
            expect(queryDetails.statusCode).toBe(200);
            expect(queryDetails.headers['content-type']).toContain('text/html');
            expect(queryDetails.body).not.toContain('health-secret-123');
        });

        it('falls back to METRICS_TOKEN only when HEALTH_TOKEN is unset', async () => {
            process.env.METRICS_TOKEN = 'metrics-secret-456';

            const resFallback = await app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: 'Bearer metrics-secret-456' },
            });
            expect(resFallback.statusCode).toBe(200);

            process.env.HEALTH_TOKEN = 'health-only-789';
            const resMetricsRejected = await app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: 'Bearer metrics-secret-456' },
            });
            expect(resMetricsRejected.statusCode).toBe(401);

            const resHealthAccepted = await app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: 'Bearer health-only-789' },
            });
            expect(resHealthAccepted.statusCode).toBe(200);
        });

        it('accepts dashboard and health JWTs signed with WEBHOOK_SECRET', async () => {
            config.webhookSecret = 'webhook-jwt-secret';

            const dashboardJwt = jwt.sign({ sub: 'admin-1', type: 'dashboard' }, 'webhook-jwt-secret', { expiresIn: '1h' });
            const detailsRes = await app.inject({
                method: 'GET',
                url: `/health/details?token=${dashboardJwt}`,
            });
            expect(detailsRes.statusCode).toBe(200);
            expect(detailsRes.body).toContain('DISBot /Health');
            expect(detailsRes.body).not.toContain(dashboardJwt);

            const healthJwt = jwt.sign({ sub: 'admin-1', type: 'health' }, 'webhook-jwt-secret', { expiresIn: '1h' });
            const dataRes = await app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: `Bearer ${healthJwt}` },
            });
            expect(dataRes.statusCode).toBe(200);
            expect(dataRes.json().payload.status).toBe('ok');
        });

        it('allows explicitly trusted IPs (/trustedip & METRICS_ALLOWED_IPS) without auto-trusting loopback', async () => {
            // Default loopback 127.0.0.1 is NOT auto-trusted on /health/*
            const loopbackDenied = await app.inject({
                method: 'GET',
                url: '/health/data',
                remoteAddress: '127.0.0.1',
            });
            expect(loopbackDenied.statusCode).toBe(401);

            await addTrustedIp('203.0.113.0/24', { actorId: 'admin-1', actorTag: 'Admin#0001' });

            const trustedDetails = await app.inject({
                method: 'GET',
                url: '/health/details',
                remoteAddress: '203.0.113.42',
            });
            expect(trustedDetails.statusCode).toBe(200);

            const trustedData = await app.inject({
                method: 'GET',
                url: '/health/data',
                remoteAddress: '::ffff:203.0.113.42',
            });
            expect(trustedData.statusCode).toBe(200);

            await removeTrustedIp('203.0.113.0/24', { actorId: 'admin-1', actorTag: 'Admin#0001' });
            const revokedRes = await app.inject({
                method: 'GET',
                url: '/health/data',
                remoteAddress: '203.0.113.42',
            });
            expect(revokedRes.statusCode).toBe(401);

            process.env.METRICS_ALLOWED_IPS = '198.51.100.10';
            const envTrustedRes = await app.inject({
                method: 'GET',
                url: '/health/data',
                remoteAddress: '198.51.100.10',
            });
            expect(envTrustedRes.statusCode).toBe(200);
        });

        it('accepts bot-generated health API tokens and rejects immediately after revocation', async () => {
            const generated = await generateApiToken('health', 'admin-1');

            const bearerRes = await app.inject({
                method: 'GET',
                url: '/health/data',
                remoteAddress: '203.0.113.99',
                headers: { authorization: `Bearer ${generated.token}` },
            });
            expect(bearerRes.statusCode).toBe(200);

            const queryRes = await app.inject({
                method: 'GET',
                url: `/health/details?token=${generated.token}`,
                remoteAddress: '203.0.113.99',
            });
            expect(queryRes.statusCode).toBe(200);

            await revokeApiToken('health', 'admin-1');

            const afterRevoke = await app.inject({
                method: 'GET',
                url: '/health/data',
                remoteAddress: '203.0.113.99',
                headers: { authorization: `Bearer ${generated.token}` },
            });
            expect(afterRevoke.statusCode).toBe(401);
        });

        it('ignores CF-Connecting-IP unless CLOUDFLARE_PROXIED=true', async () => {
            process.env.METRICS_ALLOWED_IPS = '198.51.100.10';

            const spoofedRes = await app.inject({
                method: 'GET',
                url: '/health/data',
                remoteAddress: '203.0.113.77',
                headers: { 'cf-connecting-ip': '198.51.100.10' },
            });
            expect(spoofedRes.statusCode).toBe(401);

            process.env.CLOUDFLARE_PROXIED = 'true';
            const proxiedRes = await app.inject({
                method: 'GET',
                url: '/health/data',
                remoteAddress: '173.245.48.1',
                headers: { 'cf-connecting-ip': '198.51.100.10' },
            });
            expect(proxiedRes.statusCode).toBe(200);
        });
    });

    describe('authenticated GET /health/details HTML UI', () => {
        it('serves disbot_health.html UI with valid inline JS and safe token forwarding', async () => {
            process.env.HEALTH_TOKEN = 'ui-test-token';

            const res = await app.inject({
                method: 'GET',
                url: '/health/details?token=ui-test-token',
                headers: {
                    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                },
            });
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toContain('text/html');

            expect(res.body).toContain('DISBot /Health');
            expect(res.body).toContain('id="dependencies-list"');
            expect(res.body).toContain('id="latency-chart"');
            expect(res.body).toContain('id="health-json"');
            expect(res.body).toContain('id="probes-tbody"');
            expect(res.body).toContain('id="copy-json-btn"');
            expect(res.body).toContain('data-range="1h"');
            expect(res.body).toContain('data-range="6h"');
            expect(res.body).toContain('data-range="24h"');
            expect(res.body).toContain('tailwind.config');
            expect(res.body).not.toContain('· local');
            expect(res.body).not.toContain('ui-test-token');

            const scripts = extractInlineScripts(res.body);
            expect(scripts.length).toBeGreaterThanOrEqual(2);
            for (const code of scripts) {
                expect(() => new Function(code)).not.toThrow();
            }

            const appScript = scripts[scripts.length - 1];
            expect(appScript).toContain("new URLSearchParams(window.location.search).get('token')");
            expect(appScript).toContain("Authorization: 'Bearer '");

            const idMatches = appScript.matchAll(/getElementById\(['"]([a-zA-Z0-9_-]+)['"]\)/g);
            for (const m of idMatches) {
                expect(res.body).toContain(`id="${m[1]}"`);
            }
        });
    });

    describe('authenticated GET /health/data telemetry & dependency edge cases', () => {
        beforeEach(() => {
            process.env.HEALTH_TOKEN = 'data-test-token';
        });

        it('returns full payload and telemetry and records probes', async () => {
            const res1 = await app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: 'Bearer data-test-token' },
            });
            expect(res1.statusCode).toBe(200);
            const data1 = res1.json();

            expect(data1.payload.status).toBe('ok');
            expect(data1.payload.http_code).toBe(200);
            expect(data1.payload.discord).toBe('connected');
            expect(data1.payload.db).toBe('connected');
            expect(typeof data1.payload.uptime).toBe('number');
            expect(typeof data1.payload.uptime_seconds).toBe('number');
            expect(typeof data1.payload.timestamp).toBe('string');
            expect(data1.payload.region).toBe('unconfigured');
            expect(data1.payload.memory).toEqual(
                expect.objectContaining({
                    rss_mb: expect.any(Number),
                    heap_used_mb: expect.any(Number),
                    heap_total_mb: expect.any(Number),
                })
            );
            expect(data1.payload.checks).toEqual({
                discord_gateway: { status: 'ok', latency_ms: 24, detail: 'Shard 0 · WebSocket connected' },
                patreon_api: { status: 'ok', latency_ms: 112, detail: 'OAuth2 · Identity API reachable' },
                postgres: { status: 'ok', latency_ms: 6, detail: 'Supabase · connected' },
                redis_cache: { status: 'ok', latency_ms: 2, detail: 'BullMQ · Redis connected' },
            });
            expect(data1.telemetry.passingChecks).toBe(4);
            expect(data1.telemetry.totalChecks).toBe(4);
            expect(data1.telemetry.uptimePercent).toBe(100);
            expect(data1.telemetry.probes).toHaveLength(1);
            expect(data1.telemetry.series['1h']).toHaveLength(1);
            expect(data1.telemetry.series['6h']).toHaveLength(1);
            expect(data1.telemetry.series['24h']).toHaveLength(1);

            const res2 = await app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: 'Bearer data-test-token' },
            });
            const data2 = res2.json();
            expect(data2.telemetry.probes).toHaveLength(2);
        });

        it('reports degraded status when configured database is unreachable while keeping HTTP 200', async () => {
            deps.checkDatabase = async () => ({ connected: false, configured: true, latencyMs: null });
            deps.checkRedis = async () => ({ status: 'standby', latency_ms: null, detail: 'Direct mode · Redis not connected' });

            const res = await app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: 'Bearer data-test-token' },
            });
            expect(res.statusCode).toBe(200);
            const { payload, telemetry } = res.json();
            expect(payload.status).toBe('degraded');
            expect(payload.db).toBe('degraded');
            expect(payload.checks.postgres.status).toBe('degraded');
            expect(payload.checks.redis_cache.status).toBe('standby');
            expect(telemetry.passingChecks).toBe(2);
        });

        it('reports unconfigured database cleanly during setup mode', async () => {
            deps.getDiscordState = async () => ({
                status: 'setup_mode',
                latencyMs: null,
                detail: 'Setup mode · awaiting configuration',
            });
            deps.checkDatabase = async () => ({ connected: false, configured: false, latencyMs: null });
            deps.checkPatreon = async () => ({
                status: 'unconfigured',
                latency_ms: null,
                detail: 'OAuth2 · token not configured',
            });
            deps.checkRedis = async () => ({
                status: 'standby',
                latency_ms: null,
                detail: 'Direct mode · Redis not connected',
            });

            const res = await app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: 'Bearer data-test-token' },
            });
            expect(res.statusCode).toBe(200);
            const { payload, telemetry } = res.json();
            expect(payload.status).toBe('ok');
            expect(payload.discord).toBe('setup_mode');
            expect(payload.db).toBe('unconfigured');
            expect(telemetry.passingChecks).toBe(0);
        });

        it('isolates throwing dependency checkers without crashing /health/data', async () => {
            deps.checkDatabase = async () => { throw new Error('DB timeout'); };
            deps.checkPatreon = async () => { throw new Error('Patreon error'); };
            deps.checkRedis = async () => { throw new Error('Redis error'); };

            const res = await app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: 'Bearer data-test-token' },
            });
            expect(res.statusCode).toBe(200);
            const { payload } = res.json();
            expect(payload.status).toBe('degraded');
            expect(payload.checks.postgres.status).toBe('degraded');
            expect(payload.checks.patreon_api.status).toBe('degraded');
            expect(payload.checks.redis_cache.status).toBe('degraded');
        });
    });

    describe('region resolution from environment variables', () => {
        it('returns unconfigured (not local) when no region env vars are set or only whitespace is set', () => {
            expect(getRegionName()).toBe('unconfigured');

            process.env.DEPLOY_REGION = '   ';
            process.env.AWS_REGION = '';
            expect(getRegionName()).toBe('unconfigured');
        });

        it('resolves region following DEPLOY_REGION > REGION > AWS_REGION > AWS_DEFAULT_REGION > RAILWAY_REGION > RENDER_REGION > FLY_REGION', () => {
            process.env.FLY_REGION = 'iad';
            expect(getRegionName()).toBe('iad');

            process.env.RENDER_REGION = 'oregon';
            expect(getRegionName()).toBe('oregon');

            process.env.RAILWAY_REGION = 'us-west1';
            expect(getRegionName()).toBe('us-west1');

            process.env.AWS_DEFAULT_REGION = 'eu-west-1';
            expect(getRegionName()).toBe('eu-west-1');

            process.env.AWS_REGION = 'us-east-1';
            expect(getRegionName()).toBe('us-east-1');

            process.env.REGION = 'ap-southeast-1';
            expect(getRegionName()).toBe('ap-southeast-1');

            process.env.DEPLOY_REGION = 'eu-central-1';
            expect(getRegionName()).toBe('eu-central-1');
        });

        it('surfaces env-configured region in /health/data payload and probe records', async () => {
            process.env.HEALTH_TOKEN = 'region-test-token';
            process.env.AWS_REGION = 'us-east-2';

            const res = await app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: 'Bearer region-test-token' },
            });
            expect(res.statusCode).toBe(200);
            const { payload, telemetry } = res.json();
            expect(payload.region).toBe('us-east-2');
            expect(telemetry.probes[0].region).toBe('us-east-2');
        });
    });
});
