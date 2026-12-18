import jwt from 'jsonwebtoken';
import Fastify from 'fastify';
import { handleHealth } from '../health-cmd';
import { handleAdminCommand } from '../handler';
import { getCommandData } from '../../commandData';
import { config } from '../../../config';
import * as adminCheck from '../../../middleware/adminCheck';
import { verifyHealthAuthToken, registerHealthRoutes } from '../../../webhooks/health';

jest.mock('../../../index', () => ({
    client: { isReady: () => false },
}));

jest.mock('../../../middleware/adminCheck', () => ({
    checkAdminPermission: jest.fn(),
}));

jest.mock('../../../utils/logger', () => ({
    logger: {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

describe('/admin health command', () => {
    const savedEnv = { ...process.env };
    let savedWebhookSecret: string;
    let savedPublicUrl: string;
    let savedWebhookPort: number;
    let savedGuildId: string;

    function createMockInteraction(overrides: Record<string, any> = {}): any {
        return {
            user: {
                id: 'admin-user-123',
                tag: 'AdminUser#0001',
            },
            options: {
                getSubcommand: jest.fn().mockReturnValue('health'),
            },
            deferReply: jest.fn().mockResolvedValue(undefined),
            editReply: jest.fn().mockResolvedValue(undefined),
            reply: jest.fn().mockResolvedValue(undefined),
            followUp: jest.fn().mockResolvedValue(undefined),
            replied: false,
            deferred: false,
            ...overrides,
        };
    }

    beforeEach(() => {
        jest.clearAllMocks();
        process.env = { ...savedEnv };
        delete process.env.PUBLIC_URL;
        delete process.env.WEBHOOK_SECRET;

        savedWebhookSecret = config.webhookSecret;
        savedPublicUrl = config.publicUrl;
        savedWebhookPort = config.webhookPort;
        savedGuildId = config.guildId;

        config.webhookSecret = 'test-webhook-secret-xyz';
        config.publicUrl = '';
        config.webhookPort = 3000;
        config.guildId = 'guild-999';
        (adminCheck.checkAdminPermission as jest.Mock).mockResolvedValue(true);
    });

    afterEach(() => {
        config.webhookSecret = savedWebhookSecret;
        config.publicUrl = savedPublicUrl;
        config.webhookPort = savedWebhookPort;
        config.guildId = savedGuildId;
        process.env = { ...savedEnv };
    });

    it('stops early when checkAdminPermission returns false', async () => {
        (adminCheck.checkAdminPermission as jest.Mock).mockResolvedValue(false);
        const interaction = createMockInteraction();

        await handleHealth(interaction);

        expect(adminCheck.checkAdminPermission).toHaveBeenCalledWith(interaction);
        expect(interaction.deferReply).not.toHaveBeenCalled();
        expect(interaction.editReply).not.toHaveBeenCalled();
    });

    it('returns a clear error when WEBHOOK_SECRET is missing', async () => {
        config.webhookSecret = '';
        const interaction = createMockInteraction();

        await handleHealth(interaction);

        expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
        expect(interaction.editReply).toHaveBeenCalledWith({
            content: expect.stringContaining('WEBHOOK_SECRET is not configured'),
        });
    });

    it('uses config.publicUrl (trimming trailing slash) and signs a 1h health JWT', async () => {
        config.publicUrl = 'https://bot.example.com/';
        const interaction = createMockInteraction();

        await handleHealth(interaction);

        expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
        expect(interaction.editReply).toHaveBeenCalledTimes(1);

        const replyArg = interaction.editReply.mock.calls[0][0];
        expect(replyArg.embeds).toHaveLength(1);
        const embedJson = replyArg.embeds[0].toJSON();

        expect(embedJson.title).toContain('Health Diagnostics');
        expect(embedJson.description).toContain('1 hour');
        expect(embedJson.footer?.text).toContain('Do not share this link');

        const urlField = embedJson.fields?.find((f: any) => f.name.includes('Health URL'));
        expect(urlField).toBeDefined();

        const urlMatch = urlField.value.match(/\(https:\/\/bot\.example\.com\/health\/details\?token=([^)]+)\)/);
        expect(urlMatch).not.toBeNull();
        const token = urlMatch![1];

        const decoded = jwt.verify(token, 'test-webhook-secret-xyz') as any;
        expect(decoded.sub).toBe('admin-user-123');
        expect(decoded.guildId).toBe('guild-999');
        expect(decoded.type).toBe('health');
        expect(decoded.exp - decoded.iat).toBe(3600);

        expect(verifyHealthAuthToken(token)).toBe(true);

        const expiresField = embedJson.fields?.find((f: any) => f.name.includes('Expires'));
        expect(expiresField).toBeDefined();
        expect(expiresField.value).toMatch(/^<t:\d+:R>$/);
    });

    it('falls back to process.env.PUBLIC_URL and trims trailing slash', async () => {
        config.publicUrl = '';
        process.env.PUBLIC_URL = 'https://env.example.org///';
        const interaction = createMockInteraction();

        await handleHealth(interaction);

        const embedJson = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
        const urlField = embedJson.fields?.find((f: any) => f.name.includes('Health URL'));
        expect(urlField.value).toMatch(/\(https:\/\/env\.example\.org\/health\/details\?token=/);
    });

    it('falls back to http://localhost:<webhookPort> when no public URL is set', async () => {
        config.publicUrl = '';
        delete process.env.PUBLIC_URL;
        config.webhookPort = 4567;
        const interaction = createMockInteraction();

        await handleHealth(interaction);

        const embedJson = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
        const urlField = embedJson.fields?.find((f: any) => f.name.includes('Health URL'));
        expect(urlField.value).toMatch(/\(http:\/\/localhost:4567\/health\/details\?token=/);
    });

    it('handles unexpected errors gracefully via editReply', async () => {
        const signSpy = jest.spyOn(jwt, 'sign').mockImplementation(() => {
            throw new Error('sign failure');
        });
        const interaction = createMockInteraction();

        await handleHealth(interaction);

        expect(interaction.editReply).toHaveBeenCalledWith({
            content: expect.stringContaining('Failed to generate health diagnostics link: sign failure'),
        });
        signSpy.mockRestore();
    });

    describe('command registration & routing', () => {
        it('registers the health subcommand under /admin in commandData.ts', () => {
            const commands = getCommandData();
            const adminCmd = commands.find((cmd: any) => cmd.name === 'admin');
            expect(adminCmd).toBeDefined();

            const healthSub = (adminCmd as any).options?.find(
                (opt: any) => opt.name === 'health' && opt.type === 1
            );
            expect(healthSub).toBeDefined();
            expect(healthSub.description).toBeTruthy();
        });

        it('routes /admin health through handleAdminCommand', async () => {
            config.publicUrl = 'https://routed.example.com';
            const interaction = createMockInteraction();

            await handleAdminCommand(interaction);

            expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
            const embedJson = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
            const urlField = embedJson.fields?.find((f: any) => f.name.includes('Health URL'));
            expect(urlField.value).toContain('https://routed.example.com/health/details?token=');
        });
    });

    describe('401 HTML hint on /health/details', () => {
        it('tells admins they can run /admin health (or /admin dashboard) in Discord', async () => {
            const app = Fastify({ logger: false });
            registerHealthRoutes(app);
            await app.ready();

            const res = await app.inject({
                method: 'GET',
                url: '/health/details',
                headers: { accept: 'text/html' },
            });

            expect(res.statusCode).toBe(401);
            expect(res.body).toContain('Access Denied');
            expect(res.body).toContain('/admin health');
            expect(res.body).toContain('/admin dashboard');

            await app.close();
        });
    });
});
