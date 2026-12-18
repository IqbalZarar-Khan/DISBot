import Fastify, { FastifyInstance } from 'fastify';
import { ChatInputCommandInteraction } from 'discord.js';
import { config } from '../../config';
import * as db from '../../database/db';
import * as redisModule from '../../database/redis';
import {
    registerHealthRoutes,
    resetHealthState,
} from '../health';
import {
    incrementDiscordApiErrors,
    incrementDiscordRateLimits,
    observeWebhookProcessingDuration,
    registerMetricsRoute,
    resetMetricsForTests,
} from '../metrics';
import {
    dashboardPlugin,
    registerDashboardApiRoutes,
} from '../dashboard';
import {
    API_TOKENS_CONFIG_KEY,
    resetTokenCacheForTests,
} from '../../auth/tokenManager';
import {
    TRUSTED_IPS_AUDIT_CONFIG_KEY,
    TRUSTED_IPS_CONFIG_KEY,
    getFastifyTrustProxyConfig,
    getTrustedIpAuditLog,
    invalidateTrustedIpCache,
} from '../../auth/trustedIps';
import { resetAuthRateLimiterForTests } from '../../auth/rateLimiter';
import { handleTokenCommand } from '../../commands/token';
import { handleTrustedIpCommand } from '../../commands/trustedip';
import { handleDashboard } from '../../commands/admin/dashboard-cmd';
import { clearErrorLog, logger } from '../../utils/logger';

// ── Shared In-Memory State (bot_config + Redis + Supabase + Diagnostics) ───────

let memBotConfig = new Map<string, string>();
let memRedisStore = new Map<string, { value: string; expiresAt: number | null }>();
let redisConnectedState = true;
let mockTables: Record<string, any[]> = {};

const mockCounters = {
    lastWebhookTimestamp: 1_750_000_000_000,
    webhookSuccessCount: 84,
    webhookFailCount: 3,
    tierDetectionSuccess: 79,
    tierDetectionFail: 2,
};

const mockQueueCounts = {
    waiting: 4,
    active: 1,
    delayed: 2,
    failed: 1,
};

jest.mock('../../database/db', () => ({
    getConfig: jest.fn(),
    setConfig: jest.fn(),
    isDatabaseConnected: jest.fn(async () => true),
}));

jest.mock('../../database/redis', () => ({
    isRedisConnected: jest.fn(),
    getRedis: jest.fn(),
}));

