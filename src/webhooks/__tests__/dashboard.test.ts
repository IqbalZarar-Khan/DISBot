import Fastify, { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';

const TEST_SECRET = 'test-dashboard-secret-key';

let mockTables: Record<string, any[]> = {};
let mockThrowOnTable: string | null = null;
let mockErrorOnTable: string | null = null;

jest.mock('../../config', () => ({
    config: {
        webhookSecret: TEST_SECRET,
        tierConfig: [
            { id: 'tier-gold', name: 'Gold', rank: 75 },
            { id: 'tier-cfg-only', name: 'Configured Only', rank: 50 },
        ],
    },
}));

jest.mock('../../database/supabase', () => ({
    getSupabase: () => ({
        from: (table: string) => {
            if (mockThrowOnTable === table) {
                throw new Error(`Simulated DB error on ${table}`);
            }
            const rows = mockTables[table] || [];
            const builder: any = {
                _rows: [...rows],
                select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
                    if (mockErrorOnTable === table) {
                        const errRes = Promise.resolve({ count: null, data: null, error: { message: `PostgREST error on ${table}` } });
                        if (opts?.head) return errRes;
                        builder._error = { message: `PostgREST error on ${table}` };
                        return builder;
                    }
                    if (opts?.head) {
                        return Promise.resolve({ count: rows.length, data: null, error: null });
                    }
                    return builder;
                },
                order: (col: string, opts?: { ascending?: boolean }) => {
                    const asc = opts?.ascending !== false;
                    builder._rows.sort((a: any, b: any) => {
                        const av = a[col] ?? 0;
                        const bv = b[col] ?? 0;
                        return asc ? (av > bv ? 1 : av < bv ? -1 : 0) : (av < bv ? 1 : av > bv ? -1 : 0);
                    });
                    return builder;
                },
                limit: (n: number) => {
                    builder._rows = builder._rows.slice(0, n);
                    return builder;
                },
                then: (resolve: any, reject: any) =>
                    Promise.resolve(
                        builder._error
                            ? { data: null, error: builder._error }
                            : { data: builder._rows, error: null }
                    ).then(resolve, reject),
            };
            return builder;
        },
    }),
}));

import { dashboardPlugin, getDashboardHTML } from '../dashboard';

function signToken(payload: Record<string, any> = { sub: 'admin-1', type: 'dashboard' }): string {
    return jwt.sign(payload, TEST_SECRET, { expiresIn: '1h' });
}

function extractInlineScripts(html: string): string[] {
    const scripts: string[] = [];
    const regex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(html)) !== null) {
        scripts.push(match[1]);
    }
    return scripts;
}

