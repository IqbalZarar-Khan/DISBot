import Fastify, { FastifyInstance } from 'fastify';
import {
    registerHealthRoutes,
    resetHealthState,
    HealthCheckDependencies,
} from '../health';

function extractInlineScripts(html: string): string[] {
    const scripts: string[] = [];
    const regex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(html)) !== null) {
        scripts.push(match[1]);
    }
    return scripts;
}

describe('health routes', () => {
    let app: FastifyInstance;
    let deps: HealthCheckDependencies;

    beforeEach(async () => {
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
    });

    describe('GET /health content negotiation', () => {
        it('returns JSON payload for API/monitor clients without text/html Accept header', async () => {
            const res = await app.inject({
                method: 'GET',
                url: '/health',
                headers: { accept: 'application/json' },
            });
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toContain('application/json');

            const body = res.json();
            expect(body.status).toBe('ok');
            expect(body.http_code).toBe(200);
            expect(body.discord).toBe('connected');
            expect(body.db).toBe('connected');
            expect(typeof body.uptime).toBe('number');
            expect(typeof body.uptime_seconds).toBe('number');
            expect(typeof body.timestamp).toBe('string');
            expect(body.memory).toEqual(
                expect.objectContaining({
                    rss_mb: expect.any(Number),
                    heap_used_mb: expect.any(Number),
                    heap_total_mb: expect.any(Number),
                })
            );
            expect(body.checks).toEqual({
                discord_gateway: { status: 'ok', latency_ms: 24, detail: 'Shard 0 · WebSocket connected' },
                patreon_api: { status: 'ok', latency_ms: 112, detail: 'OAuth2 · Identity API reachable' },
                postgres: { status: 'ok', latency_ms: 6, detail: 'Supabase · connected' },
                redis_cache: { status: 'ok', latency_ms: 2, detail: 'BullMQ · Redis connected' },
            });
        });

        it('returns JSON payload for default curl-like Accept: */* header', async () => {
            const res = await app.inject({
                method: 'GET',
                url: '/health',
                headers: { accept: '*/*' },
            });
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toContain('application/json');
            expect(res.json().status).toBe('ok');
        });

        it('serves disbot_health.html UI when Accept includes text/html', async () => {
            const res = await app.inject({
                method: 'GET',
                url: '/health',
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

            const scripts = extractInlineScripts(res.body);
            expect(scripts.length).toBeGreaterThanOrEqual(2);
            for (const code of scripts) {
                expect(() => new Function(code)).not.toThrow();
            }

            const appScript = scripts[scripts.length - 1];
            const idMatches = appScript.matchAll(/getElementById\(['"]([a-zA-Z0-9_-]+)['"]\)/g);
            for (const m of idMatches) {
                expect(res.body).toContain(`id="${m[1]}"`);
            }
        });

        it('returns JSON when Accept prefers application/json over text/html', async () => {
            const res = await app.inject({
                method: 'GET',
                url: '/health',
                headers: { accept: 'application/json, text/html;q=0.8' },
            });
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toContain('application/json');
            expect(res.json().status).toBe('ok');
        });

        it('supports ?format=json and ?format=html query overrides', async () => {
            const jsonOverride = await app.inject({
                method: 'GET',
                url: '/health?format=json',
                headers: { accept: 'text/html' },
            });
            expect(jsonOverride.statusCode).toBe(200);
            expect(jsonOverride.headers['content-type']).toContain('application/json');
            expect(jsonOverride.json().status).toBe('ok');

            const htmlOverride = await app.inject({
                method: 'GET',
                url: '/health?format=html',
                headers: { accept: 'application/json' },
            });
            expect(htmlOverride.statusCode).toBe(200);
            expect(htmlOverride.headers['content-type']).toContain('text/html');
            expect(htmlOverride.body).toContain('DISBot /Health');
        });
    });

    describe('GET /health/data and GET /', () => {
        it('GET /health/data returns payload and telemetry and records probes', async () => {
            const res1 = await app.inject({ method: 'GET', url: '/health/data' });
            expect(res1.statusCode).toBe(200);
            const data1 = res1.json();

            expect(data1.payload.status).toBe('ok');
            expect(data1.telemetry.passingChecks).toBe(4);
            expect(data1.telemetry.totalChecks).toBe(4);
            expect(data1.telemetry.uptimePercent).toBe(100);
            expect(data1.telemetry.probes).toHaveLength(1);
            expect(data1.telemetry.series['1h']).toHaveLength(1);
            expect(data1.telemetry.series['6h']).toHaveLength(1);
            expect(data1.telemetry.series['24h']).toHaveLength(1);

            const res2 = await app.inject({ method: 'GET', url: '/health/data' });
            const data2 = res2.json();
            expect(data2.telemetry.probes).toHaveLength(2);
        });

        it('GET / returns JSON health payload', async () => {
            const res = await app.inject({ method: 'GET', url: '/' });
            expect(res.statusCode).toBe(200);
            expect(res.json().status).toBe('ok');
            expect(res.json().discord).toBe('connected');
        });
    });

    describe('dependency edge cases', () => {
        it('reports degraded status when configured database is unreachable while keeping HTTP 200', async () => {
            deps.checkDatabase = async () => ({ connected: false, configured: true, latencyMs: null });
            deps.checkRedis = async () => ({ status: 'standby', latency_ms: null, detail: 'Direct mode · Redis not connected' });

            const res = await app.inject({ method: 'GET', url: '/health/data' });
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

            const res = await app.inject({ method: 'GET', url: '/health/data' });
            expect(res.statusCode).toBe(200);
            const { payload, telemetry } = res.json();
            expect(payload.status).toBe('ok');
            expect(payload.discord).toBe('setup_mode');
            expect(payload.db).toBe('unconfigured');
            expect(telemetry.passingChecks).toBe(0);
        });

        it('isolates throwing dependency checkers without crashing /health', async () => {
            deps.checkDatabase = async () => { throw new Error('DB timeout'); };
            deps.checkPatreon = async () => { throw new Error('Patreon error'); };
            deps.checkRedis = async () => { throw new Error('Redis error'); };

            const res = await app.inject({ method: 'GET', url: '/health/data' });
            expect(res.statusCode).toBe(200);
            const { payload } = res.json();
            expect(payload.status).toBe('degraded');
            expect(payload.checks.postgres.status).toBe('degraded');
            expect(payload.checks.patreon_api.status).toBe('degraded');
            expect(payload.checks.redis_cache.status).toBe('degraded');
        });
    });
});