jest.mock('../../database/supabase', () => ({
    getSupabase: () => ({
        from: (table: string) => {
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

jest.mock('../../index', () => ({
    client: {
        isReady: () => true,
        ws: { ping: 19 },
        shard: { ids: [0] },
    },
}));

jest.mock('../../commands/admin/status', () => ({
    getDiagnosticCounters: jest.fn(() => ({ ...mockCounters })),
    recordWebhook: jest.fn(),
}));

jest.mock('../../queue/webhookQueue', () => ({
    getWebhookQueue: jest.fn(() => ({
        getJobCounts: async () => ({ ...mockQueueCounts }),
    })),
}));

jest.mock('../../utils/logger', () => {
    const recentErrors = [
        {
            id: 1,
            timestamp: '2026-08-01T12:00:00.000Z',
            message: 'Simulated Discord timeout',
            errorMessage: 'Request timed out',
            context: 'webhook:posts:publish',
            explanation: {
                severity: 'medium' as const,
                cause: 'Transient upstream latency',
                fix: 'Automatic retry succeeded',
            },
        },
    ];
    return {
        logger: {
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
        },
        getErrorSummary: jest.fn(() => ({ low: 0, medium: 1, high: 0, critical: 0 })),
        getRecentErrors: jest.fn(() => recentErrors),
        clearErrorLog: jest.fn(),
    };
});

// ── Test Helpers ───────────────────────────────────────────────────────────────

const ROOT_ADMIN_ID = 'root-admin-999';
const NON_ADMIN_ID = 'regular-user-111';
const INTEGRATION_JWT_SECRET = 'integration-test-webhook-secret-value';

const MANAGED_ENV_KEYS = [
    'HEALTH_TOKEN',
    'METRICS_TOKEN',
    'METRICS_BASIC_AUTH',
    'METRICS_ALLOWED_IPS',
    'METRICS_ALLOW_PUBLIC',
    'TRUST_PROXY',
    'CLOUDFLARE_PROXIED',
    'AUTH_RATE_LIMIT_MAX',
    'AUTH_RATE_LIMIT_WINDOW_SEC',
    'AUTH_LOCKOUT_SEC',
    'WEBHOOK_SECRET',
    'PUBLIC_URL',
    'DEPLOY_REGION',
    'REGION',
    'AWS_REGION',
    'AWS_DEFAULT_REGION',
    'RAILWAY_REGION',
    'RENDER_REGION',
    'FLY_REGION',
] as const;

function createFakeRedisClient() {
    const readActive = (key: string): string | null => {
        const entry = memRedisStore.get(key);
        if (!entry) return null;
        if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
            memRedisStore.delete(key);
            return null;
        }
        return entry.value;
    };

    return {
        ping: async () => 'PONG',
        get: async (key: string) => readActive(key),
        set: async (key: string, value: string, mode?: string, ttlSec?: number) => {
            const expiresAt =
                mode === 'EX' && typeof ttlSec === 'number'
                    ? Date.now() + ttlSec * 1000
                    : null;
            memRedisStore.set(key, { value, expiresAt });
            return 'OK';
        },
        del: async (...keys: string[]) => {
            let removed = 0;
            for (const key of keys) {
                if (memRedisStore.delete(key)) {
                    removed += 1;
                }
            }
            return removed;
        },
        incr: async (key: string) => {
            const current = readActive(key);
            const next = (current ? Number(current) : 0) + 1;
            const existing = memRedisStore.get(key);
            memRedisStore.set(key, {
                value: String(next),
                expiresAt: existing ? existing.expiresAt : null,
            });
            return next;
        },
        expire: async (key: string, ttlSec: number) => {
            const current = readActive(key);
            if (current === null) return 0;
            memRedisStore.set(key, {
                value: current,
                expiresAt: Date.now() + ttlSec * 1000,
            });
            return 1;
        },
        ttl: async (key: string) => {
            const entry = memRedisStore.get(key);
            if (!entry) return -2;
            if (entry.expiresAt === null) return -1;
            const remaining = Math.ceil((entry.expiresAt - Date.now()) / 1000);
            if (remaining <= 0) {
                memRedisStore.delete(key);
                return -2;
            }
            return remaining;
        },
    };
}

interface MockInteractionCapture {
    interaction: ChatInputCommandInteraction;
    replies: any[];
    editReplies: any[];
    deferCalls: any[];
}

function createMockInteraction(opts: {
    userId?: string;
    userTag?: string;
    subcommand: string;
    strings?: Record<string, string | null>;
}): MockInteractionCapture {
    const replies: any[] = [];
    const editReplies: any[] = [];
    const deferCalls: any[] = [];
    const strings = opts.strings || {};

    const interaction = {
        user: {
            id: opts.userId ?? ROOT_ADMIN_ID,
            tag: opts.userTag ?? 'RootAdmin#0001',
            username: 'RootAdmin',
        },
        client: {
            channels: {
                fetch: jest.fn(async () => null),
            },
        },
        options: {
            getSubcommand: () => opts.subcommand,
            getString: (name: string, required?: boolean) => {
                const val = strings[name] ?? null;
                if (required && val === null) {
                    throw new Error(`Missing required string option: ${name}`);
                }
                return val;
            },
        },
        deferReply: jest.fn(async (payload: any) => {
            deferCalls.push(payload);
        }),
        editReply: jest.fn(async (payload: any) => {
            editReplies.push(payload);
        }),
        reply: jest.fn(async (payload: any) => {
            replies.push(payload);
        }),
    } as unknown as ChatInputCommandInteraction;

    return { interaction, replies, editReplies, deferCalls };
}

function extractTokenFromTokenEmbed(editReplyPayload: any): string {
    const embedJson = editReplyPayload?.embeds?.[0]?.toJSON
        ? editReplyPayload.embeds[0].toJSON()
        : editReplyPayload?.embeds?.[0];
    const description = String(embedJson?.description || '');
    const match = description.match(/`{3}\n(disbot_(?:ht|mt)_[a-f0-9]+)\n`{3}/);
    if (!match || !match[1]) {
        throw new Error(`Failed to extract token from reply embed description: ${description}`);
    }
    return match[1];
}

function extractJwtFromDashboardReply(editReplyPayload: any): string {
    const embedJson = editReplyPayload?.embeds?.[0]?.toJSON
        ? editReplyPayload.embeds[0].toJSON()
        : editReplyPayload?.embeds?.[0];
    const fields = (embedJson?.fields || []) as Array<{ name: string; value: string }>;
    const urlField = fields.find((f) => f.name.includes('Dashboard URL'));
    const match = urlField?.value.match(/\/dashboard\?token=([^)\s]+)/);
    if (!match || !match[1]) {
        throw new Error(`Failed to extract JWT from dashboard embed: ${JSON.stringify(fields)}`);
    }
    return match[1];
}

async function buildIntegrationServer(): Promise<FastifyInstance> {
    const app = Fastify({
        logger: false,
        ignoreTrailingSlash: true,
        ignoreDuplicateSlashes: true,
        trustProxy: getFastifyTrustProxyConfig({ warn: false }),
    });

    await app.register(dashboardPlugin, { prefix: '/dashboard' });
    registerDashboardApiRoutes(app);
    registerHealthRoutes(app);
    registerMetricsRoute(app);
    await app.ready();
    return app;
}

// ── Integration Test Suite ─────────────────────────────────────────────────────

describe('observability & auth integration (Fastify + Discord commands + Redis/DB state)', () => {
    let app: FastifyInstance;
    let savedEnv: Record<string, string | undefined>;
    let savedConfigSnapshot: {
        rootAdminId: string;
        webhookSecret: string;
        guildId: string;
        publicUrl: string;
        webhookPort: number;
        supabaseUrl: string;
        supabaseKey: string;
        patreonAccessToken: string;
        tierConfig: typeof config.tierConfig;
        _isSetupMode: boolean | undefined;
    };

    beforeEach(async () => {
        savedEnv = {};
        for (const key of MANAGED_ENV_KEYS) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }

        savedConfigSnapshot = {
            rootAdminId: config.rootAdminId,
            webhookSecret: config.webhookSecret,
            guildId: config.guildId,
            publicUrl: config.publicUrl,
            webhookPort: config.webhookPort,
            supabaseUrl: config.supabaseUrl,
            supabaseKey: config.supabaseKey,
            patreonAccessToken: config.patreonAccessToken,
            tierConfig: config.tierConfig,
            _isSetupMode: config._isSetupMode,
        };

        config.rootAdminId = ROOT_ADMIN_ID;
        config.webhookSecret = INTEGRATION_JWT_SECRET;
        config.guildId = 'guild-integration-1';
        config.publicUrl = 'https://disbot.example.test';
        config.webhookPort = 3000;
        config.supabaseUrl = 'https://supabase.example.test';
        config.supabaseKey = 'test-key';
        config.patreonAccessToken = '';
        config.tierConfig = [
            { id: 'tier-diamond', name: 'Diamond', rank: 100, cents: 2500 },
            { id: 'tier-gold', name: 'Gold', rank: 75, cents: 1000 },
        ];
        config._isSetupMode = false;

        process.env.WEBHOOK_SECRET = INTEGRATION_JWT_SECRET;
        process.env.DEPLOY_REGION = 'us-east-1';

        memBotConfig = new Map<string, string>();
        memRedisStore = new Map<string, { value: string; expiresAt: number | null }>();
        redisConnectedState = true;
        mockTables = {
            tracked_members: [
                { member_id: 'm1', full_name: 'Alice', current_tier_id: 'tier-diamond', joined_at: Date.now() },
                { member_id: 'm2', full_name: 'Bob', current_tier_id: 'tier-gold', joined_at: Date.now() },
            ],
            tracked_posts: [{ post_id: 'p1' }, { post_id: 'p2' }, { post_id: 'p3' }],
            tier_mappings: [
                { tier_id: 'tier-diamond', tier_name: 'Diamond' },
                { tier_id: 'tier-gold', tier_name: 'Gold' },
            ],
            role_mappings: [{ tier_id: 'tier-diamond', tier_name: 'Diamond' }],
        };

        (db.getConfig as jest.Mock).mockImplementation(async (key: string) => memBotConfig.get(key) ?? null);
        (db.setConfig as jest.Mock).mockImplementation(async (key: string, value: string) => {
            memBotConfig.set(key, value);
        });
        (db.isDatabaseConnected as jest.Mock).mockResolvedValue(true);

        const fakeRedis = createFakeRedisClient();
        (redisModule.isRedisConnected as jest.Mock).mockImplementation(() => redisConnectedState);
        (redisModule.getRedis as jest.Mock).mockImplementation(() => (redisConnectedState ? fakeRedis : null));

        resetTokenCacheForTests();
        invalidateTrustedIpCache();
        resetAuthRateLimiterForTests();
        resetHealthState();
        resetMetricsForTests();
        clearErrorLog();

        app = await buildIntegrationServer();
    });

    afterEach(async () => {
        if (app) {
            await app.close();
        }
        resetTokenCacheForTests();
        invalidateTrustedIpCache();
        resetAuthRateLimiterForTests();
        resetHealthState();
        resetMetricsForTests();

        config.rootAdminId = savedConfigSnapshot.rootAdminId;
        config.webhookSecret = savedConfigSnapshot.webhookSecret;
        config.guildId = savedConfigSnapshot.guildId;
        config.publicUrl = savedConfigSnapshot.publicUrl;
        config.webhookPort = savedConfigSnapshot.webhookPort;
        config.supabaseUrl = savedConfigSnapshot.supabaseUrl;
        config.supabaseKey = savedConfigSnapshot.supabaseKey;
        config.patreonAccessToken = savedConfigSnapshot.patreonAccessToken;
        config.tierConfig = savedConfigSnapshot.tierConfig;
        config._isSetupMode = savedConfigSnapshot._isSetupMode;

        for (const key of MANAGED_ENV_KEYS) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
    });

    it('a) manages /token health & /token metrics lifecycle across Discord commands and HTTP endpoints', async () => {
        // Non-admin is blocked cleanly with ephemeral reply
        const nonAdminCtx = createMockInteraction({
            userId: NON_ADMIN_ID,
            subcommand: 'health',
        });
        await handleTokenCommand(nonAdminCtx.interaction);
        expect(nonAdminCtx.replies).toHaveLength(1);
        expect(nonAdminCtx.replies[0].ephemeral).toBe(true);
        expect(nonAdminCtx.replies[0].content).toContain('Access Denied');
        expect(memBotConfig.has(API_TOKENS_CONFIG_KEY)).toBe(false);

        // Public endpoints remain minimal and leak zero internal details
        const pubRoot = await app.inject({ method: 'GET', url: '/' });
        expect(pubRoot.statusCode).toBe(200);
        expect(pubRoot.json()).toEqual({ status: 'ok' });

        const pubHealth = await app.inject({ method: 'GET', url: '/health' });
        expect(pubHealth.statusCode).toBe(200);
        expect(pubHealth.json()).toEqual({ status: 'ok' });

        // Unauthenticated /health/details and /health/data fail closed with 401
        expect((await app.inject({ method: 'GET', url: '/health/details' })).statusCode).toBe(401);
        expect((await app.inject({ method: 'GET', url: '/health/data' })).statusCode).toBe(401);

        // 1. Generate /token health via Discord command
        const healthCmd = createMockInteraction({ subcommand: 'health' });
        await handleTokenCommand(healthCmd.interaction);
        expect(healthCmd.deferCalls).toEqual([{ ephemeral: true }]);
        expect(healthCmd.editReplies).toHaveLength(1);
        const healthToken = extractTokenFromTokenEmbed(healthCmd.editReplies[0]);
        expect(healthToken).toMatch(/^disbot_ht_[a-f0-9]{64}$/);

        // Stored persisted record is SHA-256 hashed (plaintext token never stored in bot_config or Redis)
        const storedAfterHealth = memBotConfig.get(API_TOKENS_CONFIG_KEY) || '';
        expect(storedAfterHealth).not.toContain(healthToken);

        // Health token grants 200 on /health/details and /health/data, but is rejected (403/401) on /metrics
        const detailsRes = await app.inject({
            method: 'GET',
            url: '/health/details',
            headers: { authorization: `Bearer ${healthToken}` },
        });
        expect(detailsRes.statusCode).toBe(200);
        expect(detailsRes.headers['content-type']).toContain('text/html');
        expect(detailsRes.headers['cache-control']).toBe('no-store');

        const healthDataRes = await app.inject({
            method: 'GET',
            url: '/health/data',
            headers: { authorization: `Bearer ${healthToken}` },
        });
        expect(healthDataRes.statusCode).toBe(200);
        expect(healthDataRes.json().payload.region).toBe('us-east-1');

        // 2. Generate /token metrics via Discord command
        const metricsCmd1 = createMockInteraction({ subcommand: 'metrics' });
        await handleTokenCommand(metricsCmd1.interaction);
        expect(metricsCmd1.deferCalls).toEqual([{ ephemeral: true }]);
        const metricsToken1 = extractTokenFromTokenEmbed(metricsCmd1.editReplies[0]);
        expect(metricsToken1).toMatch(/^disbot_mt_[a-f0-9]{64}$/);

        // /metrics accepts Bearer metricsToken1, rejects healthToken & wrong tokens even from loopback (127.0.0.1)
        const metricsOk1 = await app.inject({
            method: 'GET',
            url: '/metrics',
            remoteAddress: '203.0.113.55',
            headers: { authorization: `Bearer ${metricsToken1}` },
        });
        expect(metricsOk1.statusCode).toBe(200);
        expect(metricsOk1.body).toContain('process_start_time_seconds');

        const metricsWrongLoopback = await app.inject({
            method: 'GET',
            url: '/metrics',
            remoteAddress: '127.0.0.1',
            headers: { authorization: `Bearer ${healthToken}` },
        });
        expect(metricsWrongLoopback.statusCode).toBe(401);

        const metricsNoAuthLoopback = await app.inject({
            method: 'GET',
            url: '/metrics',
            remoteAddress: '127.0.0.1',
        });
        expect(metricsNoAuthLoopback.statusCode).toBe(401);

        // 3. Regenerating /token metrics immediately invalidates previous token
        const metricsCmd2 = createMockInteraction({ subcommand: 'metrics' });
        await handleTokenCommand(metricsCmd2.interaction);
        const metricsToken2 = extractTokenFromTokenEmbed(metricsCmd2.editReplies[0]);
        expect(metricsToken2).not.toBe(metricsToken1);

        const staleMetricsRes = await app.inject({
            method: 'GET',
            url: '/metrics',
            remoteAddress: '127.0.0.1',
            headers: { authorization: `Bearer ${metricsToken1}` },
        });
        expect(staleMetricsRes.statusCode).toBe(401);

        const freshMetricsRes = await app.inject({
            method: 'GET',
            url: '/metrics',
            remoteAddress: '203.0.113.55',
            headers: { authorization: `Bearer ${metricsToken2}` },
        });
        expect(freshMetricsRes.statusCode).toBe(200);

        // 4. /token revoke revokes tokens immediately
        const revokeHealthCmd = createMockInteraction({
            subcommand: 'revoke',
            strings: { scope: 'health' },
        });
        await handleTokenCommand(revokeHealthCmd.interaction);
        expect(revokeHealthCmd.editReplies).toHaveLength(1);

        // Revoked health token cannot access /health/details or /health/data even from 127.0.0.1
        const revokedHealthDataLoopback = await app.inject({
            method: 'GET',
            url: '/health/data',
            remoteAddress: '127.0.0.1',
            headers: { authorization: `Bearer ${healthToken}` },
        });
        expect(revokedHealthDataLoopback.statusCode).toBe(401);

        const revokedHealthDetailsLoopback = await app.inject({
            method: 'GET',
            url: '/health/details',
            remoteAddress: '127.0.0.1',
            headers: { authorization: `Bearer ${healthToken}` },
        });
        expect(revokedHealthDetailsLoopback.statusCode).toBe(401);

        // Metrics token2 is still active until revoked
        expect(
            (
                await app.inject({
                    method: 'GET',
                    url: '/metrics',
                    remoteAddress: '203.0.113.55',
                    headers: { authorization: `Bearer ${metricsToken2}` },
                })
            ).statusCode
        ).toBe(200);

        const revokeAllCmd = createMockInteraction({
            subcommand: 'revoke',
            strings: { scope: 'all' },
        });
        await handleTokenCommand(revokeAllCmd.interaction);

        // Once metrics token is revoked, external IP is rejected (403) and wrong token from loopback cannot authenticate
        const revokedMetricsExternal = await app.inject({
            method: 'GET',
            url: '/metrics',
            remoteAddress: '203.0.113.55',
            headers: { authorization: `Bearer ${metricsToken2}` },
        });
        expect(revokedMetricsExternal.statusCode).toBe(403);
    });

    it('b) manages /trustedip add/remove/list lifecycle, wildcard CIDR rejection, and X-Forwarded-For spoofing protection', async () => {
        // Untrusted external IP is blocked on /metrics (403) and /health/details + /health/data (401)
        expect(
            (await app.inject({ method: 'GET', url: '/metrics', remoteAddress: '203.0.113.42' })).statusCode
        ).toBe(403);
        expect(
            (await app.inject({ method: 'GET', url: '/health/details', remoteAddress: '203.0.113.42' })).statusCode
        ).toBe(401);
        expect(
            (await app.inject({ method: 'GET', url: '/health/data', remoteAddress: '203.0.113.42' })).statusCode
        ).toBe(401);

        // Reject wildcard CIDRs 0.0.0.0/0 and ::/0
        const wildcardV4 = createMockInteraction({
            subcommand: 'add',
            strings: { ip: '0.0.0.0/0' },
        });
        await handleTrustedIpCommand(wildcardV4.interaction);
        expect(wildcardV4.deferCalls).toEqual([{ ephemeral: true }]);
        expect(wildcardV4.editReplies[0].content).toContain('Rejected');

        const wildcardV6 = createMockInteraction({
            subcommand: 'add',
            strings: { ip: '::/0' },
        });
        await handleTrustedIpCommand(wildcardV6.interaction);
        expect(wildcardV6.editReplies[0].content).toContain('Rejected');
        expect(memBotConfig.has(TRUSTED_IPS_CONFIG_KEY)).toBe(false);

        // Add CIDR 203.0.113.0/24 via /trustedip add
        const addCmd = createMockInteraction({
            subcommand: 'add',
            strings: { ip: '203.0.113.0/24' },
        });
        await handleTrustedIpCommand(addCmd.interaction);
        expect(addCmd.deferCalls).toEqual([{ ephemeral: true }]);
        expect(addCmd.editReplies[0].embeds).toHaveLength(1);

        // 203.0.113.42 immediately gets 200 on /metrics, /health/details, and /health/data with no restart
        const allowedMetrics = await app.inject({
            method: 'GET',
            url: '/metrics',
            remoteAddress: '203.0.113.42',
        });
        expect(allowedMetrics.statusCode).toBe(200);
        expect(allowedMetrics.body).toContain('disbot_uptime_seconds');

        const allowedHealthDetails = await app.inject({
            method: 'GET',
            url: '/health/details',
            remoteAddress: '203.0.113.42',
        });
        expect(allowedHealthDetails.statusCode).toBe(200);
        expect(allowedHealthDetails.headers['content-type']).toContain('text/html');

        const allowedHealthData = await app.inject({
            method: 'GET',
            url: '/health/data',
            remoteAddress: '203.0.113.42',
        });
        expect(allowedHealthData.statusCode).toBe(200);

        // X-Forwarded-For spoofing prevention under default TRUST_PROXY=loopback:
        // An untrusted external client (198.51.100.77) spoofing X-Forwarded-For: 203.0.113.42 or 127.0.0.1 is STILL blocked
        const spoofedMetrics = await app.inject({
            method: 'GET',
            url: '/metrics',
            remoteAddress: '198.51.100.77',
            headers: { 'x-forwarded-for': '203.0.113.42' },
        });
        expect(spoofedMetrics.statusCode).toBe(403);

        const spoofedLoopbackHealth = await app.inject({
            method: 'GET',
            url: '/health/details',
            remoteAddress: '198.51.100.77',
            headers: { 'x-forwarded-for': '127.0.0.1' },
        });
        expect(spoofedLoopbackHealth.statusCode).toBe(401);

        // Whereas a genuine local reverse proxy (127.0.0.1) forwarding X-Forwarded-For: 203.0.113.42 IS resolved to 203.0.113.42 and allowed
        const proxiedAllowed = await app.inject({
            method: 'GET',
            url: '/health/details',
            remoteAddress: '127.0.0.1',
            headers: { 'x-forwarded-for': '203.0.113.42' },
        });
        expect(proxiedAllowed.statusCode).toBe(200);

        // /trustedip list shows active entry and audit log is recorded
        const listCmd = createMockInteraction({ subcommand: 'list' });
        await handleTrustedIpCommand(listCmd.interaction);
        const listEmbed = listCmd.editReplies[0].embeds[0].toJSON();
        expect(JSON.stringify(listEmbed)).toContain('203.0.113.0/24');
        expect(JSON.stringify(listEmbed)).toContain('loopback');

        const auditAfterAdd = await getTrustedIpAuditLog();
        expect(auditAfterAdd).toHaveLength(1);
        expect(auditAfterAdd[0]).toMatchObject({
            actorId: ROOT_ADMIN_ID,
            action: 'add',
            entry: '203.0.113.0/24',
        });

        // Remove 203.0.113.0/24 via /trustedip remove -> immediate revocation
        const removeCmd = createMockInteraction({
            subcommand: 'remove',
            strings: { ip: '203.0.113.0/24' },
        });
        await handleTrustedIpCommand(removeCmd.interaction);
        expect(removeCmd.editReplies[0].embeds).toHaveLength(1);

        expect(
            (await app.inject({ method: 'GET', url: '/metrics', remoteAddress: '203.0.113.42' })).statusCode
        ).toBe(403);
        expect(
            (await app.inject({ method: 'GET', url: '/health/details', remoteAddress: '203.0.113.42' })).statusCode
        ).toBe(401);

        const auditAfterRemove = JSON.parse(memBotConfig.get(TRUSTED_IPS_AUDIT_CONFIG_KEY) || '[]');
        expect(auditAfterRemove).toHaveLength(2);
        expect(auditAfterRemove[1]).toMatchObject({
            actorId: ROOT_ADMIN_ID,
            action: 'remove',
            entry: '203.0.113.0/24',
        });
    });

    it('c) serves dashboard overview & tabs parity with /health/data and /metrics without leaking JWT in HTML', async () => {
        // Unauthenticated requests are rejected with 401
        expect((await app.inject({ method: 'GET', url: '/api/dashboard/overview' })).statusCode).toBe(401);
        expect((await app.inject({ method: 'GET', url: '/dashboard/data/overview' })).statusCode).toBe(401);
        expect((await app.inject({ method: 'GET', url: '/dashboard/data/system' })).statusCode).toBe(401);

        // Record representative telemetry values
        observeWebhookProcessingDuration(0.02);
        observeWebhookProcessingDuration(0.5);
        incrementDiscordApiErrors(4);
        incrementDiscordRateLimits(2);
        await logger.error('Simulated dashboard integration error', new Error('Request timeout'));

        // Generate JWT via /admin dashboard command handler
        const dashCmd = createMockInteraction({ subcommand: 'dashboard' });
        await handleDashboard(dashCmd.interaction);
        expect(dashCmd.deferCalls).toEqual([{ ephemeral: true }]);
        const dashboardJwt = extractJwtFromDashboardReply(dashCmd.editReplies[0]);

        // Also generate a metrics token so we can scrape /metrics directly
        const metricsCmd = createMockInteraction({ subcommand: 'metrics' });
        await handleTokenCommand(metricsCmd.interaction);
        const metricsToken = extractTokenFromTokenEmbed(metricsCmd.editReplies[0]);

        // Request /dashboard?token=<jwt> and verify HTML does NOT contain the raw token
        const htmlRes = await app.inject({
            method: 'GET',
            url: `/dashboard?token=${encodeURIComponent(dashboardJwt)}`,
        });
        expect(htmlRes.statusCode).toBe(200);
        expect(htmlRes.headers['cache-control']).toBe('no-store');
        expect(htmlRes.headers['content-type']).toContain('text/html');
        expect(htmlRes.body).not.toContain(dashboardJwt);
        expect(htmlRes.body).toContain('id="tab-btn-overview"');
        expect(htmlRes.body).toContain('id="tab-btn-health"');
        expect(htmlRes.body).toContain('id="tab-btn-metrics"');

        // Fetch /api/dashboard/overview, /dashboard/data/overview, /dashboard/data/system, /health/data, and /metrics
        const [apiOverviewRes, dashOverviewRes, dashSystemRes, healthDataRes, promMetricsRes] = await Promise.all([
            app.inject({
                method: 'GET',
                url: '/api/dashboard/overview',
                headers: { authorization: `Bearer ${dashboardJwt}` },
            }),
            app.inject({
                method: 'GET',
                url: '/dashboard/data/overview',
                headers: { authorization: `Bearer ${dashboardJwt}` },
            }),
            app.inject({
                method: 'GET',
                url: '/dashboard/data/system',
                headers: { authorization: `Bearer ${dashboardJwt}` },
            }),
            app.inject({
                method: 'GET',
                url: '/health/data',
                headers: { authorization: `Bearer ${dashboardJwt}` },
            }),
            app.inject({
                method: 'GET',
                url: '/metrics',
                headers: { authorization: `Bearer ${metricsToken}` },
            }),
        ]);

        expect(apiOverviewRes.statusCode).toBe(200);
        expect(dashOverviewRes.statusCode).toBe(200);
        expect(dashSystemRes.statusCode).toBe(200);
        expect(healthDataRes.statusCode).toBe(200);
        expect(promMetricsRes.statusCode).toBe(200);

        const apiBody = apiOverviewRes.json();
        const dashOverviewBody = dashOverviewRes.json();
        const dashSystemBody = dashSystemRes.json();
        const healthBody = healthDataRes.json();
        const promText = promMetricsRes.body;

        // Analytics counts parity between /dashboard/data/overview and /api/dashboard/overview + /dashboard/data/system
        expect(apiBody.analyticsAvailable).toBe(true);
        expect(dashOverviewBody).toEqual({
            totalMembers: apiBody.totalMembers,
            totalPosts: apiBody.totalPosts,
            activeTiers: apiBody.activeTiers,
            roleMappings: apiBody.roleMappings,
            recentMembers30d: apiBody.recentMembers30d,
            totalTiers: apiBody.totalTiers,
        });
        expect(dashSystemBody.totalMembers).toBe(apiBody.totalMembers);
        expect(dashSystemBody.totalPosts).toBe(apiBody.totalPosts);

        // /health/data parity with telemetry.health
        expect(apiBody.telemetry.health.status).toBe(healthBody.payload.status);
        expect(apiBody.telemetry.health.httpCode).toBe(healthBody.payload.http_code);
        expect(apiBody.telemetry.health.version).toBe(healthBody.payload.version);
        expect(apiBody.telemetry.health.region).toBe(healthBody.payload.region);
        expect(apiBody.telemetry.health.discord).toBe(healthBody.payload.discord);
        expect(apiBody.telemetry.health.db).toBe(healthBody.payload.db);
        expect(apiBody.telemetry.health.checks.discord_gateway.status).toBe(
            healthBody.payload.checks.discord_gateway.status
        );
        expect(apiBody.telemetry.health.checks.postgres.status).toBe(
            healthBody.payload.checks.postgres.status
        );
        expect(apiBody.telemetry.health.checks.redis_cache.status).toBe(
            healthBody.payload.checks.redis_cache.status
        );
        expect(apiBody.telemetry.health.checks.patreon_api.status).toBe(
            healthBody.payload.checks.patreon_api.status
        );
        expect(apiBody.telemetry.health.telemetry.passingChecks).toBe(
            healthBody.telemetry.passingChecks
        );
        expect(apiBody.telemetry.health.telemetry.totalChecks).toBe(
            healthBody.telemetry.totalChecks
        );

        // /metrics Prometheus numbers 1:1 parity with telemetry.metrics & telemetry.prometheusText
        const m = apiBody.telemetry.metrics;
        expect(m.webhooks).toEqual({
            success: 84,
            failed: 3,
            total: 87,
            successRate: Number(((84 / 87) * 100).toFixed(2)),
        });
        expect(m.tierDetection).toEqual({
            success: 79,
            failed: 2,
            total: 81,
            fallbackPct: Number(((2 / 81) * 100).toFixed(2)),
            fallbackAlert: false,
        });
        expect(m.redisConnected).toBe(true);
        expect(m.queueJobs).toEqual({
            available: true,
            waiting: 4,
            active: 1,
            delayed: 2,
            failed: 1,
        });
        expect(m.webhookDuration.count).toBe(2);
        expect(m.webhookDuration.sumSeconds).toBe(0.52);
        expect(m.discordApi).toEqual({ errorsTotal: 4, rateLimitsTotal: 2 });

        // Exact line-by-line value match against GET /metrics Prometheus exposition text
        const expectedPromLines = [
            `process_start_time_seconds ${m.processStartTimeSeconds}`,
            `disbot_webhooks_success_total ${m.webhooks.success}`,
            `disbot_webhooks_failed_total ${m.webhooks.failed}`,
            `disbot_tier_detection_success_total ${m.tierDetection.success}`,
            `disbot_tier_detection_failed_total ${m.tierDetection.failed}`,
            `disbot_last_webhook_timestamp_seconds ${m.lastWebhook.timestampSeconds}`,
            `disbot_webhook_processing_duration_seconds_count ${m.webhookDuration.count}`,
            `disbot_webhook_processing_duration_seconds_sum ${m.webhookDuration.sumSeconds}`,
            `disbot_discord_api_errors_total ${m.discordApi.errorsTotal}`,
            `disbot_discord_rate_limits_total ${m.discordApi.rateLimitsTotal}`,
            'disbot_redis_connected 1',
            `disbot_queue_jobs{state="waiting"} ${m.queueJobs.waiting}`,
            `disbot_queue_jobs{state="active"} ${m.queueJobs.active}`,
            `disbot_queue_jobs{state="delayed"} ${m.queueJobs.delayed}`,
            `disbot_queue_jobs{state="failed"} ${m.queueJobs.failed}`,
        ];
        for (const line of expectedPromLines) {
            expect(promText).toContain(line);
            expect(apiBody.telemetry.prometheusText).toContain(line);
            expect(dashSystemBody.telemetry.prometheusText).toContain(line);
        }
        for (const bucket of m.webhookDuration.buckets) {
            const bucketLine = `disbot_webhook_processing_duration_seconds_bucket{le="${bucket.le}"} ${bucket.count}`;
            expect(promText).toContain(bucketLine);
            expect(apiBody.telemetry.prometheusText).toContain(bucketLine);
        }
    });

    it('d) enforces auth rate limiting and triggers HTTP 429 with Retry-After after repeated failures', async () => {
        process.env.AUTH_RATE_LIMIT_MAX = '3';
        process.env.AUTH_RATE_LIMIT_WINDOW_SEC = '60';
        process.env.AUTH_LOCKOUT_SEC = '120';

        const attackerIp = '198.51.100.88';

        // Trigger 3 auth failures across authenticated endpoints
        const fail1 = await app.inject({
            method: 'GET',
            url: '/health/data',
            remoteAddress: attackerIp,
            headers: { authorization: 'Bearer bad-token-1' },
        });
        expect(fail1.statusCode).toBe(401);

        const fail2 = await app.inject({
            method: 'GET',
            url: '/metrics',
            remoteAddress: attackerIp,
        });
        expect(fail2.statusCode).toBe(403);

        const fail3 = await app.inject({
            method: 'GET',
            url: '/api/dashboard/overview',
            remoteAddress: attackerIp,
            headers: { authorization: 'Bearer bad-jwt' },
        });
        expect(fail3.statusCode).toBe(401);

        // 4th attempt is locked out across all protected routes with 429 + Retry-After
        const lockedHealth = await app.inject({
            method: 'GET',
            url: '/health/data',
            remoteAddress: attackerIp,
        });
        expect(lockedHealth.statusCode).toBe(429);
        expect(Number(lockedHealth.headers['retry-after'])).toBeGreaterThan(0);
        expect(lockedHealth.headers['cache-control']).toBe('no-store');
        expect(lockedHealth.json()).toMatchObject({
            error: 'Too Many Requests',
        });

        const lockedMetrics = await app.inject({
            method: 'GET',
            url: '/metrics',
            remoteAddress: attackerIp,
        });
        expect(lockedMetrics.statusCode).toBe(429);
        expect(Number(lockedMetrics.headers['retry-after'])).toBeGreaterThan(0);

        const lockedDashboard = await app.inject({
            method: 'GET',
            url: '/dashboard',
            remoteAddress: attackerIp,
        });
        expect(lockedDashboard.statusCode).toBe(429);
        expect(Number(lockedDashboard.headers['retry-after'])).toBeGreaterThan(0);

        // Public /health remains unaffected for uptime monitors
        const pubHealth = await app.inject({
            method: 'GET',
            url: '/health',
            remoteAddress: attackerIp,
        });
        expect(pubHealth.statusCode).toBe(200);
        expect(pubHealth.json()).toEqual({ status: 'ok' });

        // Different IP is not locked out
        const otherIpRes = await app.inject({
            method: 'GET',
            url: '/health/data',
            remoteAddress: '198.51.100.99',
        });
        expect(otherIpRes.statusCode).toBe(401);
    });
});
