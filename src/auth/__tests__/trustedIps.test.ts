import Fastify from 'fastify';
import {
    TRUSTED_IPS_AUDIT_CONFIG_KEY,
    TRUSTED_IPS_CONFIG_KEY,
    TRUSTED_IPS_REDIS_KEY,
    addTrustedIp,
    getFastifyTrustProxyConfig,
    getTrustedIpAuditLog,
    invalidateTrustedIpCache,
    ipMatchesEntry,
    isClientIpExplicitlyTrusted,
    isIpTrusted,
    listTrustedIps,
    removeTrustedIp,
    resolveClientIp,
    validateAndNormalizeIpEntry,
} from '../trustedIps';
import { handleTrustedIpCommand } from '../../commands/trustedip';
import * as db from '../../database/db';
import * as redisModule from '../../database/redis';
import * as adminCheck from '../../middleware/adminCheck';
import { config } from '../../config';
import { logger } from '../../utils/logger';

jest.mock('../../database/db', () => ({
    getConfig: jest.fn(),
    setConfig: jest.fn(),
}));

jest.mock('../../database/redis', () => ({
    isRedisConnected: jest.fn(),
    getRedis: jest.fn(),
}));

jest.mock('../../middleware/adminCheck', () => ({
    checkAdminPermission: jest.fn(),
}));

