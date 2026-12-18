import * as crypto from 'crypto';
import * as Sentry from '@sentry/node';
import {
    API_TOKENS_CONFIG_KEY,
    API_TOKENS_REDIS_KEY,
    extractBearerOrQueryToken,
    generateApiToken,
    getTokenMetadata,
    hashToken,
    redactSecrets,
    resetTokenCacheForTests,
    revokeApiToken,
    sanitizeUrlPath,
    verifyApiToken,
} from '../tokenManager';
import { getTokenCommandBuilder, handleTokenCommand } from '../../commands/token';
import * as dbModule from '../../database/db';
import * as redisModule from '../../database/redis';
import * as adminCheck from '../../middleware/adminCheck';
import { getSupabase } from '../../database/supabase';
import {
    addBreadcrumb,
    captureError,
    initSentry,
    sanitizeSentryBreadcrumb,
    sanitizeSentryEvent,
} from '../../utils/sentry';
import {
    clearErrorLog,
    getRecentErrors,
    getRecentLogs,
    initLogger,
    logger,
} from '../../utils/logger';

jest.mock('crypto', () => {
    const actual = jest.requireActual('crypto');
    return {
        ...actual,
        timingSafeEqual: jest.fn((a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) =>
            actual.timingSafeEqual(a, b)
        ),
    };
});

jest.mock('../../database/db', () => ({
    getConfig: jest.fn(),
    setConfig: jest.fn(),
}));

jest.mock('../../database/redis', () => ({
    isRedisConnected: jest.fn(),
    getRedis: jest.fn(),
}));

jest.mock('../../database/supabase', () => ({
    getSupabase: jest.fn(),
}));

jest.mock('../../middleware/adminCheck', () => ({
    checkAdminPermission: jest.fn(),
}));

jest.mock('@sentry/node', () => ({
    init: jest.fn(),
    captureException: jest.fn(),
    addBreadcrumb: jest.fn(),
    withScope: jest.fn((callback: (scope: { setExtras: jest.Mock }) => void) => {
        callback({ setExtras: jest.fn() });
    }),
}));