describe('dashboardPlugin', () => {
    let app: FastifyInstance;

    beforeEach(async () => {
        mockThrowOnTable = null;
        mockErrorOnTable = null;
        const now = Date.now();
        mockTables = {
            tracked_members: [
                {
                    member_id: 'm1',
                    full_name: 'Alice <Patron>',
                    current_tier_id: 'tier-diamond',
                    joined_at: now - 2 * 86400_000,
                    updated_at: now - 3600_000,
                },
                {
                    member_id: 'm2',
                    full_name: 'Bob',
                    current_tier_id: 'tier-gold',
                    joined_at: new Date(now - 5 * 86400_000).toISOString(),
                    updated_at: now - 7200_000,
                },
                {
                    member_id: 'm3',
                    full_name: 'Charlie',
                    current_tier_id: null,
                    joined_at: now - 45 * 86400_000, // older than 30d
                    updated_at: now - 86400_000,
                },
            ],
            tracked_posts: [{ post_id: 'p1' }, { post_id: 'p2' }],
            tier_mappings: [
                { tier_id: 'tier-diamond', tier_name: 'Diamond (Old)' },
            ],
            role_mappings: [
                { tier_id: 'tier-diamond', tier_name: 'Diamond VIP' },
            ],
        };

        app = Fastify({ logger: false });
        await app.register(dashboardPlugin, { prefix: '/dashboard' });
        await app.ready();
    });

    afterEach(async () => {
        await app.close();
    });

    describe('authentication', () => {
        it('rejects requests without a token with 401', async () => {
            const res = await app.inject({ method: 'GET', url: '/dashboard' });
            expect(res.statusCode).toBe(401);
            expect(res.body).toContain('Access Denied');
        });

        it('rejects invalid or wrong-type tokens with 401', async () => {
            const badToken = signToken({ sub: 'user', type: 'not-dashboard' });
            const res1 = await app.inject({ method: 'GET', url: `/dashboard?token=${badToken}` });
            expect(res1.statusCode).toBe(401);

            const res2 = await app.inject({ method: 'GET', url: '/dashboard/data/overview?token=invalid.jwt' });
            expect(res2.statusCode).toBe(401);
        });
    });

    describe('HTML SPA (disbot_analytics.html integration)', () => {
        it('serves the analytics UI with valid JWT and valid inline JS', async () => {
            const token = signToken();
            const res = await app.inject({ method: 'GET', url: `/dashboard?token=${token}` });
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toContain('text/html');

            // Verify key disbot_analytics.html elements & controls exist
            expect(res.body).toContain('DISBot Analytics');
            expect(res.body).toContain('id="tier-donut"');
            expect(res.body).toContain('id="tier-legend"');
            expect(res.body).toContain('id="growth-chart"');
            expect(res.body).toContain('id="activity-tbody"');
            expect(res.body).toContain('id="activity-search"');
            expect(res.body).toContain('id="clear-tier-filter"');
            expect(res.body).toContain('data-range="7d"');
            expect(res.body).toContain('data-range="30d"');
            expect(res.body).toContain('data-range="90d"');
            expect(res.body).toContain('tailwind.config');

            // Verify all inline scripts parse cleanly with no JS syntax errors
            const scripts = extractInlineScripts(res.body);
            expect(scripts.length).toBeGreaterThanOrEqual(2);
            for (const code of scripts) {
                expect(() => new Function(code)).not.toThrow();
            }

            // Verify every document.getElementById('...') in the app script exists in the HTML
            const appScript = scripts[scripts.length - 1];
            const idMatches = appScript.matchAll(/getElementById\(['"]([a-zA-Z0-9_-]+)['"]\)/g);
            for (const m of idMatches) {
                expect(res.body).toContain(`id="${m[1]}"`);
            }
        });

        it('safely serializes special characters and </script> tags in token', () => {
            const html = getDashboardHTML("abc';</script><script>alert(1);//");
            expect(html).not.toContain("const TOKEN = 'abc'");
            expect(html).not.toContain('abc\';</script>');
            expect(html).toContain('\\u003c/script\\u003e');
        });
    });

    describe('data endpoints', () => {
        it('GET /dashboard/data/overview returns counts and 30d delta', async () => {
            const token = signToken();
            const res = await app.inject({ method: 'GET', url: `/dashboard/data/overview?token=${token}` });
            expect(res.statusCode).toBe(200);
            expect(res.json()).toEqual({
                totalMembers: 3,
                totalPosts: 2,
                activeTiers: 1,
                roleMappings: 1,
                recentMembers30d: 2,
                totalTiers: 2,
            });
        });

        it('GET /dashboard/data/tiers resolves names with role_mappings override and config fallback', async () => {
            const token = signToken();
            const res = await app.inject({ method: 'GET', url: `/dashboard/data/tiers?token=${token}` });
            expect(res.statusCode).toBe(200);
            const tiers = res.json();
            expect(tiers).toHaveLength(3);
            expect(tiers).toEqual(
                expect.arrayContaining([
                    { tierId: 'tier-diamond', tierName: 'Diamond VIP', count: 1 },
                    { tierId: 'tier-gold', tierName: 'Gold', count: 1 },
                    { tierId: 'free', tierName: 'Free', count: 1 },
                ])
            );
        });

        it('GET /dashboard/data/growth supports 7d, 30d, and 90d ranges', async () => {
            const token = signToken();

            const res7 = await app.inject({ method: 'GET', url: `/dashboard/data/growth?token=${token}&range=7d` });
            expect(res7.statusCode).toBe(200);
            const body7 = res7.json();
            expect(body7.labels).toHaveLength(7);
            expect(body7.newPerDay).toHaveLength(7);
            expect(body7.cumulative).toHaveLength(7);
            // m3 joined 45d ago (baseline=1), m1 and m2 joined within 7d -> final cumulative is 3
            expect(body7.cumulative[0]).toBeGreaterThanOrEqual(1);
            expect(body7.cumulative[body7.cumulative.length - 1]).toBe(3);

            const res30 = await app.inject({ method: 'GET', url: `/dashboard/data/growth?token=${token}` });
            expect(res30.json().labels).toHaveLength(30);

            const res90 = await app.inject({ method: 'GET', url: `/dashboard/data/growth?token=${token}&range=90d` });
            expect(res90.json().labels).toHaveLength(90);
            expect(res90.json().cumulative[res90.json().cumulative.length - 1]).toBe(3);
        });

        it('GET /dashboard/data/growth returns empty arrays cleanly when there are no members', async () => {
            mockTables.tracked_members = [];
            const token = signToken();
            const res = await app.inject({ method: 'GET', url: `/dashboard/data/growth?token=${token}&range=30d` });
            expect(res.statusCode).toBe(200);
            expect(res.json()).toEqual({ labels: [], newPerDay: [], cumulative: [] });
        });

        it('GET /dashboard/data/recent enriches members with tier_name and defaults null tier to free', async () => {
            const token = signToken();
            const res = await app.inject({ method: 'GET', url: `/dashboard/data/recent?token=${token}` });
            expect(res.statusCode).toBe(200);
            const rows = res.json();
            expect(rows).toHaveLength(3);
            expect(rows[0].tier_name).toBe('Diamond VIP');
            expect(rows[1].tier_name).toBe('Gold');
            expect(rows[2].current_tier_id).toBe('free');
            expect(rows[2].tier_name).toBe('Free');
        });

        it('returns 500 when Supabase throws', async () => {
            mockThrowOnTable = 'tracked_members';
            const token = signToken();
            const res = await app.inject({ method: 'GET', url: `/dashboard/data/overview?token=${token}` });
            expect(res.statusCode).toBe(500);
            expect(res.json().error).toContain('Simulated DB error');
        });

        it('returns 500 when Supabase resolves with an error object', async () => {
            mockErrorOnTable = 'tracked_members';
            const token = signToken();
            const res = await app.inject({ method: 'GET', url: `/dashboard/data/tiers?token=${token}` });
            expect(res.statusCode).toBe(500);
            expect(res.json().error).toContain('PostgREST error on tracked_members');
        });

        it('merges null, empty, and case-variant free tier IDs into a single free tier', async () => {
            mockTables.tracked_members = [
                { member_id: 'f1', full_name: 'One', current_tier_id: null, joined_at: Date.now(), updated_at: Date.now() },
                { member_id: 'f2', full_name: 'Two', current_tier_id: 'Free', joined_at: Date.now(), updated_at: Date.now() },
                { member_id: 'f3', full_name: 'Three', current_tier_id: '  ', joined_at: Date.now(), updated_at: Date.now() },
            ];
            const token = signToken();
            const tiersRes = await app.inject({ method: 'GET', url: `/dashboard/data/tiers?token=${token}` });
            expect(tiersRes.statusCode).toBe(200);
            expect(tiersRes.json()).toEqual([{ tierId: 'free', tierName: 'Free', count: 3 }]);

            const recentRes = await app.inject({ method: 'GET', url: `/dashboard/data/recent?token=${token}` });
            expect(recentRes.statusCode).toBe(200);
            for (const row of recentRes.json()) {
                expect(row.current_tier_id).toBe('free');
                expect(row.tier_name).toBe('Free');
            }
        });
    });
});