jest.mock('../../utils/logger', () => ({
    logger: {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

describe('Trusted IPs & Proxy Resolution', () => {
    const savedEnv = { ...process.env };
    let memStore: Map<string, string>;
    let mockRedisClient: { set: jest.Mock; get: jest.Mock };
    let savedLogChannelId: string;

    const adminActor = {
        actorId: 'admin-1',
        actorTag: 'RootAdmin#0001',
    };

    beforeEach(() => {
        jest.clearAllMocks();
        process.env = { ...savedEnv };
        delete process.env.METRICS_ALLOWED_IPS;
        delete process.env.TRUST_PROXY;
        delete process.env.CLOUDFLARE_PROXIED;

        savedLogChannelId = config.logChannelId;
        config.logChannelId = '';

        memStore = new Map<string, string>();
        (db.getConfig as jest.Mock).mockImplementation(async (key: string) => memStore.get(key) ?? null);
        (db.setConfig as jest.Mock).mockImplementation(async (key: string, value: string) => {
            memStore.set(key, value);
        });

        mockRedisClient = {
            set: jest.fn().mockResolvedValue('OK'),
            get: jest.fn().mockResolvedValue(null),
        };
        (redisModule.isRedisConnected as jest.Mock).mockReturnValue(true);
        (redisModule.getRedis as jest.Mock).mockReturnValue(mockRedisClient);
        (adminCheck.checkAdminPermission as jest.Mock).mockResolvedValue(true);

        invalidateTrustedIpCache();
    });

    afterEach(() => {
        config.logChannelId = savedLogChannelId;
        process.env = { ...savedEnv };
        invalidateTrustedIpCache();
    });

    describe('validateAndNormalizeIpEntry', () => {
        it('validates and normalizes IPv4 addresses', () => {
            expect(validateAndNormalizeIpEntry('203.0.113.5')).toEqual({
                valid: true,
                normalized: '203.0.113.5',
                type: 'ipv4',
            });
            expect(validateAndNormalizeIpEntry('  10.0.0.1  ')).toEqual({
                valid: true,
                normalized: '10.0.0.1',
                type: 'ipv4',
            });
        });

        it('validates and canonicalizes IPv6 addresses', () => {
            expect(validateAndNormalizeIpEntry('2001:0db8:0000:0000:0000:0000:0000:0001')).toEqual({
                valid: true,
                normalized: '2001:db8::1',
                type: 'ipv6',
            });
            expect(validateAndNormalizeIpEntry('0:0:0:0:0:0:0:1')).toEqual({
                valid: true,
                normalized: '::1',
                type: 'ipv6',
            });
        });

        it('normalizes IPv4-mapped IPv6 ::ffff:a.b.c.d to IPv4', () => {
            expect(validateAndNormalizeIpEntry('::ffff:203.0.113.5')).toEqual({
                valid: true,
                normalized: '203.0.113.5',
                type: 'ipv4',
            });
            expect(validateAndNormalizeIpEntry('::ffff:7f00:1')).toEqual({
                valid: true,
                normalized: '127.0.0.1',
                type: 'ipv4',
            });
        });

        it('validates and normalizes IPv4 and IPv6 CIDRs', () => {
            expect(validateAndNormalizeIpEntry('203.0.113.42/24')).toEqual({
                valid: true,
                normalized: '203.0.113.0/24',
                type: 'cidr4',
            });
            expect(validateAndNormalizeIpEntry('10.0.0.1/32')).toEqual({
                valid: true,
                normalized: '10.0.0.1/32',
                type: 'cidr4',
            });
            expect(validateAndNormalizeIpEntry('2001:0db8::5/32')).toEqual({
                valid: true,
                normalized: '2001:db8::/32',
                type: 'cidr6',
            });
            expect(validateAndNormalizeIpEntry('fe80::1/128')).toEqual({
                valid: true,
                normalized: 'fe80::1/128',
                type: 'cidr6',
            });
        });

        it('rejects 0.0.0.0/0, ::/0, IPv4-mapped /96 wildcards, and invalid syntax', () => {
            const invalidInputs = [
                '0.0.0.0/0',
                '10.0.0.0/0',
                '::/0',
                '2001:db8::/0',
                '::ffff:0.0.0.0/96',
                '203.0.113.0/33',
                '2001:db8::/129',
                '203.0.113.0/-1',
                '203.0.113.0/abc',
                '203.0.113.0/',
                '203.0.113.0/24/16',
                '999.1.1.1',
                'not-an-ip',
                '',
                '   ',
            ];

            for (const input of invalidInputs) {
                const res = validateAndNormalizeIpEntry(input);
                expect(res.valid).toBe(false);
                expect(res.error).toBeTruthy();
            }
        });
    });

    describe('ipMatchesEntry & isIpTrusted', () => {
        it('matches IPv4, IPv6, IPv4-mapped IPv6, and CIDR ranges accurately', () => {
            expect(ipMatchesEntry('203.0.113.5', '203.0.113.5')).toBe(true);
            expect(ipMatchesEntry('::ffff:203.0.113.5', '203.0.113.5')).toBe(true);
            expect(ipMatchesEntry('203.0.113.99', '203.0.113.0/24')).toBe(true);
            expect(ipMatchesEntry('::ffff:203.0.113.99', '203.0.113.0/24')).toBe(true);
            expect(ipMatchesEntry('203.0.114.1', '203.0.113.0/24')).toBe(false);

            expect(ipMatchesEntry('2001:0db8::42', '2001:db8::/32')).toBe(true);
            expect(ipMatchesEntry('2001:db9::1', '2001:db8::/32')).toBe(false);
            expect(ipMatchesEntry('2001:db8::1', '2001:0db8:0:0:0:0:0:1')).toBe(true);

            // Client IP must be a single IP, not CIDR or invalid string
            expect(ipMatchesEntry('203.0.113.0/24', '203.0.113.0/24')).toBe(false);
            expect(ipMatchesEntry('invalid-ip', '203.0.113.0/24')).toBe(false);
        });

        it('evaluates lists with isIpTrusted', () => {
            const entries = ['10.0.0.0/8', '2001:db8::/32', '198.51.100.7'];
            expect(isIpTrusted('10.25.30.40', entries)).toBe(true);
            expect(isIpTrusted('::ffff:198.51.100.7', entries)).toBe(true);
            expect(isIpTrusted('2001:db8:abcd::1', entries)).toBe(true);
            expect(isIpTrusted('192.0.2.1', entries)).toBe(false);
        });
    });

    describe('persistence, caching, env merging, and audit log', () => {
        it('persists added IPs to bot_config + Redis, updates trust immediately, and records audit entries', async () => {
            expect(await isClientIpExplicitlyTrusted('203.0.113.77')).toBe(false);

            const addRes = await addTrustedIp('203.0.113.77/24', adminActor);
            expect(addRes.success).toBe(true);
            expect(addRes.entry).toBe('203.0.113.0/24');
            expect(addRes.type).toBe('cidr4');

            // Immediately effective without restart or cache wait
            expect(await isClientIpExplicitlyTrusted('203.0.113.77')).toBe(true);
            expect(await isClientIpExplicitlyTrusted('::ffff:203.0.113.12')).toBe(true);

            expect(db.setConfig).toHaveBeenCalledWith(TRUSTED_IPS_CONFIG_KEY, expect.any(String));
            expect(mockRedisClient.set).toHaveBeenCalledWith(TRUSTED_IPS_REDIS_KEY, expect.any(String));

            const auditLog = await getTrustedIpAuditLog();
            expect(auditLog).toHaveLength(1);
            expect(auditLog[0]).toMatchObject({
                actorId: 'admin-1',
                actorTag: 'RootAdmin#0001',
                action: 'add',
                entry: '203.0.113.0/24',
            });
            expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('ADD 203.0.113.0/24'));
            expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('RootAdmin#0001'));
        });

        it('rejects duplicate adds and invalid/wildcard entries without modifying store', async () => {
            await addTrustedIp('198.51.100.10', adminActor);
            const dup = await addTrustedIp('::ffff:198.51.100.10', adminActor);
            expect(dup.success).toBe(false);
            expect(dup.alreadyExists).toBe(true);

            const bad = await addTrustedIp('0.0.0.0/0', adminActor);
            expect(bad.success).toBe(false);
            expect(bad.error).toContain('0.0.0.0/0');

            const list = await listTrustedIps();
            expect(list.dynamic).toHaveLength(1);
            expect(await getTrustedIpAuditLog()).toHaveLength(1);
        });

        it('merges dynamic and METRICS_ALLOWED_IPS without duplicates and protects env-only entries on remove', async () => {
            process.env.METRICS_ALLOWED_IPS = '10.10.0.5, ::ffff:198.51.100.1, invalid-env';
            await addTrustedIp('10.10.0.5', adminActor);
            await addTrustedIp('192.0.2.50', adminActor);

            const listed = await listTrustedIps();
            expect(listed.env).toEqual(['10.10.0.5', '198.51.100.1']);
            expect(listed.dynamic.map((r) => r.entry)).toEqual(['10.10.0.5', '192.0.2.50']);
            expect(listed.effective).toEqual(['10.10.0.5', '192.0.2.50', '198.51.100.1']);

            // Removing dynamic entry that is also in env succeeds with env warning
            const remBoth = await removeTrustedIp('10.10.0.5', adminActor);
            expect(remBoth.success).toBe(true);
            expect(remBoth.stillAllowedViaEnv).toBe(true);
            expect(await isClientIpExplicitlyTrusted('10.10.0.5')).toBe(true);

            // Attempting to remove an env-only entry fails cleanly with clear message
            const remEnvOnly = await removeTrustedIp('198.51.100.1', adminActor);
            expect(remEnvOnly.success).toBe(false);
            expect(remEnvOnly.stillAllowedViaEnv).toBe(true);
            expect(remEnvOnly.message).toContain('METRICS_ALLOWED_IPS');

            // Removing dynamic-only entry removes trust immediately
            const remDynamic = await removeTrustedIp('192.0.2.50', adminActor);
            expect(remDynamic.success).toBe(true);
            expect(remDynamic.stillAllowedViaEnv).toBe(false);
            expect(await isClientIpExplicitlyTrusted('192.0.2.50')).toBe(false);
        });

        it('caps audit log at 50 entries in bot_config', async () => {
            for (let i = 1; i <= 55; i++) {
                await addTrustedIp(`10.0.1.${i}`, adminActor);
            }
            const rawAudit = memStore.get(TRUSTED_IPS_AUDIT_CONFIG_KEY);
            expect(rawAudit).toBeDefined();
            const parsed = JSON.parse(rawAudit!);
            expect(parsed).toHaveLength(50);
            expect(parsed[0].entry).toBe('10.0.1.6');
            expect(parsed[49].entry).toBe('10.0.1.55');
        });
    });

    describe('getFastifyTrustProxyConfig & resolveClientIp (spoof resistance)', () => {
        it('defaults to loopback when TRUST_PROXY is unset and supports false/true/hops/CIDRs', () => {
            expect(getFastifyTrustProxyConfig()).toBe('loopback');

            process.env.TRUST_PROXY = 'false';
            expect(getFastifyTrustProxyConfig()).toBe(false);

            process.env.TRUST_PROXY = '2';
            expect(getFastifyTrustProxyConfig()).toBe(2);

            process.env.TRUST_PROXY = 'uniquelocal';
            expect(getFastifyTrustProxyConfig()).toBe('uniquelocal');

            process.env.TRUST_PROXY = '173.245.48.0/20, 103.21.244.0/22';
            expect(getFastifyTrustProxyConfig()).toEqual(['173.245.48.0/20', '103.21.244.0/22']);

            process.env.TRUST_PROXY = 'true';
            expect(getFastifyTrustProxyConfig()).toBe(true);
            expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('TRUST_PROXY=true'));

            process.env.TRUST_PROXY = '0.0.0.0/0';
            expect(getFastifyTrustProxyConfig()).toBe('loopback');
        });

        it('blocks remote X-Forwarded-For spoofing while trusting loopback proxy (Fastify integration)', async () => {
            const app = Fastify({
                logger: false,
                trustProxy: getFastifyTrustProxyConfig(),
            });
            app.get('/whoami', async (req) => ({
                ip: resolveClientIp(req),
            }));
            await app.ready();

            // Remote client attempting to spoof X-Forwarded-For: 127.0.0.1
            const spoofedRes = await app.inject({
                method: 'GET',
                url: '/whoami',
                remoteAddress: '203.0.113.99',
                headers: {
                    'x-forwarded-for': '127.0.0.1',
                },
            });
            expect(spoofedRes.json()).toEqual({ ip: '203.0.113.99' });

            // Local nginx on 127.0.0.1 forwarding real client IP
            const proxiedRes = await app.inject({
                method: 'GET',
                url: '/whoami',
                remoteAddress: '127.0.0.1',
                headers: {
                    'x-forwarded-for': '198.51.100.25',
                },
            });
            expect(proxiedRes.json()).toEqual({ ip: '198.51.100.25' });

            await app.close();
        });

        it('ignores CF-Connecting-IP unless CLOUDFLARE_PROXIED=true and header is a valid IP', () => {
            const req = {
                ip: '173.245.48.10',
                headers: {
                    'cf-connecting-ip': '203.0.113.88',
                },
            };

            // Default (CLOUDFLARE_PROXIED unset): ignores CF-Connecting-IP
            expect(resolveClientIp(req)).toBe('173.245.48.10');

            // Enabled with valid IP
            process.env.CLOUDFLARE_PROXIED = 'true';
            expect(resolveClientIp(req)).toBe('203.0.113.88');

            // Enabled with malformed/spoofed header -> falls back to request.ip
            expect(resolveClientIp({
                ip: '173.245.48.10',
                headers: { 'CF-Connecting-IP': '127.0.0.1, 203.0.113.88' },
            })).toBe('173.245.48.10');
        });
    });

    describe('/trustedip slash command handler', () => {
        function createMockInteraction(subcommand: string, ipOption?: string): any {
            return {
                user: {
                    id: 'admin-1',
                    tag: 'RootAdmin#0001',
                    username: 'RootAdmin',
                },
                options: {
                    getSubcommand: jest.fn().mockReturnValue(subcommand),
                    getString: jest.fn().mockReturnValue(ipOption),
                },
                client: {
                    channels: {
                        fetch: jest.fn().mockResolvedValue(null),
                    },
                },
                deferReply: jest.fn().mockResolvedValue(undefined),
                editReply: jest.fn().mockResolvedValue(undefined),
                reply: jest.fn().mockResolvedValue(undefined),
            };
        }

        it('enforces checkAdminPermission (Root Admin only)', async () => {
            (adminCheck.checkAdminPermission as jest.Mock).mockResolvedValue(false);
            const interaction = createMockInteraction('list');

            await handleTrustedIpCommand(interaction);

            expect(adminCheck.checkAdminPermission).toHaveBeenCalledWith(interaction);
            expect(interaction.deferReply).not.toHaveBeenCalled();
            expect(interaction.editReply).not.toHaveBeenCalled();
        });

        it('handles /trustedip add, rejects 0.0.0.0/0, and posts audit note to logChannelId', async () => {
            const mockSend = jest.fn().mockResolvedValue(undefined);
            config.logChannelId = 'log-chan-123';

            const interaction = createMockInteraction('add', '203.0.113.5');
            interaction.client.channels.fetch.mockResolvedValue({ send: mockSend });

            await handleTrustedIpCommand(interaction);

            expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
            const replyArg = interaction.editReply.mock.calls[0][0];
            expect(replyArg.embeds).toHaveLength(1);
            expect(replyArg.embeds[0].toJSON().title).toContain('Trusted IP Added');
            expect(mockSend).toHaveBeenCalledTimes(1);

            // Reject 0.0.0.0/0
            const rejectInteraction = createMockInteraction('add', '0.0.0.0/0');
            await handleTrustedIpCommand(rejectInteraction);
            expect(rejectInteraction.editReply).toHaveBeenCalledWith({
                content: expect.stringContaining('Rejected'),
            });
        });

        it('handles /trustedip remove and clarifies env-backed entries', async () => {
            process.env.METRICS_ALLOWED_IPS = '10.0.0.5';
            await addTrustedIp('10.0.0.5', adminActor);

            const interaction = createMockInteraction('remove', '10.0.0.5');
            await handleTrustedIpCommand(interaction);

            const embedJson = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
            expect(embedJson.title).toContain('Trusted IP Removed');
            const envNoteField = embedJson.fields.find((f: any) => f.name.includes('Still Active via Environment'));
            expect(envNoteField).toBeDefined();

            // Env-only entry protection
            const envOnlyInteraction = createMockInteraction('remove', '10.0.0.5');
            await handleTrustedIpCommand(envOnlyInteraction);
            expect(envOnlyInteraction.editReply).toHaveBeenCalledWith({
                content: expect.stringContaining('METRICS_ALLOWED_IPS'),
            });
        });

        it('handles /trustedip list showing dynamic, env, and TRUST_PROXY mode', async () => {
            process.env.METRICS_ALLOWED_IPS = '10.20.30.40';
            process.env.TRUST_PROXY = '1';
            await addTrustedIp('198.51.100.0/24', adminActor);

            const interaction = createMockInteraction('list');
            await handleTrustedIpCommand(interaction);

            expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
            const embedJson = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
            expect(embedJson.title).toContain('Trusted IPs');
            const fieldsText = JSON.stringify(embedJson.fields);
            expect(fieldsText).toContain('198.51.100.0/24');
            expect(fieldsText).toContain('RootAdmin#0001');
            expect(fieldsText).toContain('10.20.30.40');
            expect(fieldsText).toContain('TRUST_PROXY');
        });
    });
});