describe('tokenManager, /token command, and secret redaction', () => {
    let configStore: Record<string, string>;
    let redisStore: Record<string, string>;
    let redisConnected: boolean;
    let mockRedis: { get: jest.Mock; set: jest.Mock };
    let upsertedErrorLogs: Array<{ key: string; value: string }>;

    beforeEach(() => {
        jest.clearAllMocks();
        resetTokenCacheForTests();
        clearErrorLog();

        configStore = {};
        redisStore = {};
        redisConnected = true;
        upsertedErrorLogs = [];

        mockRedis = {
            get: jest.fn(async (key: string) => (key in redisStore ? redisStore[key] : null)),
            set: jest.fn(async (key: string, val: string) => {
                redisStore[key] = val;
                return 'OK';
            }),
        };

        (dbModule.getConfig as jest.Mock).mockImplementation(async (key: string) =>
            key in configStore ? configStore[key] : null
        );
        (dbModule.setConfig as jest.Mock).mockImplementation(async (key: string, val: string) => {
            configStore[key] = val;
        });

        (redisModule.isRedisConnected as jest.Mock).mockImplementation(() => redisConnected);
        (redisModule.getRedis as jest.Mock).mockImplementation(() => (redisConnected ? mockRedis : null));

        (getSupabase as jest.Mock).mockReturnValue({
            from: jest.fn().mockReturnValue({
                upsert: jest.fn(async (row: { key: string; value: string }) => {
                    upsertedErrorLogs.push(row);
                    return { error: null };
                }),
            }),
        });

        (adminCheck.checkAdminPermission as jest.Mock).mockResolvedValue(true);
    });

    describe('generateApiToken & storage security', () => {
        it('generates high-entropy prefixed tokens, returns plaintext once, and stores only SHA-256 hashes', async () => {
            const healthRes = await generateApiToken('health', 'admin-1');
            expect(healthRes.token).toMatch(/^disbot_ht_[a-f0-9]{64}$/);
            expect(healthRes.replacedPrevious).toBe(false);
            expect(healthRes.metadata).toEqual(
                expect.objectContaining({
                    id: expect.any(String),
                    scope: 'health',
                    prefix: expect.stringMatching(/^disbot_ht_[a-f0-9]{6}\.\.\.$/),
                    createdBy: 'admin-1',
                    createdAt: expect.any(String),
                })
            );

            const metricsRes = await generateApiToken('metrics', 'admin-2');
            expect(metricsRes.token).toMatch(/^disbot_mt_[a-f0-9]{64}$/);
            expect(metricsRes.replacedPrevious).toBe(false);

            const storedDb = JSON.parse(configStore[API_TOKENS_CONFIG_KEY]);
            expect(storedDb.health.hash).toBe(hashToken(healthRes.token));
            expect(storedDb.metrics.hash).toBe(hashToken(metricsRes.token));
            expect(configStore[API_TOKENS_CONFIG_KEY]).not.toContain(healthRes.token);
            expect(configStore[API_TOKENS_CONFIG_KEY]).not.toContain(metricsRes.token);

            expect(redisStore[API_TOKENS_REDIS_KEY]).toBe(configStore[API_TOKENS_CONFIG_KEY]);

            const meta = await getTokenMetadata();
            expect(meta.health).toEqual(healthRes.metadata);
            expect(meta.metrics).toEqual(metricsRes.metadata);
            expect((meta.health as unknown as Record<string, unknown>).hash).toBeUndefined();
            expect((meta.health as unknown as Record<string, unknown>).token).toBeUndefined();
        });

        it('invalidates the previous token on regeneration while keeping other scopes intact', async () => {
            const first = await generateApiToken('health', 'admin-1');
            const metrics = await generateApiToken('metrics', 'admin-1');

            const second = await generateApiToken('health', 'admin-1');
            expect(second.replacedPrevious).toBe(true);
            expect(second.token).not.toBe(first.token);

            expect(await verifyApiToken('health', first.token)).toBe(false);
            expect(await verifyApiToken('health', second.token)).toBe(true);
            expect(await verifyApiToken('metrics', metrics.token)).toBe(true);
        });
    });

    describe('verifyApiToken, cache sync, and outage resilience', () => {
        it('uses timingSafeEqual, enforces scope isolation, and rejects invalid/empty inputs', async () => {
            const healthRes = await generateApiToken('health', 'admin-1');
            const metricsRes = await generateApiToken('metrics', 'admin-1');

            expect(await verifyApiToken('health', healthRes.token)).toBe(true);
            expect(crypto.timingSafeEqual).toHaveBeenCalled();

            // Scope isolation
            expect(await verifyApiToken('metrics', healthRes.token)).toBe(false);
            expect(await verifyApiToken('health', metricsRes.token)).toBe(false);

            // Empty / wrong tokens
            expect(await verifyApiToken('health', '')).toBe(false);
            expect(await verifyApiToken('health', '   ')).toBe(false);
            expect(await verifyApiToken('health', 'disbot_ht_' + '0'.repeat(64))).toBe(false);
        });

        it('syncs lazily from bot_config on cache miss and survives Redis/DB outages via memory cache', async () => {
            const created = await generateApiToken('health', 'admin-1');

            // Simulate another process after cache reset with Redis down
            resetTokenCacheForTests();
            redisConnected = false;
            expect(await verifyApiToken('health', created.token)).toBe(true);

            // Now simulate both Redis and DB failing while cache is warm
            (dbModule.getConfig as jest.Mock).mockRejectedValue(new Error('DB connection lost'));
            expect(await verifyApiToken('health', created.token)).toBe(true);
        });

        it('picks up tokens written directly to Redis/DB by another process', async () => {
            const externalRaw = `disbot_mt_${'a'.repeat(64)}`;
            redisStore[API_TOKENS_REDIS_KEY] = JSON.stringify({
                metrics: {
                    id: 'ext-1',
                    scope: 'metrics',
                    prefix: 'disbot_mt_aaaaaa...',
                    createdBy: 'other-proc',
                    createdAt: new Date().toISOString(),
                    hash: hashToken(externalRaw),
                },
            });

            expect(await verifyApiToken('metrics', externalRaw)).toBe(true);
        });
    });

    describe('revokeApiToken', () => {
        it('revokes a single scope or all scopes across memory, Redis, and bot_config', async () => {
            const healthRes = await generateApiToken('health', 'admin-1');
            const metricsRes = await generateApiToken('metrics', 'admin-1');

            const singleRevoke = await revokeApiToken('health', 'admin-1');
            expect(singleRevoke.revokedScopes).toEqual(['health']);
            expect(await verifyApiToken('health', healthRes.token)).toBe(false);
            expect(await verifyApiToken('metrics', metricsRes.token)).toBe(true);

            const allRevoke = await revokeApiToken('all', 'admin-1');
            expect(allRevoke.revokedScopes).toEqual(['metrics']);
            expect(await verifyApiToken('metrics', metricsRes.token)).toBe(false);

            const emptyRevoke = await revokeApiToken('all', 'admin-1');
            expect(emptyRevoke.revokedScopes).toEqual([]);
        });
    });

    describe('extractBearerOrQueryToken & redaction helpers', () => {
        it('extracts Bearer tokens and optionally query tokens', () => {
            expect(
                extractBearerOrQueryToken({ headers: { authorization: 'Bearer disbot_ht_abc' } })
            ).toBe('disbot_ht_abc');

            expect(
                extractBearerOrQueryToken({ headers: { authorization: 'Basic dXNlcjpwYXNz' } })
            ).toBeNull();

            expect(
                extractBearerOrQueryToken({ headers: {}, query: { token: 'disbot_mt_xyz' } }, true)
            ).toBe('disbot_mt_xyz');

            expect(
                extractBearerOrQueryToken({ headers: {}, query: { token: 'disbot_mt_xyz' } }, false)
            ).toBeNull();
        });

        it('redacts bot tokens, Bearer/Basic credentials, and URL query params without breaking normal params', () => {
            const rawHealth = `disbot_ht_${'b'.repeat(64)}`;
            const rawMetrics = `disbot_mt_${'c'.repeat(64)}`;

            const scrubbed = redactSecrets(
                `Failed auth Bearer ${rawHealth} and Basic dXNlcjpwYXNz for ${rawMetrics} status_code=200`
            );
            expect(scrubbed).not.toContain(rawHealth);
            expect(scrubbed).not.toContain(rawMetrics);
            expect(scrubbed).not.toContain('disbot_ht_');
            expect(scrubbed).not.toContain('disbot_mt_');
            expect(scrubbed).not.toContain('dXNlcjpwYXNz');
            expect(scrubbed).toContain('Bearer [REDACTED]');
            expect(scrubbed).toContain('Basic [REDACTED]');
            expect(scrubbed).toContain('status_code=200');

            const sanitizedUrl = sanitizeUrlPath(
                `https://bot.example.com/health/details?token=${rawHealth}&secret=topsecret&code=oauth123&format=json`
            );
            expect(sanitizedUrl).toBe(
                'https://bot.example.com/health/details?token=[REDACTED]&secret=[REDACTED]&code=[REDACTED]&format=json'
            );
        });
    });

    describe('/token slash command', () => {
        function createMockInteraction(
            subcommand: string,
            scopeOption: string | null = null
        ): any {
            return {
                user: { id: 'root-admin-1', tag: 'RootAdmin#0001' },
                options: {
                    getSubcommand: jest.fn().mockReturnValue(subcommand),
                    getString: jest.fn().mockReturnValue(scopeOption),
                },
                deferReply: jest.fn().mockResolvedValue(undefined),
                editReply: jest.fn().mockResolvedValue(undefined),
                reply: jest.fn().mockResolvedValue(undefined),
            };
        }

        it('defines health, metrics, and revoke subcommands in getTokenCommandBuilder', () => {
            const json = getTokenCommandBuilder().toJSON();
            expect(json.name).toBe('token');
            const subNames = (json.options || []).map((o: any) => o.name);
            expect(subNames).toEqual(['health', 'metrics', 'revoke']);
        });

        it('denies non-admin users via checkAdminPermission without generating tokens', async () => {
            (adminCheck.checkAdminPermission as jest.Mock).mockResolvedValue(false);
            const interaction = createMockInteraction('health');

            await handleTokenCommand(interaction);

            expect(adminCheck.checkAdminPermission).toHaveBeenCalledWith(interaction);
            expect(interaction.deferReply).not.toHaveBeenCalled();
            expect(interaction.editReply).not.toHaveBeenCalled();
            expect(dbModule.setConfig).not.toHaveBeenCalled();
        });

        it('generates an ephemeral token response without ever logging the plaintext token', async () => {
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
            const infoSpy = jest.spyOn(logger, 'info');
            const interaction = createMockInteraction('health');

            await handleTokenCommand(interaction);

            expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
            expect(interaction.editReply).toHaveBeenCalledTimes(1);

            const embedJson = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
            const tokenMatch = embedJson.description.match(/disbot_ht_[a-f0-9]{64}/);
            expect(tokenMatch).not.toBeNull();
            const generatedToken = tokenMatch![0];

            expect(embedJson.description).toContain(`Authorization: Bearer ${generatedToken}`);
            expect(embedJson.description).toContain('immediately invalidate');
            expect(await verifyApiToken('health', generatedToken)).toBe(true);

            // Ensure token never hit logger or console
            for (const call of [...logSpy.mock.calls, ...errSpy.mock.calls, ...infoSpy.mock.calls]) {
                expect(JSON.stringify(call)).not.toContain(generatedToken);
            }

            logSpy.mockRestore();
            errSpy.mockRestore();
            infoSpy.mockRestore();
        });

        it('handles /token revoke ephemerally and defaults to all', async () => {
            const h = await generateApiToken('health', 'root-admin-1');
            const m = await generateApiToken('metrics', 'root-admin-1');
            const interaction = createMockInteraction('revoke', null);

            await handleTokenCommand(interaction);

            expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
            const embedJson = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
            expect(embedJson.description).toContain('health, metrics');
            expect(await verifyApiToken('health', h.token)).toBe(false);
            expect(await verifyApiToken('metrics', m.token)).toBe(false);
        });
    });

    describe('Sentry & logger redaction', () => {
        it('scrubs URL query params, Authorization/Cookie headers, extra, contexts, and breadcrumbs in Sentry', () => {
            const secretToken = `disbot_ht_${'d'.repeat(64)}`;
            process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
            initSentry();

            const initCall = (Sentry.init as jest.Mock).mock.calls[0][0];
            expect(initCall.beforeSend).toEqual(expect.any(Function));
            expect(initCall.beforeBreadcrumb).toEqual(expect.any(Function));

            const scrubbedEvent = sanitizeSentryEvent({
                type: undefined,
                message: `Auth failed with Bearer ${secretToken}`,
                user: { id: '123', email: 'a@b.com', ip_address: '1.2.3.4', username: 'secretuser' },
                request: {
                    url: `https://bot.example.com/health/details?token=${secretToken}&view=1`,
                    query_string: `token=${secretToken}&view=1`,
                    headers: {
                        authorization: `Bearer ${secretToken}`,
                        cookie: 'session=secret-cookie-value',
                        'user-agent': 'jest',
                    },
                },
                extra: {
                    authHeader: `Bearer ${secretToken}`,
                    token: secretToken,
                },
                contexts: {
                    http: {
                        url: `/metrics?token=${secretToken}`,
                    },
                },
                exception: {
                    values: [{ value: `Invalid token ${secretToken}` }],
                },
            } as any);

            expect(scrubbedEvent.user).toEqual({ id: '123' });
            expect(scrubbedEvent.message).toBe('Auth failed with Bearer [REDACTED]');
            expect(scrubbedEvent.request?.url).toBe('https://bot.example.com/health/details?token=[REDACTED]&view=1');
            expect(scrubbedEvent.request?.query_string).toBe('token=[REDACTED]&view=1');
            expect(scrubbedEvent.request?.headers?.authorization).toBe('[REDACTED]');
            expect(scrubbedEvent.request?.headers?.cookie).toBe('[REDACTED]');
            expect(scrubbedEvent.request?.headers?.['user-agent']).toBe('jest');
            expect((scrubbedEvent.extra as any).authHeader).toBe('Bearer [REDACTED]');
            expect((scrubbedEvent.extra as any).token).toBe('[REDACTED]');
            expect((scrubbedEvent.contexts as any).http.url).toBe('/metrics?token=[REDACTED]');
            expect(scrubbedEvent.exception?.values?.[0].value).toBe('Invalid token [REDACTED]');

            const scrubbedBreadcrumb = sanitizeSentryBreadcrumb({
                message: `GET /health/data?token=${secretToken} with disbot_mt_${'e'.repeat(64)}`,
                data: {
                    url: `/health/details?token=${secretToken}`,
                    authorization: `Bearer ${secretToken}`,
                },
            });
            expect(scrubbedBreadcrumb.message).toBe('GET /health/data?token=[REDACTED] with [REDACTED]');
            expect(scrubbedBreadcrumb.data?.url).toBe('/health/details?token=[REDACTED]');
            expect(scrubbedBreadcrumb.data?.authorization).toBe('[REDACTED]');

            // captureError & addBreadcrumb scrub context/data too
            let capturedExtras: Record<string, unknown> | undefined;
            (Sentry.withScope as jest.Mock).mockImplementationOnce((cb: any) => {
                cb({
                    setExtras: (extras: Record<string, unknown>) => {
                        capturedExtras = extras;
                    },
                });
            });
            captureError(new Error('boom'), {
                url: `/health/data?token=${secretToken}`,
                authorization: `Bearer ${secretToken}`,
            });
            expect(capturedExtras).toEqual({
                url: '/health/data?token=[REDACTED]',
                authorization: '[REDACTED]',
            });

            addBreadcrumb(`Fetched /metrics?token=${secretToken}`, { token: secretToken });
            expect(Sentry.addBreadcrumb).toHaveBeenCalledWith({
                message: 'Fetched /metrics?token=[REDACTED]',
                data: { token: '[REDACTED]' },
                level: 'info',
            });
        });

        it('redacts secrets from logger console output, recentLogs, recentErrors, Discord channel embeds, and bot_config', async () => {
            const secretToken = `disbot_mt_${'f'.repeat(64)}`;
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

            const mockChannelSend = jest.fn().mockResolvedValue(undefined);
            const mockClient = {
                channels: {
                    fetch: jest.fn().mockResolvedValue({ send: mockChannelSend }),
                },
            } as any;
            initLogger(mockClient, 'log-channel-1');

            const rawErr = new Error(`Request to /metrics?token=${secretToken} failed with Bearer ${secretToken}`);
            await logger.error(
                `[METRICS] Scrape failed for /metrics?token=${secretToken} Authorization: Bearer ${secretToken}`,
                rawErr
            );

            // Allow fire-and-forget DB persistence to flush
            await new Promise((resolve) => setImmediate(resolve));

            const recentLogs = getRecentLogs(5);
            const recentErrors = getRecentErrors(5);
            expect(recentLogs[recentLogs.length - 1].message).not.toContain(secretToken);
            expect(recentLogs[recentLogs.length - 1].error).not.toContain(secretToken);
            expect(recentErrors[0].message).not.toContain(secretToken);
            expect(recentErrors[0].errorMessage).not.toContain(secretToken);
            expect(recentErrors[0].stack || '').not.toContain(secretToken);

            // Console never saw the secret
            const allConsoleOutput = JSON.stringify([...logSpy.mock.calls, ...errSpy.mock.calls]);
            expect(allConsoleOutput).not.toContain(secretToken);

            // Discord log channel embed never saw the secret
            expect(mockChannelSend).toHaveBeenCalledTimes(1);
            const sentEmbedJson = JSON.stringify(mockChannelSend.mock.calls[0][0].embeds[0].toJSON());
            expect(sentEmbedJson).not.toContain(secretToken);
            expect(sentEmbedJson).toContain('[REDACTED]');

            // Persisted bot_config error entry never saw the secret
            expect(upsertedErrorLogs.length).toBeGreaterThanOrEqual(1);
            expect(upsertedErrorLogs[0].value).not.toContain(secretToken);

            logSpy.mockRestore();
            errSpy.mockRestore();
        });
    });
});
