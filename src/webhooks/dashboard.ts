import { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { getSupabase } from '../database/supabase';
import { checkAuthRateLimit, clearAuthFailures, recordAuthFailure } from '../auth/rateLimiter';
import { resolveClientIp } from '../auth/trustedIps';
import { redactSecrets } from '../utils/redact';
import {
    DashboardOverviewData,
    DashboardOverviewDependencies,
    getDashboardOverviewData,
} from './dashboardOverview';

export interface AnalyticsOverviewCounts {
    totalMembers: number;
    totalPosts: number;
    activeTiers: number;
    roleMappings: number;
    recentMembers30d: number;
    totalTiers: number;
}

export interface CombinedDashboardOverviewResponse extends AnalyticsOverviewCounts {
    analyticsAvailable: boolean;
    analyticsError?: string;
    telemetry: DashboardOverviewData;
}

export type DashboardRequestVerifier = (request: FastifyRequest) => boolean | Promise<boolean>;

/**
 * Extract dashboard token from `Authorization: Bearer <token>` header or `?token=` query param.
 */
export function extractDashboardToken(request: FastifyRequest): string {
    const authHeader = request.headers['authorization'];
    if (typeof authHeader === 'string') {
        const match = authHeader.match(/^Bearer\s+(.+)$/i);
        if (match && match[1]) {
            return match[1].trim();
        }
    }

    const query = (request.query || {}) as Record<string, unknown>;
    if (typeof query.token === 'string' && query.token.trim()) {
        return query.token.trim();
    }

    return '';
}

/**
 * Verify dashboard JWT token.
 * Returns the payload if valid, null otherwise.
 */
export function verifyDashboardToken(token: string): any {
    if (!token) return null;
    try {
        const secret = (config.webhookSecret || process.env.WEBHOOK_SECRET || '').trim();
        if (!secret) return null;
        const payload = jwt.verify(token, secret, { algorithms: ['HS256'] }) as any;
        if (payload?.type !== 'dashboard') return null;
        return payload;
    } catch {
        return null;
    }
}

function normalizeTierId(tierId: unknown): string {
    const raw = typeof tierId === 'string' ? tierId.trim() : '';
    if (!raw || raw.toLowerCase() === 'free') return 'free';
    return raw;
}

function assertSupabaseOk(res: { error?: { message?: string } | null } | null | undefined, context: string): void {
    if (res?.error) {
        throw new Error(res.error.message || `Supabase query failed (${context})`);
    }
}

function buildTierNameMap(
    tMappings: Array<{ tier_id: string; tier_name: string }> | null | undefined,
    rMappings: Array<{ tier_id: string; tier_name: string }> | null | undefined
): Record<string, string> {
    const nameMap: Record<string, string> = { free: 'Free', Free: 'Free' };
    for (const t of config.tierConfig || []) {
        if (t.id && t.name) nameMap[t.id] = t.name;
    }
    for (const m of tMappings || []) nameMap[m.tier_id] = m.tier_name;
    for (const m of rMappings || []) nameMap[m.tier_id] = m.tier_name; // role_mappings overrides as it's newer
    return nameMap;
}

function parseTimestampMs(val: unknown): number {
    if (typeof val === 'number') return val;
    if (typeof val === 'string') {
        const num = Number(val);
        if (Number.isFinite(num) && /^\d+$/.test(val.trim())) return num;
        return Date.parse(val);
    }
    return NaN;
}

export async function fetchAnalyticsOverviewCounts(): Promise<AnalyticsOverviewCounts> {
    const supabase = getSupabase();

    const membersCountRes = await supabase
        .from('tracked_members')
        .select('*', { count: 'exact', head: true });
    assertSupabaseOk(membersCountRes, 'tracked_members count');

    const postsCountRes = await supabase
        .from('tracked_posts')
        .select('*', { count: 'exact', head: true });
    assertSupabaseOk(postsCountRes, 'tracked_posts count');

    const tiersCountRes = await supabase
        .from('tier_mappings')
        .select('*', { count: 'exact', head: true });
    assertSupabaseOk(tiersCountRes, 'tier_mappings count');

    const roleCountRes = await supabase
        .from('role_mappings')
        .select('*', { count: 'exact', head: true });
    assertSupabaseOk(roleCountRes, 'role_mappings count');

    const memberDatesRes = await supabase
        .from('tracked_members')
        .select('joined_at');
    assertSupabaseOk(memberDatesRes, 'tracked_members joined_at');

    const totalMembers = membersCountRes.count || 0;
    const totalPosts = postsCountRes.count || 0;
    const activeTiers = tiersCountRes.count || 0;
    const roleMappings = roleCountRes.count || 0;

    const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    let recentMembers30d = 0;
    for (const m of memberDatesRes.data || []) {
        const ts = parseTimestampMs(m.joined_at);
        if (Number.isFinite(ts) && ts >= thirtyDaysAgo) {
            recentMembers30d++;
        }
    }

    const totalTiers = Math.max(activeTiers, (config.tierConfig || []).length);

    return {
        totalMembers,
        totalPosts,
        activeTiers,
        roleMappings,
        recentMembers30d,
        totalTiers,
    };
}

/**
 * Build the combined analytics + live system telemetry payload.
 * Gracefully degrades analytics DB counts if the database query fails while always returning live telemetry.
 */
export async function buildCombinedDashboardOverview(
    deps: DashboardOverviewDependencies = {}
): Promise<CombinedDashboardOverviewResponse> {
    const [analyticsResult, telemetry] = await Promise.all([
        fetchAnalyticsOverviewCounts()
            .then((counts) => ({ ok: true as const, counts }))
            .catch((err: unknown) => ({
                ok: false as const,
                error: err instanceof Error ? err.message : 'Database query failed',
            })),
        getDashboardOverviewData(deps),
    ]);

    if (analyticsResult.ok) {
        return {
            ...analyticsResult.counts,
            analyticsAvailable: true,
            telemetry,
        };
    }

    return {
        totalMembers: 0,
        totalPosts: 0,
        activeTiers: 0,
        roleMappings: 0,
        recentMembers30d: 0,
        totalTiers: (config.tierConfig || []).length,
        analyticsAvailable: false,
        analyticsError: redactSecrets(analyticsResult.error),
        telemetry,
    };
}

/**
 * Shared route handler for `/dashboard/data/system` and `/api/dashboard/overview`.
 */
export async function handleOverviewRoute(
    _request: FastifyRequest,
    reply: FastifyReply,
    deps: DashboardOverviewDependencies = {}
): Promise<FastifyReply> {
    const payload = await buildCombinedDashboardOverview(deps);
    return reply.send(payload);
}

/**
 * Mount `/api/dashboard/overview` on the root Fastify instance for external/SPA consumers.
 */
export function registerDashboardApiRoutes(
    fastify: FastifyInstance,
    verifyFn?: DashboardRequestVerifier,
    deps: DashboardOverviewDependencies = {}
): void {
    fastify.get('/api/dashboard/overview', async (request: FastifyRequest, reply: FastifyReply) => {
        const clientIp = resolveClientIp({
            ip: request.ip || '',
            headers: (request.headers || {}) as Record<string, unknown>,
        });
        const rateLimit = await checkAuthRateLimit(clientIp);
        if (!rateLimit.allowed) {
            reply.header('Retry-After', String(rateLimit.retryAfterSec));
            reply.header('Cache-Control', 'no-store');
            return reply.code(429).send({
                error: 'Too Many Requests',
                retryAfter: rateLimit.retryAfterSec,
            });
        }

        const authorized = verifyFn
            ? await verifyFn(request)
            : Boolean(verifyDashboardToken(extractDashboardToken(request)));

        if (!authorized) {
            await recordAuthFailure(clientIp);
            reply.header('Cache-Control', 'no-store');
            return reply.code(401).send({ error: 'Unauthorized' });
        }

        await clearAuthFailures(clientIp);
        reply.header('Cache-Control', 'no-store');
        return handleOverviewRoute(request, reply, deps);
    });
}

function sendUnauthorizedHtml(reply: FastifyReply): FastifyReply {
    reply.header('Cache-Control', 'no-store');
    return reply.code(401).type('text/html').send(`
        <html><body style="background:#0E0D15;color:#E5E0EC;font-family:'Instrument Sans',system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
        <div style="text-align:center;background:#1C1B23;border:1px solid #35343D;border-radius:12px;padding:2rem 2.5rem;max-width:420px">
            <h1 style="color:#FFB4AB;margin:0 0 0.75rem 0;font-size:1.35rem">🔒 Access Denied</h1>
            <p style="color:#C9C4D6;margin:0 0 0.5rem 0">This dashboard link is invalid or expired.</p>
            <p style="color:#928EA0;font-size:0.9rem;margin:0">Use <code>/admin dashboard</code> in Discord to generate a new link.</p>
        </div></body></html>
    `);
}

function sendRateLimitedHtml(reply: FastifyReply, retryAfterSec: number): FastifyReply {
    reply.header('Retry-After', String(retryAfterSec));
    reply.header('Cache-Control', 'no-store');
    return reply.code(429).type('text/html; charset=utf-8').send(`
        <html><body style="background:#0E0D15;color:#E5E0EC;font-family:'Instrument Sans',system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
        <div style="text-align:center;background:#1C1B23;border:1px solid #35343D;border-radius:12px;padding:2rem 2.5rem;max-width:420px">
            <h1 style="color:#FFB4AB;margin:0 0 0.75rem 0;font-size:1.35rem">⏳ Too Many Requests</h1>
            <p style="color:#C9C4D6;margin:0 0 0.5rem 0">Too many failed authentication attempts.</p>
            <p style="color:#928EA0;font-size:0.9rem;margin:0">Please try again in ${retryAfterSec} seconds.</p>
        </div></body></html>
    `);
}

/**
 * Dashboard Fastify plugin.
 * Serves the DISBot Analytics, Health & Metrics SPA gated by JWT (`Authorization: Bearer` or `?token=`).
 */
export const dashboardPlugin: FastifyPluginAsync = async (fastify, _opts) => {

    // Auth hook for all dashboard routes
    fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        const clientIp = resolveClientIp({
            ip: request.ip || '',
            headers: (request.headers || {}) as Record<string, unknown>,
        });
        const requestPath = request.url.split('?')[0];
        const isDataRoute = requestPath.includes('/data/');

        const rateLimit = await checkAuthRateLimit(clientIp);
        if (!rateLimit.allowed) {
            reply.header('Retry-After', String(rateLimit.retryAfterSec));
            reply.header('Cache-Control', 'no-store');
            if (isDataRoute) {
                return reply.code(429).send({
                    error: 'Too Many Requests',
                    retryAfter: rateLimit.retryAfterSec,
                });
            }
            return sendRateLimitedHtml(reply, rateLimit.retryAfterSec);
        }

        const token = extractDashboardToken(request);

        if (!token || !verifyDashboardToken(token)) {
            await recordAuthFailure(clientIp);
            reply.header('Cache-Control', 'no-store');
            if (isDataRoute) {
                return reply.code(401).send({ error: 'Unauthorized' });
            }
            return sendUnauthorizedHtml(reply);
        }

        await clearAuthFailures(clientIp);
        reply.header('Cache-Control', 'no-store');
    });

    // ── API Endpoints ──────────────────────────────────────

    fastify.get('/data/overview', async (_request: FastifyRequest, reply: FastifyReply) => {
        try {
            const overview = await fetchAnalyticsOverviewCounts();
            return reply.send(overview);
        } catch (err: any) {
            return reply.code(500).send({ error: redactSecrets(err?.message || 'Internal server error') });
        }
    });

    fastify.get('/data/system', async (request: FastifyRequest, reply: FastifyReply) => {
        return handleOverviewRoute(request, reply);
    });

    fastify.get('/data/tiers', async (_request: FastifyRequest, reply: FastifyReply) => {
        try {
            const supabase = getSupabase();

            const membersRes = await supabase
                .from('tracked_members')
                .select('current_tier_id');
            assertSupabaseOk(membersRes, 'tracked_members current_tier_id');

            const tierCounts: Record<string, number> = {};
            for (const m of (membersRes.data || [])) {
                const tid = normalizeTierId(m.current_tier_id);
                tierCounts[tid] = (tierCounts[tid] || 0) + 1;
            }

            const tMappingsRes = await supabase.from('tier_mappings').select('tier_id, tier_name');
            assertSupabaseOk(tMappingsRes, 'tier_mappings');
            const rMappingsRes = await supabase.from('role_mappings').select('tier_id, tier_name');
            assertSupabaseOk(rMappingsRes, 'role_mappings');
            const nameMap = buildTierNameMap(tMappingsRes.data, rMappingsRes.data);

            const result = Object.entries(tierCounts).map(([id, count]) => ({
                tierId: id,
                tierName: nameMap[id] || id,
                count,
            })).sort((a, b) => b.count - a.count);

            return reply.send(result);
        } catch (err: any) {
            return reply.code(500).send({ error: redactSecrets(err?.message || 'Internal server error') });
        }
    });

    fastify.get('/data/growth', async (request: FastifyRequest, reply: FastifyReply) => {
        try {
            const supabase = getSupabase();
            const query = (request.query || {}) as Record<string, string>;
            const days = query.range === '7d' ? 7 : query.range === '90d' ? 90 : 30;

            const membersRes = await supabase
                .from('tracked_members')
                .select('joined_at, updated_at')
                .order('joined_at', { ascending: true });
            assertSupabaseOk(membersRes, 'tracked_members growth');
            const members = membersRes.data;

            if (!members || members.length === 0) {
                return reply.send({ labels: [], newPerDay: [], cumulative: [] });
            }

            const nowDate = new Date();
            const todayUtcMs = Date.UTC(
                nowDate.getUTCFullYear(),
                nowDate.getUTCMonth(),
                nowDate.getUTCDate()
            );
            const startDayMs = todayUtcMs - (days - 1) * 24 * 60 * 60 * 1000;
            const dailyCounts: Record<string, number> = {};

            for (let i = 0; i < days; i++) {
                const key = new Date(startDayMs + i * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
                dailyCounts[key] = 0;
            }

            let baselineTotal = 0;
            for (const m of members) {
                const ts = parseTimestampMs(m.joined_at);
                if (!Number.isFinite(ts)) continue;
                if (ts < startDayMs) {
                    baselineTotal++;
                } else {
                    const key = new Date(ts).toISOString().split('T')[0];
                    if (dailyCounts[key] !== undefined) {
                        dailyCounts[key]++;
                    }
                }
            }

            const labels = Object.keys(dailyCounts);
            const data = Object.values(dailyCounts);

            const cumulative: number[] = [];
            let total = baselineTotal;
            for (const d of data) {
                total += d;
                cumulative.push(total);
            }

            return reply.send({ labels, newPerDay: data, cumulative });
        } catch (err: any) {
            return reply.code(500).send({ error: redactSecrets(err?.message || 'Internal server error') });
        }
    });

    fastify.get('/data/recent', async (_request: FastifyRequest, reply: FastifyReply) => {
        try {
            const supabase = getSupabase();

            const membersRes = await supabase
                .from('tracked_members')
                .select('*')
                .order('updated_at', { ascending: false })
                .limit(20);
            assertSupabaseOk(membersRes, 'tracked_members recent');

            const tMappingsRes = await supabase.from('tier_mappings').select('tier_id, tier_name');
            assertSupabaseOk(tMappingsRes, 'tier_mappings');
            const rMappingsRes = await supabase.from('role_mappings').select('tier_id, tier_name');
            assertSupabaseOk(rMappingsRes, 'role_mappings');
            const nameMap = buildTierNameMap(tMappingsRes.data, rMappingsRes.data);

            const enrichedMembers = (membersRes.data || []).map(m => {
                const tid = normalizeTierId(m.current_tier_id);
                return {
                    ...m,
                    current_tier_id: tid,
                    tier_name: nameMap[tid] || tid || 'Free',
                };
            });

            return reply.send(enrichedMembers);
        } catch (err: any) {
            return reply.code(500).send({ error: redactSecrets(err?.message || 'Internal server error') });
        }
    });

    // ── SPA HTML ────────────────────────────────────────────────

    fastify.get('/', async (_request: FastifyRequest, reply: FastifyReply) => {
        // Never embed the raw request token in server-rendered HTML; client JS reads ?token= from location.search.
        return reply.type('text/html; charset=utf-8').send(getDashboardHTML(''));
    });
};

export function getDashboardHTML(token: string = ''): string {
    const serializedToken = JSON.stringify(token || '')
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e');
    return `<!DOCTYPE html><html lang="en"><head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>DISBot Analytics</title>
  <script src="https://cdn.tailwindcss.com?plugins=forms,container-queries"></script>
  <script id="tailwind-config">/** @type {import('tailwindcss').Config} */
globalThis.tailwind = globalThis.tailwind || {};
globalThis.tailwind.config = {
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        'primary': '#C7BFFF',
        'on-primary': '#2B009E',
        'primary-container': '#432AB6',
        'on-primary-container': '#E5DEFF',
        'secondary': '#C7BFFD',
        'on-secondary': '#30295C',
        'secondary-container': '#494277',
        'on-secondary-container': '#E5DEFF',
        'tertiary': '#FFB869',
        'on-tertiary': '#482900',
        'tertiary-container': '#683D00',
        'on-tertiary-container': '#FFDCBB',
        'accent': '#7C6AF2',
        'on-accent': '#151515',
        'success': '#22C55E',
        'on-success': '#052E16',
        'success-container': '#14532D',
        'on-success-container': '#BBF7D0',
        'error': '#FFB4AB',
        'on-error': '#690005',
        'error-container': '#93000A',
        'on-error-container': '#FFDAD6',
        'background': '#0E0D15',
        'on-background': '#E5E0EC',
        'surface': '#14121A',
        'on-surface': '#E5E0EC',
        'surface-container-lowest': '#0E0D15',
        'surface-container-low': '#1C1B23',
        'surface-container': '#201F27',
        'surface-container-high': '#2A2932',
        'surface-container-highest': '#35343D',
        'on-surface-variant': '#C9C4D6',
        'outline': '#928EA0',
        'outline-variant': '#35343D',
        'chart-violet': '#8F7FFF',
        'chart-indigo': '#6B72FF',
        'chart-sky': '#38BDF8',
        'chart-cyan': '#22D3EE',
        'chart-teal': '#2DD4BF',
        'chart-emerald': '#22C55E',
        'chart-amber': '#FBBF24',
      },
      borderRadius: {
        'sm': '6px',
        'DEFAULT': '8px',
        'md': '12px',
        'lg': '16px',
        'full': '9999px',
      },
      spacing: {
        'gutter-xs': '4px',
        'gutter-sm': '8px',
        'gutter-md': '16px',
        'gutter-lg': '20px',
        'gutter-xl': '24px',
        'section': '32px',
        'page-margin': '16px',
      },
      fontFamily: {
        'display': ['"Jost"', 'sans-serif'],
        'headline': ['"Jost"', 'sans-serif'],
        'title': ['"Instrument Sans"', 'sans-serif'],
        'body': ['"Instrument Sans"', 'sans-serif'],
        'label': ['"Instrument Sans"', 'sans-serif'],
        'mono': ['"Source Code Pro"', 'monospace'],
      },
      fontSize: {
        'display-md': ['32px', { lineHeight: '38px', letterSpacing: '-0.5px', fontWeight: '600' }],
        'display-md-mobile': ['26px', { lineHeight: '32px', letterSpacing: '-0.25px', fontWeight: '600' }],
        'headline-lg': ['22px', { lineHeight: '28px', letterSpacing: '-0.25px', fontWeight: '600' }],
        'headline-md': ['18px', { lineHeight: '24px', letterSpacing: '0px', fontWeight: '600' }],
        'title-md': ['15px', { lineHeight: '20px', letterSpacing: '0px', fontWeight: '600' }],
        'body-md': ['14px', { lineHeight: '20px', letterSpacing: '0px', fontWeight: '400' }],
        'body-sm': ['13px', { lineHeight: '18px', letterSpacing: '0px', fontWeight: '400' }],
        'label-lg': ['13px', { lineHeight: '18px', letterSpacing: '0.1px', fontWeight: '600' }],
        'label-md': ['12px', { lineHeight: '16px', letterSpacing: '0.2px', fontWeight: '500' }],
        'label-sm': ['11px', { lineHeight: '14px', letterSpacing: '0.4px', fontWeight: '600' }],
        'mono-sm': ['12px', { lineHeight: '16px', letterSpacing: '0px', fontWeight: '500' }],
      },
      transitionDuration: {
        'state-change': '120ms',
        'surface-enter': '200ms',
      },
      transitionDelay: {
        'state-change': '0ms',
        'surface-enter': '0ms',
      },
      transitionTimingFunction: {
        'state-change': 'ease-out',
        'surface-enter': 'cubic-bezier(0.2, 0, 0, 1)',
      },
    },
  },
};
if (typeof module !== 'undefined') module.exports = globalThis.tailwind.config;
</script>
  <link href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600;700&amp;family=Jost:wght@500;600;700&amp;family=Source+Code+Pro:wght@500;600&amp;display=swap" rel="stylesheet">
  <link href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:wght,FILL@100..700,0..1&amp;display=block" rel="stylesheet">
  <style>
    .material-symbols-outlined {
      display: inline-block;
      width: 1em;
      height: 1em;
      line-height: 1 !important;
      box-sizing: content-box;
      overflow: hidden;
      white-space: nowrap;
      direction: ltr;
      vertical-align: middle;
    }
    [hidden] { display: none !important; }
    @keyframes spin {
      to { transform: rotate(360deg); }
    }
    .animate-spin-slow {
      animation: spin 0.9s linear infinite;
    }
  </style>
</head>
<body class="bg-background text-on-background font-body antialiased selection:bg-primary-container selection:text-on-primary-container">
  <div class="min-h-screen flex flex-col">

    <!-- Top Header -->
    <header class="sticky top-0 z-20 bg-surface border-b border-outline-variant">
      <div class="max-w-7xl mx-auto px-4 sm:px-6 py-gutter-md flex flex-col gap-gutter-sm">
        <div class="flex flex-wrap items-center justify-between gap-gutter-md">
          <div class="flex items-center gap-gutter-sm sm:gap-gutter-md min-w-0">
            <div class="w-9 h-9 shrink-0 rounded bg-primary-container text-on-primary-container border border-outline-variant flex items-center justify-center" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
                <rect x="2.5" y="10.5" width="3.5" height="7" rx="1" fill="currentColor" opacity="0.65"></rect>
                <rect x="8.25" y="5.5" width="3.5" height="12" rx="1" fill="currentColor"></rect>
                <rect x="14" y="2.5" width="3.5" height="15" rx="1" fill="#22C55E"></rect>
              </svg>
            </div>
            <div class="flex items-center gap-gutter-sm flex-wrap">
              <h1 data-design-text-token="headline-lg" class="font-headline text-headline-lg text-on-surface">DISBot Analytics</h1>
              <span id="status-badge" data-component-id="badge-success" data-component-type="badge" data-component-variant="success" role="status" class="inline-flex items-center gap-gutter-xs rounded-full bg-surface-container-high text-on-surface-variant px-gutter-sm py-gutter-xs">
                <span id="status-dot" class="w-2 h-2 rounded-full bg-primary" aria-hidden="true"></span>
                <span id="status-text" data-design-text-token="label-sm" class="font-label text-label-sm uppercase">LOADING</span>
              </span>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-gutter-sm sm:gap-gutter-md">
            <!-- Auto-Refresh Toggle -->
            <button id="auto-refresh-toggle" type="button" aria-pressed="true" class="inline-flex items-center gap-gutter-xs rounded bg-surface-container-low border border-outline-variant px-gutter-sm py-gutter-xs font-label text-label-md text-on-surface-variant transition-colors duration-state-change ease-state-change hover:bg-surface-container-high hover:text-on-surface">
              <span id="auto-refresh-dot" class="w-2 h-2 rounded-full bg-success" aria-hidden="true"></span>
              <span id="auto-refresh-label" class="tabular-nums">Auto: 30s</span>
            </button>

            <span data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface-variant tabular-nums">Updated: <span id="last-updated-time">—</span></span>

            <button id="refresh-btn" data-component-id="button-icon" data-component-type="button" data-component-variant="icon" type="button" aria-label="Refresh dashboard" class="inline-flex items-center justify-center gap-gutter-xs h-9 px-gutter-sm rounded bg-surface-container-low text-on-surface-variant border border-outline-variant transition-colors duration-state-change ease-state-change hover:bg-surface-container-high hover:text-on-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
              <span id="refresh-icon" class="material-symbols-outlined text-headline-md">refresh</span>
              <span class="hidden sm:inline font-label text-label-md">Refresh</span>
            </button>
          </div>
        </div>

        <!-- Tab Navigation -->
        <nav aria-label="Dashboard sections" class="flex items-center overflow-x-auto pb-0.5 -mx-1 px-1">
          <div role="tablist" class="inline-flex items-center rounded bg-surface-container-low border border-outline-variant p-gutter-xs gap-gutter-xs min-w-max">
            <button id="tab-btn-overview" role="tab" type="button" aria-selected="true" aria-controls="panel-overview" data-tab="overview" class="tab-btn inline-flex items-center gap-gutter-xs rounded-sm px-gutter-md py-gutter-xs font-label text-label-md bg-primary text-on-primary transition-colors duration-state-change ease-state-change">
              <span class="material-symbols-outlined text-title-md" aria-hidden="true">dashboard</span>
              <span>Overview</span>
            </button>
            <button id="tab-btn-health" role="tab" type="button" aria-selected="false" aria-controls="panel-health" data-tab="health" class="tab-btn inline-flex items-center gap-gutter-xs rounded-sm px-gutter-md py-gutter-xs font-label text-label-md text-on-surface-variant hover:text-on-surface hover:bg-surface-container transition-colors duration-state-change ease-state-change">
              <span class="material-symbols-outlined text-title-md" aria-hidden="true">health_and_safety</span>
              <span>Health</span>
              <span id="tab-health-dot" class="w-2 h-2 rounded-full bg-outline" aria-hidden="true"></span>
            </button>
            <button id="tab-btn-metrics" role="tab" type="button" aria-selected="false" aria-controls="panel-metrics" data-tab="metrics" class="tab-btn inline-flex items-center gap-gutter-xs rounded-sm px-gutter-md py-gutter-xs font-label text-label-md text-on-surface-variant hover:text-on-surface hover:bg-surface-container transition-colors duration-state-change ease-state-change">
              <span class="material-symbols-outlined text-title-md" aria-hidden="true">analytics</span>
              <span>Metrics</span>
            </button>
          </div>
        </nav>
      </div>
    </header>

    <!-- Main Content -->
    <main class="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-gutter-xl flex flex-col gap-gutter-xl">

      <!-- ════════════════════ OVERVIEW TAB ════════════════════ -->
      <div id="panel-overview" role="tabpanel" aria-labelledby="tab-btn-overview" class="flex flex-col gap-gutter-xl">

        <!-- Section Error Banners -->
        <div id="analytics-error-banner" hidden role="alert" class="rounded-md bg-error-container/40 border border-error px-gutter-md py-gutter-sm flex items-center gap-gutter-sm text-on-error-container">
          <span class="material-symbols-outlined text-title-md text-error" aria-hidden="true">error</span>
          <span id="analytics-error-text" class="font-body text-body-sm"></span>
        </div>
        <div id="system-error-banner" hidden role="alert" class="rounded-md bg-error-container/40 border border-error px-gutter-md py-gutter-sm flex items-center gap-gutter-sm text-on-error-container">
          <span class="material-symbols-outlined text-title-md text-error" aria-hidden="true">warning</span>
          <span id="system-error-text" class="font-body text-body-sm"></span>
        </div>

        <!-- Analytics KPI Strip -->
        <section aria-label="Analytics key metrics" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-gutter-md items-stretch">
          <article data-component-id="card-elevated" data-component-type="card" data-component-variant="elevated" class="h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
            <header class="flex items-center justify-between gap-gutter-sm">
              <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Total Members</span>
              <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">group</span>
            </header>
            <div class="flex items-baseline justify-between gap-gutter-sm">
              <span id="totalMembers" data-design-text-token="display-md" class="font-display text-display-md text-on-surface tabular-nums">—</span>
              <span id="totalMembersDelta" data-design-text-token="label-md" class="font-label text-label-md text-success tabular-nums">—</span>
            </div>
          </article>

          <article data-component-id="card-elevated" data-component-type="card" data-component-variant="elevated" class="h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
            <header class="flex items-center justify-between gap-gutter-sm">
              <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Tracked Posts</span>
              <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">article</span>
            </header>
            <div class="flex items-baseline justify-between gap-gutter-sm">
              <span id="totalPosts" data-design-text-token="display-md" class="font-display text-display-md text-on-surface tabular-nums">—</span>
              <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Synced</span>
            </div>
          </article>

          <article data-component-id="card-elevated" data-component-type="card" data-component-variant="elevated" class="h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
            <header class="flex items-center justify-between gap-gutter-sm">
              <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Active Tiers</span>
              <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">layers</span>
            </header>
            <div class="flex items-baseline justify-between gap-gutter-sm">
              <span id="activeTiers" data-design-text-token="display-md" class="font-display text-display-md text-on-surface tabular-nums">—</span>
              <span id="activeTiersSub" data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant tabular-nums">—</span>
            </div>
          </article>

          <article data-component-id="card-elevated" data-component-type="card" data-component-variant="elevated" class="h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
            <header class="flex items-center justify-between gap-gutter-sm">
              <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Role Mappings</span>
              <span id="roleMappingsIcon" class="material-symbols-outlined text-title-md text-tertiary" aria-hidden="true">link</span>
            </header>
            <div class="flex items-baseline justify-between gap-gutter-sm">
              <span id="roleMappings" data-design-text-token="display-md" class="font-display text-display-md text-on-surface tabular-nums">—</span>
              <span id="roleMappingsSub" data-design-text-token="label-md" class="font-label text-label-md text-tertiary">—</span>
            </div>
          </article>
        </section>

        <!-- System & Pipeline Overview -->
        <section aria-label="System and pipeline overview" class="flex flex-col gap-gutter-md">
          <div class="flex flex-wrap items-center justify-between gap-gutter-sm">
            <div class="flex items-center gap-gutter-sm">
              <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">hub</span>
              <h2 class="font-headline text-headline-md text-on-surface">System &amp; Pipeline Overview</h2>
            </div>
            <span id="sys-overview-region" class="font-mono text-mono-sm text-on-surface-variant">Loading telemetry...</span>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-gutter-md items-stretch">
            <!-- Uptime & Memory -->
            <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
              <header class="flex items-center justify-between gap-gutter-sm">
                <span class="font-label text-label-md text-on-surface-variant">Uptime &amp; Memory</span>
                <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">memory</span>
              </header>
              <div class="flex flex-col gap-gutter-xs">
                <span id="sys-uptime" class="font-headline text-headline-lg text-on-surface tabular-nums">—</span>
                <div class="flex flex-wrap items-center gap-x-gutter-sm font-mono text-mono-sm text-on-surface-variant tabular-nums">
                  <span>RSS: <strong id="sys-memory-rss" class="text-on-surface">—</strong></span>
                  <span>Heap: <strong id="sys-memory-heap" class="text-on-surface">—</strong></span>
                </div>
              </div>
            </article>

            <!-- Webhooks Processed -->
            <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
              <header class="flex items-center justify-between gap-gutter-sm">
                <span class="font-label text-label-md text-on-surface-variant">Webhooks Processed</span>
                <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">webhook</span>
              </header>
              <div class="flex flex-col gap-gutter-xs">
                <div class="flex items-baseline justify-between gap-gutter-sm">
                  <span id="sys-wh-success" class="font-headline text-headline-lg text-success tabular-nums">—</span>
                  <span id="sys-wh-rate" class="font-mono text-mono-sm text-on-surface-variant tabular-nums">—</span>
                </div>
                <span class="font-mono text-mono-sm text-on-surface-variant tabular-nums">Failed: <strong id="sys-wh-failed" class="text-error">—</strong></span>
              </div>
            </article>

            <!-- Tier Detection -->
            <article id="sys-tier-card" class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm transition-colors">
              <header class="flex items-center justify-between gap-gutter-sm">
                <span class="font-label text-label-md text-on-surface-variant">Tier Detection</span>
                <span id="sys-tier-alert-badge" hidden class="inline-flex items-center gap-gutter-xs rounded-full bg-tertiary-container text-on-tertiary-container px-gutter-xs py-0.5 font-label text-label-sm">HIGH FALLBACK</span>
              </header>
              <div class="flex flex-col gap-gutter-xs">
                <div class="flex items-baseline justify-between gap-gutter-sm">
                  <span id="sys-tier-fallback-pct" class="font-headline text-headline-lg text-on-surface tabular-nums">—</span>
                  <span class="font-label text-label-sm text-on-surface-variant">fallback</span>
                </div>
                <span id="sys-tier-counts" class="font-mono text-mono-sm text-on-surface-variant tabular-nums">—</span>
              </div>
            </article>

            <!-- Last Webhook -->
            <article id="sys-last-wh-card" class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm transition-colors">
              <header class="flex items-center justify-between gap-gutter-sm">
                <span class="font-label text-label-md text-on-surface-variant">Last Webhook</span>
                <span id="sys-last-wh-stale-badge" hidden class="inline-flex items-center gap-gutter-xs rounded-full bg-tertiary-container text-on-tertiary-container px-gutter-xs py-0.5 font-label text-label-sm">STALE</span>
              </header>
              <div class="flex flex-col gap-gutter-xs">
                <span id="sys-last-wh-human" class="font-headline text-headline-lg text-on-surface tabular-nums">—</span>
                <span id="sys-last-wh-iso" class="font-mono text-mono-sm text-on-surface-variant truncate">—</span>
              </div>
            </article>
          </div>

          <!-- Redis & BullMQ Queue Strip -->
          <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-md sm:p-gutter-lg flex flex-wrap items-center justify-between gap-gutter-md">
            <div class="flex items-center gap-gutter-sm">
              <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">bolt</span>
              <div class="flex flex-col">
                <span class="font-title text-title-md text-on-surface">Redis &amp; BullMQ Queue</span>
                <span id="sys-queue-note" class="font-mono text-mono-sm text-on-surface-variant">Checking connection...</span>
              </div>
              <span id="sys-redis-badge" class="ml-2 inline-flex items-center gap-gutter-xs rounded-full bg-surface-container-high text-on-surface-variant px-gutter-sm py-gutter-xs font-label text-label-sm">—</span>
            </div>

            <div class="grid grid-cols-2 sm:grid-cols-4 gap-gutter-sm sm:gap-gutter-md w-full lg:w-auto">
              <div class="rounded bg-surface-container-lowest border border-outline-variant px-gutter-md py-gutter-xs flex items-center justify-between gap-gutter-sm">
                <span class="font-label text-label-sm text-on-surface-variant">Waiting</span>
                <span id="sys-queue-waiting" class="font-mono text-mono-sm text-on-surface tabular-nums">—</span>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant px-gutter-md py-gutter-xs flex items-center justify-between gap-gutter-sm">
                <span class="font-label text-label-sm text-on-surface-variant">Active</span>
                <span id="sys-queue-active" class="font-mono text-mono-sm text-primary tabular-nums">—</span>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant px-gutter-md py-gutter-xs flex items-center justify-between gap-gutter-sm">
                <span class="font-label text-label-sm text-on-surface-variant">Delayed</span>
                <span id="sys-queue-delayed" class="font-mono text-mono-sm text-tertiary tabular-nums">—</span>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant px-gutter-md py-gutter-xs flex items-center justify-between gap-gutter-sm">
                <span class="font-label text-label-sm text-on-surface-variant">Failed</span>
                <span id="sys-queue-failed" class="font-mono text-mono-sm text-error tabular-nums">—</span>
              </div>
            </div>
          </article>
        </section>

        <!-- Charts Grid (6/6 Balanced) -->
        <section aria-label="Distribution and growth charts" class="grid grid-cols-1 lg:grid-cols-12 gap-gutter-md items-stretch">
          <!-- Left: Tier Distribution -->
          <article data-component-id="card-action" data-component-type="card" data-component-variant="action" class="lg:col-span-6 h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">donut_large</span>
                <h2 data-design-text-token="headline-md" class="font-headline text-headline-md text-on-surface">Tier Distribution</h2>
              </div>
              <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Click a tier to filter activity</span>
            </header>

            <div class="flex-1 grid grid-cols-1 sm:grid-cols-12 items-center gap-gutter-lg">
              <div class="sm:col-span-5 flex items-center justify-center relative">
                <svg id="tier-donut" viewBox="0 0 220 220" class="w-48 h-48" role="img" aria-label="Tier Distribution donut chart"></svg>
                <div class="absolute inset-0 flex flex-col items-center justify-center pointer-events-none px-4 text-center">
                  <span id="donut-center-value" data-design-text-token="headline-lg" class="font-headline text-headline-lg text-on-surface tabular-nums">—</span>
                  <span id="donut-center-label" data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant truncate max-w-[110px]">Patrons</span>
                </div>
              </div>

              <div id="tier-legend" class="sm:col-span-7 flex flex-col gap-gutter-xs">
                <div class="font-body text-body-sm text-on-surface-variant py-gutter-sm">Loading tiers...</div>
              </div>
            </div>
          </article>

          <!-- Right: Patron Growth -->
          <article data-component-id="card-action" data-component-type="card" data-component-variant="action" class="lg:col-span-6 h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">trending_up</span>
                <h2 id="growth-title" data-design-text-token="headline-md" class="font-headline text-headline-md text-on-surface">Patron Growth (30 days)</h2>
              </div>
              <div class="flex flex-wrap items-center gap-gutter-sm">
                <div class="inline-flex items-center rounded bg-surface-container-lowest border border-outline-variant p-gutter-xs gap-gutter-xs" role="group" aria-label="Growth time window">
                  <button type="button" data-range="7d" class="range-btn rounded-sm px-gutter-sm py-0.5 font-label text-label-sm text-on-surface-variant transition-colors hover:text-on-surface hover:bg-surface-container">7d</button>
                  <button type="button" data-range="30d" aria-pressed="true" class="range-btn rounded-sm px-gutter-sm py-0.5 font-label text-label-sm bg-primary text-on-primary transition-colors">30d</button>
                  <button type="button" data-range="90d" class="range-btn rounded-sm px-gutter-sm py-0.5 font-label text-label-sm text-on-surface-variant transition-colors hover:text-on-surface hover:bg-surface-container">90d</button>
                </div>
              </div>
            </header>

            <div class="flex items-center gap-gutter-md">
              <span class="inline-flex items-center gap-gutter-xs">
                <span class="w-2.5 h-2.5 rounded-full bg-chart-violet" aria-hidden="true"></span>
                <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Total Patrons</span>
              </span>
              <span class="inline-flex items-center gap-gutter-xs">
                <span class="w-2.5 h-2.5 rounded-full bg-chart-emerald" aria-hidden="true"></span>
                <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">New per Day</span>
              </span>
            </div>

            <div class="relative flex-1 rounded bg-surface-container-lowest border border-outline-variant p-gutter-md flex flex-col justify-center">
              <svg id="growth-chart" viewBox="0 0 560 230" class="w-full h-56 overflow-visible" role="img" aria-label="Patron Growth dual-axis line chart"></svg>
              <div id="growth-tooltip" hidden class="pointer-events-none absolute z-10 rounded bg-surface-container-high border border-outline-variant px-gutter-sm py-gutter-xs flex flex-col gap-gutter-xs">
                <span id="tooltip-date" data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface"></span>
                <div class="flex items-center gap-gutter-md">
                  <span id="tooltip-total" data-design-text-token="label-md" class="font-label text-label-md text-primary tabular-nums"></span>
                  <span id="tooltip-new" data-design-text-token="label-md" class="font-label text-label-md text-success tabular-nums"></span>
                </div>
              </div>
            </div>
          </article>
        </section>

        <!-- Recent Activity Table -->
        <section aria-label="Recent activity">
          <article data-component-id="card-table" data-component-type="card" data-component-variant="action" class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-md">
              <div class="flex items-center gap-gutter-sm">
                <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">history</span>
                <h2 data-design-text-token="headline-md" class="font-headline text-headline-md text-on-surface">Recent Activity</h2>
                <span id="activity-count-badge" data-component-id="badge-numeric" data-component-type="badge" data-component-variant="numeric" role="status" class="inline-flex items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant border border-outline-variant px-gutter-sm py-gutter-xs">
                  <span id="activity-count-text" data-design-text-token="label-sm" class="font-label text-label-sm tabular-nums">0</span>
                </span>
              </div>

              <div class="flex flex-wrap items-center gap-gutter-sm w-full sm:w-auto">
                <button id="clear-tier-filter" hidden type="button" class="inline-flex items-center gap-gutter-xs rounded-full bg-primary-container text-on-primary-container px-gutter-sm py-gutter-xs font-label text-label-md transition-colors hover:bg-secondary-container">
                  <span id="active-tier-label" data-design-text-token="label-md" class="font-mono text-mono-sm"></span>
                  <span class="material-symbols-outlined text-body-sm" aria-hidden="true">close</span>
                </button>

                <div class="relative w-full sm:w-56">
                  <span class="material-symbols-outlined text-body-md text-outline absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true">search</span>
                  <input id="activity-search" type="search" placeholder="Search patron name..." aria-label="Search patron name" class="w-full rounded bg-surface-container-lowest border border-outline-variant pl-8 pr-gutter-sm py-gutter-xs font-body text-body-sm text-on-surface placeholder:text-outline focus:border-primary focus:ring-0">
                </div>
              </div>
            </header>

            <div data-component-id="table-standard" data-component-type="table" data-component-variant="standard" class="w-full overflow-x-auto">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b border-outline-variant text-on-surface-variant">
                    <th scope="col" class="py-gutter-sm px-gutter-md font-label text-label-md">Name</th>
                    <th scope="col" class="py-gutter-sm px-gutter-md font-label text-label-md">Tier</th>
                    <th scope="col" class="py-gutter-sm px-gutter-md font-label text-label-md text-right">Last Updated</th>
                  </tr>
                </thead>
                <tbody id="activity-tbody" class="divide-y divide-outline-variant">
                  <tr>
                    <td colspan="3" class="py-gutter-xl px-gutter-md text-center">
                      <span data-design-text-token="body-sm" class="font-body text-body-sm text-on-surface-variant">Loading recent activity...</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </article>
        </section>
      </div>

      <!-- ════════════════════ HEALTH TAB ════════════════════ -->
      <div id="panel-health" role="tabpanel" aria-labelledby="tab-btn-health" hidden class="flex flex-col gap-gutter-xl">

        <div id="health-error-banner" hidden role="alert" class="rounded-md bg-error-container/40 border border-error px-gutter-md py-gutter-sm flex items-center gap-gutter-sm text-on-error-container">
          <span class="material-symbols-outlined text-title-md text-error" aria-hidden="true">error</span>
          <span id="health-error-text" class="font-body text-body-sm"></span>
        </div>

        <!-- Health KPI Strip -->
        <section aria-label="Health summary" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-gutter-md items-stretch">
          <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
            <header class="flex items-center justify-between gap-gutter-sm">
              <span class="font-label text-label-md text-on-surface-variant">Endpoint Status</span>
              <span id="health-status-icon" class="material-symbols-outlined text-title-md text-success" aria-hidden="true">verified</span>
            </header>
            <div class="flex items-baseline justify-between gap-gutter-sm">
              <span id="health-http-status" class="font-display text-display-md text-on-surface tabular-nums">—</span>
              <span id="health-checks-passing" class="font-label text-label-md text-success">—</span>
            </div>
          </article>

          <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
            <header class="flex items-center justify-between gap-gutter-sm">
              <span class="font-label text-label-md text-on-surface-variant">Region &amp; Version</span>
              <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">public</span>
            </header>
            <div class="flex flex-col gap-gutter-xs">
              <span id="health-region" class="font-headline text-headline-lg text-on-surface truncate">—</span>
              <span id="health-version" class="font-mono text-mono-sm text-on-surface-variant">—</span>
            </div>
          </article>

          <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
            <header class="flex items-center justify-between gap-gutter-sm">
              <span class="font-label text-label-md text-on-surface-variant">Process Memory</span>
              <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">memory</span>
            </header>
            <div class="flex flex-col gap-gutter-xs">
              <span id="health-proc-rss" class="font-headline text-headline-lg text-on-surface tabular-nums">—</span>
              <div class="flex flex-wrap gap-x-gutter-sm font-mono text-mono-sm text-on-surface-variant tabular-nums">
                <span id="health-proc-heap">Heap: —</span>
                <span id="health-proc-ext">Ext: —</span>
              </div>
            </div>
          </article>

          <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
            <header class="flex items-center justify-between gap-gutter-sm">
              <span class="font-label text-label-md text-on-surface-variant">System CPU &amp; RAM</span>
              <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">developer_board</span>
            </header>
            <div class="flex flex-col gap-gutter-xs">
              <span id="health-sys-load" class="font-headline text-headline-md text-on-surface tabular-nums">—</span>
              <div class="flex flex-wrap gap-x-gutter-sm font-mono text-mono-sm text-on-surface-variant tabular-nums">
                <span id="health-sys-mem">Free: —</span>
                <span id="health-sys-platform">—</span>
              </div>
            </div>
          </article>
        </section>

        <!-- Service Dependencies & Latency Chart -->
        <section aria-label="Service dependencies and latency" class="grid grid-cols-1 lg:grid-cols-12 gap-gutter-md items-stretch">
          <article class="lg:col-span-6 rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">dns</span>
                <h2 class="font-headline text-headline-md text-on-surface">Service Dependencies</h2>
              </div>
              <span id="health-env-meta" class="font-mono text-mono-sm text-on-surface-variant">—</span>
            </header>
            <div id="health-dependencies-list" class="flex-1 flex flex-col gap-gutter-sm">
              <div class="font-body text-body-sm text-on-surface-variant">Loading health checks...</div>
            </div>
          </article>

          <article class="lg:col-span-6 rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">monitoring</span>
                <h2 id="health-latency-title" class="font-headline text-headline-md text-on-surface">Response Latency (24h)</h2>
              </div>
              <div class="inline-flex items-center rounded bg-surface-container-lowest border border-outline-variant p-gutter-xs gap-gutter-xs" role="group" aria-label="Health latency time window">
                <button type="button" data-health-range="1h" class="health-range-btn rounded-sm px-gutter-sm py-0.5 font-label text-label-sm text-on-surface-variant hover:text-on-surface hover:bg-surface-container">1h</button>
                <button type="button" data-health-range="6h" class="health-range-btn rounded-sm px-gutter-sm py-0.5 font-label text-label-sm text-on-surface-variant hover:text-on-surface hover:bg-surface-container">6h</button>
                <button type="button" data-health-range="24h" aria-pressed="true" class="health-range-btn rounded-sm px-gutter-sm py-0.5 font-label text-label-sm bg-primary text-on-primary">24h</button>
              </div>
            </header>

            <div class="flex flex-wrap items-center justify-between gap-gutter-sm font-mono text-mono-sm text-on-surface-variant tabular-nums">
              <span>Uptime: <strong id="health-uptime-pct" class="text-on-surface">—</strong></span>
              <span>Median: <strong id="health-median-latency" class="text-primary">—</strong></span>
              <span>p95: <strong id="health-p95-latency" class="text-success">—</strong></span>
            </div>

            <div class="relative flex-1 rounded bg-surface-container-lowest border border-outline-variant p-gutter-md flex flex-col justify-center">
              <svg id="health-latency-chart" viewBox="0 0 560 210" class="w-full h-52 overflow-visible" role="img" aria-label="Endpoint response latency chart"></svg>
              <div id="health-latency-tooltip" hidden class="pointer-events-none absolute z-10 rounded bg-surface-container-high border border-outline-variant px-gutter-sm py-gutter-xs flex flex-col gap-gutter-xs">
                <span id="health-tooltip-time" class="font-mono text-mono-sm text-on-surface"></span>
                <div class="flex items-center gap-gutter-md">
                  <span id="health-tooltip-med" class="font-label text-label-md text-primary tabular-nums"></span>
                  <span id="health-tooltip-p95" class="font-label text-label-md text-success tabular-nums"></span>
                </div>
              </div>
            </div>
          </article>
        </section>

        <!-- Recent Errors & Health Probes -->
        <section aria-label="Recent errors and probes" class="grid grid-cols-1 lg:grid-cols-12 gap-gutter-md items-stretch">
          <article class="lg:col-span-5 rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">bug_report</span>
                <h2 class="font-headline text-headline-md text-on-surface">Recent Errors</h2>
              </div>
              <span id="health-error-count" class="inline-flex items-center rounded-full bg-surface-container-high text-on-surface-variant border border-outline-variant px-gutter-sm py-0.5 font-mono text-mono-sm tabular-nums">0</span>
            </header>
            <div id="health-error-pills" class="flex flex-wrap gap-gutter-xs"></div>
            <div id="health-recent-errors-list" class="flex flex-col gap-gutter-sm max-h-80 overflow-y-auto">
              <div class="font-body text-body-sm text-on-surface-variant">Loading error summary...</div>
            </div>
          </article>

          <article class="lg:col-span-7 rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">fact_check</span>
                <h2 class="font-headline text-headline-md text-on-surface">Recent Health Probes</h2>
              </div>
              <span class="font-label text-label-md text-on-surface-variant">In-process telemetry</span>
            </header>
            <div class="w-full overflow-x-auto">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b border-outline-variant text-on-surface-variant">
                    <th scope="col" class="py-gutter-sm px-gutter-sm font-label text-label-md">Time</th>
                    <th scope="col" class="py-gutter-sm px-gutter-sm font-label text-label-md">Endpoint</th>
                    <th scope="col" class="py-gutter-sm px-gutter-sm font-label text-label-md">Status</th>
                    <th scope="col" class="py-gutter-sm px-gutter-sm font-label text-label-md">Latency</th>
                    <th scope="col" class="py-gutter-sm px-gutter-sm font-label text-label-md text-right">Region</th>
                  </tr>
                </thead>
                <tbody id="health-probes-tbody" class="divide-y divide-outline-variant">
                  <tr>
                    <td colspan="5" class="py-gutter-xl px-gutter-md text-center font-body text-body-sm text-on-surface-variant">Loading probes...</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </article>
        </section>

        <!-- Health JSON Payload -->
        <section aria-label="Health payload JSON">
          <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">terminal</span>
                <h2 class="font-headline text-headline-md text-on-surface">Health Payload Snapshot</h2>
              </div>
              <button id="copy-health-json-btn" type="button" class="inline-flex items-center gap-gutter-xs rounded bg-surface-container-high text-on-surface border border-outline-variant px-gutter-sm py-gutter-xs font-label text-label-md hover:bg-surface-container-highest transition-colors">
                <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">content_copy</span>
                <span id="copy-health-json-label">Copy JSON</span>
              </button>
            </header>
            <pre id="health-json-pre" class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-md font-mono text-mono-sm text-on-surface overflow-x-auto max-h-80 leading-relaxed"><code>Loading...</code></pre>
          </article>
        </section>
      </div>

      <!-- ════════════════════ METRICS TAB ════════════════════ -->
      <div id="panel-metrics" role="tabpanel" aria-labelledby="tab-btn-metrics" hidden class="flex flex-col gap-gutter-xl">

        <div id="metrics-error-banner" hidden role="alert" class="rounded-md bg-error-container/40 border border-error px-gutter-md py-gutter-sm flex items-center gap-gutter-sm text-on-error-container">
          <span class="material-symbols-outlined text-title-md text-error" aria-hidden="true">error</span>
          <span id="metrics-error-text" class="font-body text-body-sm"></span>
        </div>

        <!-- Grouped Metric Cards -->
        <section aria-label="Prometheus metric groups" class="grid grid-cols-1 md:grid-cols-2 gap-gutter-md items-stretch">
          <!-- Process Metrics -->
          <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex items-center gap-gutter-sm">
              <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">memory</span>
              <h2 class="font-headline text-headline-md text-on-surface">Process</h2>
            </header>
            <dl class="grid grid-cols-2 gap-gutter-sm font-mono text-mono-sm">
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Uptime</dt>
                <dd id="met-uptime" class="text-on-surface font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Start Time (Unix)</dt>
                <dd id="met-start-time" class="text-on-surface font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">RSS Memory</dt>
                <dd id="met-rss" class="text-on-surface font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Heap Used</dt>
                <dd id="met-heap-used" class="text-on-surface font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Heap Total</dt>
                <dd id="met-heap-total" class="text-on-surface font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">External</dt>
                <dd id="met-external" class="text-on-surface font-semibold mt-1 tabular-nums">—</dd>
              </div>
            </dl>
          </article>

          <!-- Webhooks Metrics -->
          <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex items-center gap-gutter-sm">
              <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">webhook</span>
              <h2 class="font-headline text-headline-md text-on-surface">Webhooks</h2>
            </header>
            <dl class="grid grid-cols-2 gap-gutter-sm font-mono text-mono-sm">
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Success Total</dt>
                <dd id="met-wh-success" class="text-success font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Failed Total</dt>
                <dd id="met-wh-failed" class="text-error font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Total Processed</dt>
                <dd id="met-wh-total" class="text-on-surface font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Success Rate</dt>
                <dd id="met-wh-rate" class="text-on-surface font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="col-span-2 rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Last Webhook</dt>
                <dd id="met-wh-last" class="text-on-surface font-semibold mt-1 truncate">—</dd>
              </div>
            </dl>
          </article>

          <!-- Tier Detection Metrics -->
          <article id="met-td-card" class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md transition-colors">
            <header class="flex items-center justify-between gap-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">layers</span>
                <h2 class="font-headline text-headline-md text-on-surface">Tier Detection</h2>
              </div>
              <span id="met-td-alert-badge" hidden class="inline-flex items-center rounded-full bg-tertiary-container text-on-tertiary-container px-gutter-sm py-0.5 font-label text-label-sm">FALLBACK &gt; 5%</span>
            </header>
            <dl class="grid grid-cols-2 gap-gutter-sm font-mono text-mono-sm">
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Resolved (Success)</dt>
                <dd id="met-td-success" class="text-success font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Fallback / Failed</dt>
                <dd id="met-td-failed" class="text-tertiary font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Total Detections</dt>
                <dd id="met-td-total" class="text-on-surface font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Fallback %</dt>
                <dd id="met-td-fallback" class="text-on-surface font-semibold mt-1 tabular-nums">—</dd>
              </div>
            </dl>
          </article>

          <!-- Queue & Discord API Metrics -->
          <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex items-center justify-between gap-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">queue</span>
                <h2 class="font-headline text-headline-md text-on-surface">Queue &amp; Discord API</h2>
              </div>
              <span id="met-redis" class="inline-flex items-center rounded-full bg-surface-container-high text-on-surface-variant px-gutter-sm py-0.5 font-label text-label-sm">—</span>
            </header>
            <dl class="grid grid-cols-2 sm:grid-cols-3 gap-gutter-sm font-mono text-mono-sm">
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Queue Waiting</dt>
                <dd id="met-q-waiting" class="text-on-surface font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Queue Active</dt>
                <dd id="met-q-active" class="text-primary font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Queue Delayed</dt>
                <dd id="met-q-delayed" class="text-tertiary font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Queue Failed</dt>
                <dd id="met-q-failed" class="text-error font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Discord Errors</dt>
                <dd id="met-discord-errors" class="text-error font-semibold mt-1 tabular-nums">—</dd>
              </div>
              <div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm">
                <dt class="text-on-surface-variant text-label-sm">Rate Limits (429)</dt>
                <dd id="met-discord-ratelimits" class="text-tertiary font-semibold mt-1 tabular-nums">—</dd>
              </div>
            </dl>
          </article>
        </section>

        <!-- Webhook Duration Histogram -->
        <section aria-label="Webhook duration histogram">
          <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">bar_chart</span>
                <h2 class="font-headline text-headline-md text-on-surface">Webhook Duration Histogram</h2>
              </div>
              <div class="flex flex-wrap items-center gap-gutter-md font-mono text-mono-sm text-on-surface-variant tabular-nums">
                <span>Count: <strong id="met-hist-count" class="text-on-surface">—</strong></span>
                <span>Sum: <strong id="met-hist-sum" class="text-on-surface">—</strong></span>
                <span>Avg: <strong id="met-hist-avg" class="text-primary">—</strong></span>
              </div>
            </header>
            <div id="met-histogram-bars" class="flex flex-col gap-gutter-xs">
              <div class="font-body text-body-sm text-on-surface-variant">Loading histogram...</div>
            </div>
          </article>
        </section>

        <!-- Raw Prometheus Text -->
        <section aria-label="Raw Prometheus metrics">
          <article class="rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">code</span>
                <h2 class="font-headline text-headline-md text-on-surface">Raw Prometheus Text</h2>
              </div>
              <button id="copy-prom-btn" type="button" class="inline-flex items-center gap-gutter-xs rounded bg-surface-container-high text-on-surface border border-outline-variant px-gutter-sm py-gutter-xs font-label text-label-md hover:bg-surface-container-highest transition-colors">
                <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">content_copy</span>
                <span id="copy-prom-label">Copy Prometheus</span>
              </button>
            </header>
            <pre id="prometheus-raw-pre" class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-md font-mono text-mono-sm text-on-surface overflow-x-auto max-h-96 leading-relaxed"><code>Loading...</code></pre>
          </article>
        </section>
      </div>

    </main>
  </div>

  <script>
    (function () {
      const INITIAL_TOKEN = ${serializedToken};
      const TOKEN = INITIAL_TOKEN || new URLSearchParams(window.location.search).get('token') || '';
      const BASE = window.location.origin + window.location.pathname.replace(new RegExp('/$'), '');

      const PALETTE = [
        { color: '#8F7FFF', dotClass: 'bg-chart-violet' },
        { color: '#6B72FF', dotClass: 'bg-chart-indigo' },
        { color: '#38BDF8', dotClass: 'bg-chart-sky' },
        { color: '#22D3EE', dotClass: 'bg-chart-cyan' },
        { color: '#2DD4BF', dotClass: 'bg-chart-teal' },
        { color: '#22C55E', dotClass: 'bg-chart-emerald' },
        { color: '#FBBF24', dotClass: 'bg-chart-amber' }
      ];

      let TIERS = [];
      let GROWTH_POINTS = [];
      let ACTIVITY_ROWS = [];
      let SYSTEM_DATA = null;

      let activeTab = 'overview';
      let activeTierFilter = null;
      let searchQuery = '';
      let activeRange = '30d';
      let activeHealthRange = '24h';
      let selectedMemberId = null;

      let autoRefreshEnabled = true;
      const AUTO_REFRESH_INTERVAL = 30;
      let refreshCountdown = AUTO_REFRESH_INTERVAL;
      let isRefreshing = false;

      function escapeHtml(str) {
        return String(str == null ? '' : str)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      async function fetchAPI(endpoint, extraParams) {
        const qs = extraParams ? '?' + extraParams : '';
        const url = BASE + endpoint + qs;
        const headers = TOKEN ? { 'Authorization': 'Bearer ' + TOKEN } : {};
        const res = await fetch(url, { headers: headers });
        if (!res.ok) throw new Error('Request failed (' + res.status + ')');
        return await res.json();
      }

      function formatDuration(sec) {
        const s = Math.max(0, Math.floor(sec || 0));
        const d = Math.floor(s / 86400);
        const h = Math.floor((s % 86400) / 3600);
        const m = Math.floor((s % 3600) / 60);
        if (d > 0) return d + 'd ' + h + 'h';
        if (h > 0) return h + 'h ' + m + 'm';
        if (m > 0) return m + 'm ' + (s % 60) + 's';
        return s + 's';
      }

      function formatBytesMB(bytes) {
        if (bytes == null || !isFinite(bytes)) return '—';
        return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
      }

      function formatBytesGB(bytes) {
        if (bytes == null || !isFinite(bytes)) return '—';
        return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
      }

      function getTierMeta(tierId, fallbackName) {
        const found = TIERS.find(function (t) { return t.id === tierId; });
        if (found) return found;
        return {
          id: tierId || 'free',
          label: fallbackName || tierId || 'Free',
          count: 0,
          color: PALETTE[0].color,
          dotClass: PALETTE[0].dotClass
        };
      }

      function parseClientTimestamp(val) {
        if (typeof val === 'number') return val;
        if (typeof val === 'string') {
          const trimmed = val.trim();
          if (/^\\d+$/.test(trimmed)) return Number(trimmed);
          return Date.parse(trimmed);
        }
        return NaN;
      }

      function getTimeAgo(date) {
        if (!date || isNaN(date.getTime())) return '—';
        const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
        if (seconds < 60) return seconds + 's ago';
        if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
        if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago';
        return Math.floor(seconds / 86400) + 'd ago';
      }

      function formatShortDate(isoDate) {
        if (!isoDate) return '';
        const parts = String(isoDate).split('-');
        if (parts.length === 3) return parts[1] + '/' + parts[2];
        const d = new Date(isoDate);
        if (isNaN(d.getTime())) return String(isoDate);
        return String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0');
      }

      function setBanner(bannerId, textId, message) {
        const banner = document.getElementById(bannerId);
        const text = document.getElementById(textId);
        if (!message) {
          banner.hidden = true;
          text.textContent = '';
        } else {
          text.textContent = message;
          banner.hidden = false;
        }
      }

      function renderAnalyticsOverview(data) {
        if (data && data.analyticsAvailable === false) {
          setBanner('analytics-error-banner', 'analytics-error-text', 'Analytics database unavailable: ' + (data.analyticsError || 'Query failed'));
          document.getElementById('totalMembers').textContent = '—';
          document.getElementById('totalMembersDelta').textContent = 'Unavailable';
          document.getElementById('totalPosts').textContent = '—';
          document.getElementById('activeTiers').textContent = '—';
          document.getElementById('activeTiersSub').textContent = '—';
          document.getElementById('roleMappings').textContent = '—';
          document.getElementById('roleMappingsSub').textContent = 'Unavailable';
          return;
        }
        setBanner('analytics-error-banner', 'analytics-error-text', '');
        document.getElementById('totalMembers').textContent = Number(data.totalMembers || 0).toLocaleString();
        document.getElementById('totalMembersDelta').textContent = '+' + Number(data.recentMembers30d || 0).toLocaleString() + ' (30d)';
        document.getElementById('totalPosts').textContent = Number(data.totalPosts || 0).toLocaleString();
        document.getElementById('activeTiers').textContent = Number(data.activeTiers || 0).toLocaleString();
        document.getElementById('activeTiersSub').textContent = Number(data.totalTiers || data.activeTiers || 0).toLocaleString() + ' total';

        const rm = Number(data.roleMappings || 0);
        document.getElementById('roleMappings').textContent = rm.toLocaleString();
        const rmSub = document.getElementById('roleMappingsSub');
        const rmIcon = document.getElementById('roleMappingsIcon');
        if (rm === 0) {
          rmSub.textContent = 'Unconfigured';
          rmSub.className = 'font-label text-label-md text-tertiary';
          rmIcon.className = 'material-symbols-outlined text-title-md text-tertiary';
        } else {
          rmSub.textContent = 'Configured';
          rmSub.className = 'font-label text-label-md text-success';
          rmIcon.className = 'material-symbols-outlined text-title-md text-success';
        }
      }

      function renderSystemOverview(telemetry) {
        if (!telemetry || !telemetry.metrics || !telemetry.health) return;
        const m = telemetry.metrics;
        const h = telemetry.health;

        document.getElementById('sys-overview-region').textContent = 'v' + h.version + ' · ' + h.region;
        document.getElementById('sys-uptime').textContent = formatDuration(m.uptimeSeconds);
        document.getElementById('sys-memory-rss').textContent = formatBytesMB(m.memory.rssBytes);
        document.getElementById('sys-memory-heap').textContent = formatBytesMB(m.memory.heapUsedBytes);

        document.getElementById('sys-wh-success').textContent = Number(m.webhooks.success || 0).toLocaleString() + ' ok';
        document.getElementById('sys-wh-failed').textContent = Number(m.webhooks.failed || 0).toLocaleString();
        document.getElementById('sys-wh-rate').textContent = m.webhooks.successRate != null ? m.webhooks.successRate.toFixed(1) + '% rate' : 'N/A';

        document.getElementById('sys-tier-fallback-pct').textContent = m.tierDetection.fallbackPct.toFixed(2) + '%';
        document.getElementById('sys-tier-counts').textContent = m.tierDetection.success + ' ok · ' + m.tierDetection.failed + ' fallback';
        const tierCard = document.getElementById('sys-tier-card');
        const tierBadge = document.getElementById('sys-tier-alert-badge');
        if (m.tierDetection.fallbackAlert) {
          tierCard.className = 'rounded-md bg-tertiary-container/20 border border-tertiary p-gutter-lg flex flex-col justify-between gap-gutter-sm transition-colors';
          tierBadge.hidden = false;
        } else {
          tierCard.className = 'rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm transition-colors';
          tierBadge.hidden = true;
        }

        document.getElementById('sys-last-wh-human').textContent = m.lastWebhook.humanReadable;
        document.getElementById('sys-last-wh-iso').textContent = m.lastWebhook.staleReason || m.lastWebhook.iso || '—';
        const lastWhCard = document.getElementById('sys-last-wh-card');
        const lastWhBadge = document.getElementById('sys-last-wh-stale-badge');
        if (m.lastWebhook.stale) {
          lastWhCard.className = 'rounded-md bg-tertiary-container/20 border border-tertiary p-gutter-lg flex flex-col justify-between gap-gutter-sm transition-colors';
          lastWhBadge.hidden = false;
        } else {
          lastWhCard.className = 'rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm transition-colors';
          lastWhBadge.hidden = true;
        }

        const redisBadge = document.getElementById('sys-redis-badge');
        const queueNote = document.getElementById('sys-queue-note');
        if (m.redisConnected) {
          redisBadge.className = 'ml-2 inline-flex items-center gap-gutter-xs rounded-full bg-success-container text-on-success-container px-gutter-sm py-gutter-xs font-label text-label-sm';
          redisBadge.textContent = 'Connected';
          queueNote.textContent = m.queueJobs.available ? 'BullMQ queue active' : 'Queue initializing';
        } else {
          redisBadge.className = 'ml-2 inline-flex items-center gap-gutter-xs rounded-full bg-tertiary-container text-on-tertiary-container px-gutter-sm py-gutter-xs font-label text-label-sm';
          redisBadge.textContent = 'Disconnected';
          queueNote.textContent = 'Direct mode (Redis offline)';
        }

        document.getElementById('sys-queue-waiting').textContent = m.queueJobs.available ? String(m.queueJobs.waiting) : 'N/A';
        document.getElementById('sys-queue-active').textContent = m.queueJobs.available ? String(m.queueJobs.active) : 'N/A';
        document.getElementById('sys-queue-delayed').textContent = m.queueJobs.available ? String(m.queueJobs.delayed) : 'N/A';
        document.getElementById('sys-queue-failed').textContent = m.queueJobs.available ? String(m.queueJobs.failed) : 'N/A';
      }

      function getHealthStatusBadge(status) {
        if (status === 'ok') return { container: 'bg-success-container text-on-success-container', dot: 'bg-success', label: 'Operational' };
        if (status === 'degraded') return { container: 'bg-error-container text-on-error-container', dot: 'bg-error', label: 'Degraded' };
        if (status === 'standby') return { container: 'bg-tertiary-container text-on-tertiary-container', dot: 'bg-tertiary', label: 'Standby' };
        if (status === 'setup_mode') return { container: 'bg-tertiary-container text-on-tertiary-container', dot: 'bg-tertiary', label: 'Setup Mode' };
        if (status === 'unconfigured') return { container: 'bg-surface-container-high text-on-surface-variant border border-outline-variant', dot: 'bg-outline', label: 'Unconfigured' };
        return { container: 'bg-tertiary-container text-on-tertiary-container', dot: 'bg-tertiary', label: 'Connecting' };
      }

      function renderHealthTab(telemetry) {
        if (!telemetry || !telemetry.health) return;
        const h = telemetry.health;
        const ht = h.telemetry;

        const tabDot = document.getElementById('tab-health-dot');
        tabDot.className = h.status === 'ok' ? 'w-2 h-2 rounded-full bg-success' : 'w-2 h-2 rounded-full bg-tertiary';

        const statusIcon = document.getElementById('health-status-icon');
        if (h.status === 'ok') {
          statusIcon.className = 'material-symbols-outlined text-title-md text-success';
          statusIcon.textContent = 'verified';
        } else {
          statusIcon.className = 'material-symbols-outlined text-title-md text-tertiary';
          statusIcon.textContent = 'warning';
        }

        document.getElementById('health-http-status').textContent = (h.httpCode || 200) + ' ' + String(h.status || 'ok').toUpperCase();
        const passing = document.getElementById('health-checks-passing');
        passing.textContent = ht.passingChecks + '/' + ht.totalChecks + ' passing';
        passing.className = ht.passingChecks === ht.totalChecks ? 'font-label text-label-md text-success' : 'font-label text-label-md text-tertiary';

        document.getElementById('health-region').textContent = h.region || 'unconfigured';
        document.getElementById('health-version').textContent = 'v' + h.version + ' · ' + h.system.nodeVersion;

        document.getElementById('health-proc-rss').textContent = formatBytesMB(h.process.rss);
        document.getElementById('health-proc-heap').textContent = 'Heap: ' + formatBytesMB(h.process.heapUsed) + ' / ' + formatBytesMB(h.process.heapTotal);
        document.getElementById('health-proc-ext').textContent = 'Ext: ' + formatBytesMB(h.process.external);

        const loadArr = Array.isArray(h.system.loadAvg) ? h.system.loadAvg : [0, 0, 0];
        document.getElementById('health-sys-load').textContent = h.system.cpuCount + ' CPU · Load ' + loadArr.join(' / ');
        document.getElementById('health-sys-mem').textContent = 'Free: ' + formatBytesGB(h.system.freeMemBytes) + ' / ' + formatBytesGB(h.system.totalMemBytes);
        document.getElementById('health-sys-platform').textContent = h.system.platform + '/' + h.system.arch;

        document.getElementById('health-env-meta').textContent = 'v' + h.version + ' · ' + h.region;

        const depList = document.getElementById('health-dependencies-list');
        const items = [
          { icon: 'hub', name: 'Discord Gateway', check: h.checks.discord_gateway },
          { icon: 'api', name: 'Patreon API v2', check: h.checks.patreon_api },
          { icon: 'database', name: 'PostgreSQL Primary', check: h.checks.postgres },
          { icon: 'bolt', name: 'Redis Cache', check: h.checks.redis_cache }
        ];
        depList.innerHTML = items.map(function (item) {
          const b = getHealthStatusBadge(item.check.status);
          const latText = item.check.latency_ms !== null && item.check.latency_ms !== undefined ? item.check.latency_ms + ' ms' : '—';
          return '<div class="rounded bg-surface-container-lowest border border-outline-variant px-gutter-md py-gutter-sm flex items-center justify-between gap-gutter-md">' +
            '<div class="flex items-center gap-gutter-sm min-w-0">' +
              '<span class="material-symbols-outlined text-headline-md text-primary" aria-hidden="true">' + item.icon + '</span>' +
              '<div class="flex flex-col min-w-0">' +
                '<span class="font-title text-title-md text-on-surface">' + escapeHtml(item.name) + '</span>' +
                '<span class="font-mono text-mono-sm text-on-surface-variant truncate">' + escapeHtml(item.check.detail) + '</span>' +
              '</div>' +
            '</div>' +
            '<div class="flex items-center gap-gutter-sm shrink-0">' +
              '<span class="font-mono text-mono-sm text-on-surface-variant tabular-nums">' + escapeHtml(latText) + '</span>' +
              '<span class="inline-flex items-center gap-gutter-xs rounded-full px-gutter-sm py-0.5 ' + b.container + '">' +
                '<span class="w-2 h-2 rounded-full ' + b.dot + '" aria-hidden="true"></span>' +
                '<span class="font-label text-label-sm">' + escapeHtml(b.label) + '</span>' +
              '</span>' +
            '</div>' +
          '</div>';
        }).join('');

        document.getElementById('health-uptime-pct').textContent = ht.uptimePercent.toFixed(2) + '%';
        document.getElementById('health-median-latency').textContent = ht.medianLatencyMs + ' ms';
        document.getElementById('health-p95-latency').textContent = ht.p95LatencyMs + ' ms';
        renderHealthLatencyChart(ht.series ? (ht.series[activeHealthRange] || []) : []);

        // Recent errors
        document.getElementById('health-error-count').textContent = String(h.logs.recentErrorCount || 0) + ' errors';
        const sevSummary = h.logs.summary || { critical: 0, high: 0, medium: 0, low: 0 };
        document.getElementById('health-error-pills').innerHTML = [
          { key: 'critical', cls: 'bg-error-container text-on-error-container', lbl: 'Critical' },
          { key: 'high', cls: 'bg-tertiary-container text-on-tertiary-container', lbl: 'High' },
          { key: 'medium', cls: 'bg-secondary-container text-on-secondary-container', lbl: 'Medium' },
          { key: 'low', cls: 'bg-surface-container-high text-on-surface-variant', lbl: 'Low' }
        ].map(function (s) {
          return '<span class="inline-flex items-center rounded-full px-gutter-sm py-0.5 font-mono text-mono-sm ' + s.cls + '">' +
            s.lbl + ': ' + Number(sevSummary[s.key] || 0) + '</span>';
        }).join('');

        const errList = document.getElementById('health-recent-errors-list');
        const recentErrors = h.logs.recentErrors || [];
        if (recentErrors.length === 0) {
          errList.innerHTML = '<div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-md font-body text-body-sm text-success">No recent errors recorded.</div>';
        } else {
          errList.innerHTML = recentErrors.map(function (e) {
            return '<div class="rounded bg-surface-container-lowest border border-outline-variant p-gutter-sm flex flex-col gap-gutter-xs">' +
              '<div class="flex items-center justify-between gap-gutter-sm">' +
                '<span class="font-mono text-mono-sm text-error truncate">' + escapeHtml(e.message) + '</span>' +
                '<span class="font-mono text-label-sm text-on-surface-variant shrink-0 uppercase">' + escapeHtml(e.severity) + '</span>' +
              '</div>' +
              '<span class="font-body text-body-sm text-on-surface-variant">' + escapeHtml(e.cause) + '</span>' +
              '<span class="font-mono text-label-sm text-outline">' + escapeHtml(e.timestamp) + '</span>' +
            '</div>';
          }).join('');
        }

        // Probes table
        const probesBody = document.getElementById('health-probes-tbody');
        const probes = ht.probes || [];
        if (probes.length === 0) {
          probesBody.innerHTML = '<tr><td colspan="5" class="py-gutter-lg text-center font-body text-body-sm text-on-surface-variant">No probes recorded yet.</td></tr>';
        } else {
          probesBody.innerHTML = probes.map(function (p) {
            return '<tr class="hover:bg-surface-container">' +
              '<td class="py-gutter-xs px-gutter-sm font-mono text-mono-sm text-on-surface tabular-nums">' + escapeHtml(p.ts) + '</td>' +
              '<td class="py-gutter-xs px-gutter-sm font-mono text-mono-sm text-primary">' + escapeHtml(p.endpoint) + '</td>' +
              '<td class="py-gutter-xs px-gutter-sm font-label text-label-sm text-success tabular-nums">' + escapeHtml(p.code) + '</td>' +
              '<td class="py-gutter-xs px-gutter-sm font-mono text-mono-sm text-on-surface-variant tabular-nums">' + escapeHtml(p.latencyMs + ' ms') + '</td>' +
              '<td class="py-gutter-xs px-gutter-sm font-mono text-mono-sm text-on-surface-variant text-right">' + escapeHtml(p.region) + '</td>' +
            '</tr>';
          }).join('');
        }

        document.getElementById('health-json-pre').innerHTML = '<code>' + escapeHtml(JSON.stringify(h.payload, null, 2)) + '</code>';
      }

      function renderHealthLatencyChart(series) {
        const svg = document.getElementById('health-latency-chart');
        const tooltip = document.getElementById('health-latency-tooltip');
        const tTime = document.getElementById('health-tooltip-time');
        const tMed = document.getElementById('health-tooltip-med');
        const tP95 = document.getElementById('health-tooltip-p95');

        const W = 560, H = 210;
        const padL = 38, padR = 20, padT = 16, padB = 26;
        const plotW = W - padL - padR;
        const plotH = H - padT - padB;

        if (!series || series.length === 0) {
          svg.innerHTML = '<text x="' + (W / 2) + '" y="' + (H / 2) + '" text-anchor="middle" fill="#928EA0" font-family="Instrument Sans, sans-serif" font-size="13">No probe latency samples recorded yet.</text>';
          return;
        }

        const maxVal = Math.max(50, Math.ceil(Math.max.apply(null, series.map(function (d) { return Math.max(d.med, d.p95); })) * 1.2 / 10) * 10);
        const xFor = function (i) {
          if (series.length === 1) return padL + plotW / 2;
          return padL + (i / (series.length - 1)) * plotW;
        };
        const yFor = function (v) {
          return padT + plotH - (v / maxVal) * plotH;
        };

        let html = '';
        for (let i = 0; i <= 4; i++) {
          const y = padT + (i / 4) * plotH;
          const val = Math.round(maxVal - (i / 4) * maxVal);
          html += '<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="#35343D" stroke-dasharray="3 3" stroke-width="1"/>';
          html += '<text x="' + (padL - 8) + '" y="' + (y + 4) + '" text-anchor="end" fill="#928EA0" font-family="Source Code Pro, monospace" font-size="11">' + val + '</text>';
        }

        series.forEach(function (d, i) {
          html += '<text x="' + xFor(i) + '" y="' + (H - 6) + '" text-anchor="middle" fill="#928EA0" font-family="Source Code Pro, monospace" font-size="11">' + escapeHtml(d.time) + '</text>';
        });

        if (series.length >= 2) {
          const medPoints = series.map(function (d, i) { return xFor(i) + ',' + yFor(d.med); });
          html += '<polyline fill="none" stroke="#8F7FFF" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="' + medPoints.join(' ') + '"/>';
          const p95Points = series.map(function (d, i) { return xFor(i) + ',' + yFor(d.p95); });
          html += '<polyline fill="none" stroke="#22C55E" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="' + p95Points.join(' ') + '"/>';
        }

        series.forEach(function (d, i) {
          const cx = xFor(i);
          html += '<g class="h-lat-pt cursor-pointer" data-idx="' + i + '">' +
            '<circle cx="' + cx + '" cy="' + yFor(d.med) + '" r="3.5" fill="#8F7FFF"/>' +
            '<circle cx="' + cx + '" cy="' + yFor(d.p95) + '" r="3" fill="#22C55E"/>' +
            '<rect x="' + (cx - 18) + '" y="' + padT + '" width="36" height="' + plotH + '" fill="transparent"/>' +
          '</g>';
        });

        svg.innerHTML = html;
        svg.querySelectorAll('.h-lat-pt').forEach(function (g) {
          g.addEventListener('mouseenter', function () {
            const idx = Number(g.getAttribute('data-idx'));
            const pt = series[idx];
            if (!pt) return;
            tTime.textContent = pt.time;
            tMed.textContent = 'Median: ' + pt.med + ' ms';
            tP95.textContent = 'p95: ' + pt.p95 + ' ms';
            tooltip.hidden = false;
            const leftPct = (xFor(idx) / W) * 100;
            tooltip.style.left = 'min(calc(' + leftPct + '% - 40px), calc(100% - 170px))';
            tooltip.style.top = '12px';
          });
          g.addEventListener('mouseleave', function () {
            tooltip.hidden = true;
          });
        });
      }

      function renderMetricsTab(telemetry) {
        if (!telemetry || !telemetry.metrics) return;
        const m = telemetry.metrics;

        // Process
        document.getElementById('met-uptime').textContent = formatDuration(m.uptimeSeconds) + ' (' + m.uptimeSeconds + 's)';
        document.getElementById('met-start-time').textContent = String(m.processStartTimeSeconds);
        document.getElementById('met-rss').textContent = formatBytesMB(m.memory.rssBytes);
        document.getElementById('met-heap-used').textContent = formatBytesMB(m.memory.heapUsedBytes);
        document.getElementById('met-heap-total').textContent = formatBytesMB(m.memory.heapTotalBytes);
        document.getElementById('met-external').textContent = formatBytesMB(m.memory.externalBytes);

        // Webhooks
        document.getElementById('met-wh-success').textContent = Number(m.webhooks.success || 0).toLocaleString();
        document.getElementById('met-wh-failed').textContent = Number(m.webhooks.failed || 0).toLocaleString();
        document.getElementById('met-wh-total').textContent = Number(m.webhooks.total || 0).toLocaleString();
        document.getElementById('met-wh-rate').textContent = m.webhooks.successRate != null ? m.webhooks.successRate.toFixed(2) + '%' : 'N/A';
        document.getElementById('met-wh-last').textContent = m.lastWebhook.humanReadable + (m.lastWebhook.iso ? ' (' + m.lastWebhook.iso + ')' : '');

        // Tier Detection
        document.getElementById('met-td-success').textContent = Number(m.tierDetection.success || 0).toLocaleString();
        document.getElementById('met-td-failed').textContent = Number(m.tierDetection.failed || 0).toLocaleString();
        document.getElementById('met-td-total').textContent = Number(m.tierDetection.total || 0).toLocaleString();
        document.getElementById('met-td-fallback').textContent = m.tierDetection.fallbackPct.toFixed(2) + '%';
        const tdCard = document.getElementById('met-td-card');
        const tdBadge = document.getElementById('met-td-alert-badge');
        if (m.tierDetection.fallbackAlert) {
          tdCard.className = 'rounded-md bg-tertiary-container/20 border border-tertiary p-gutter-lg flex flex-col gap-gutter-md transition-colors';
          tdBadge.hidden = false;
        } else {
          tdCard.className = 'rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col gap-gutter-md transition-colors';
          tdBadge.hidden = true;
        }

        // Queue & Discord API
        const redisEl = document.getElementById('met-redis');
        redisEl.textContent = m.redisConnected ? 'Redis: Connected' : 'Redis: Disconnected';
        redisEl.className = m.redisConnected
          ? 'inline-flex items-center rounded-full bg-success-container text-on-success-container px-gutter-sm py-0.5 font-label text-label-sm'
          : 'inline-flex items-center rounded-full bg-tertiary-container text-on-tertiary-container px-gutter-sm py-0.5 font-label text-label-sm';

        document.getElementById('met-q-waiting').textContent = m.queueJobs.available ? String(m.queueJobs.waiting) : 'N/A';
        document.getElementById('met-q-active').textContent = m.queueJobs.available ? String(m.queueJobs.active) : 'N/A';
        document.getElementById('met-q-delayed').textContent = m.queueJobs.available ? String(m.queueJobs.delayed) : 'N/A';
        document.getElementById('met-q-failed').textContent = m.queueJobs.available ? String(m.queueJobs.failed) : 'N/A';
        document.getElementById('met-discord-errors').textContent = Number(m.discordApi.errorsTotal || 0).toLocaleString();
        document.getElementById('met-discord-ratelimits').textContent = Number(m.discordApi.rateLimitsTotal || 0).toLocaleString();

        // Histogram
        document.getElementById('met-hist-count').textContent = Number(m.webhookDuration.count || 0).toLocaleString();
        document.getElementById('met-hist-sum').textContent = Number(m.webhookDuration.sumSeconds || 0).toFixed(4) + 's';
        document.getElementById('met-hist-avg').textContent = Number(m.webhookDuration.avgSeconds || 0).toFixed(4) + 's';

        const buckets = m.webhookDuration.buckets || [];
        const maxCount = Math.max(1, m.webhookDuration.count || 0);
        const barsEl = document.getElementById('met-histogram-bars');
        barsEl.innerHTML = buckets.map(function (b) {
          const pct = Math.min(100, Math.round((b.count / maxCount) * 100));
          return '<div class="grid grid-cols-12 items-center gap-gutter-sm font-mono text-mono-sm">' +
            '<span class="col-span-3 sm:col-span-2 text-on-surface-variant">le="' + escapeHtml(b.le) + '"</span>' +
            '<div class="col-span-7 sm:col-span-8 h-3 rounded-full bg-surface-container-lowest border border-outline-variant overflow-hidden">' +
              '<div class="h-full bg-primary rounded-full" style="width:' + pct + '%"></div>' +
            '</div>' +
            '<span class="col-span-2 text-right text-on-surface tabular-nums">' + Number(b.count || 0) + '</span>' +
          '</div>';
        }).join('');

        // Raw Prometheus Text
        document.getElementById('prometheus-raw-pre').innerHTML = '<code>' + escapeHtml(telemetry.prometheusText || '') + '</code>';
      }

      async function loadSystemAndOverview() {
        try {
          const data = await fetchAPI('/data/system');
          SYSTEM_DATA = data;
          setBanner('system-error-banner', 'system-error-text', '');
          setBanner('health-error-banner', 'health-error-text', '');
          setBanner('metrics-error-banner', 'metrics-error-text', '');

          renderAnalyticsOverview(data);
          renderSystemOverview(data.telemetry);
          renderHealthTab(data.telemetry);
          renderMetricsTab(data.telemetry);
          return true;
        } catch (err) {
          const msg = 'Failed to load system & overview telemetry (' + (err && err.message ? err.message : 'network error') + ')';
          setBanner('system-error-banner', 'system-error-text', msg);
          setBanner('health-error-banner', 'health-error-text', msg);
          setBanner('metrics-error-banner', 'metrics-error-text', msg);
          return false;
        }
      }

      async function loadTiers() {
        const data = await fetchAPI('/data/tiers');
        TIERS = (Array.isArray(data) ? data : []).map(function (item, idx) {
          const swatch = PALETTE[idx % PALETTE.length];
          return {
            id: item.tierId,
            label: item.tierName || item.tierId,
            count: Number(item.count || 0),
            color: swatch.color,
            dotClass: swatch.dotClass
          };
        });
        renderDonut();
        if (ACTIVITY_ROWS.length > 0) renderTable();
      }

      async function loadGrowth() {
        const data = await fetchAPI('/data/growth', 'range=' + encodeURIComponent(activeRange));
        const labels = data.labels || [];
        const cumulative = data.cumulative || [];
        const newPerDay = data.newPerDay || [];
        GROWTH_POINTS = labels.map(function (lbl, i) {
          return {
            date: formatShortDate(lbl),
            total: Number(cumulative[i] || 0),
            daily: Number(newPerDay[i] || 0)
          };
        });
        renderGrowth();
      }

      async function loadRecent() {
        const data = await fetchAPI('/data/recent');
        ACTIVITY_ROWS = (Array.isArray(data) ? data : []).map(function (m, idx) {
          const ts = parseClientTimestamp(m.updated_at);
          const d = new Date(ts);
          return {
            id: m.member_id || ('row-' + idx),
            name: m.full_name || 'Unknown Patron',
            tierId: m.current_tier_id || 'free',
            tierLabel: m.tier_name || m.current_tier_id || 'Free',
            updated: getTimeAgo(d),
            iso: isNaN(d.getTime()) ? '' : d.toISOString()
          };
        });
        renderTable();
      }

      function renderDonut() {
        const svg = document.getElementById('tier-donut');
        const legend = document.getElementById('tier-legend');
        const centerVal = document.getElementById('donut-center-value');
        const centerLbl = document.getElementById('donut-center-label');
        const total = TIERS.reduce(function (sum, t) { return sum + t.count; }, 0);
        const cx = 110, cy = 110, r = 80, strokeW = 28;
        const circumference = 2 * Math.PI * r;

        svg.innerHTML = '';
        legend.innerHTML = '';

        if (TIERS.length === 0 || total === 0) {
          const ring = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
          ring.setAttribute('cx', cx);
          ring.setAttribute('cy', cy);
          ring.setAttribute('r', r);
          ring.setAttribute('fill', 'none');
          ring.setAttribute('stroke', '#35343D');
          ring.setAttribute('stroke-width', strokeW);
          svg.appendChild(ring);
          centerVal.textContent = '0';
          centerLbl.textContent = 'Patrons';
          legend.innerHTML = '<div class="font-body text-body-sm text-on-surface-variant py-gutter-sm">No tier distribution data yet.</div>';
          return;
        }

        if (activeTierFilter && !TIERS.some(function (t) { return t.id === activeTierFilter; })) {
          activeTierFilter = null;
        }

        const activeMeta = activeTierFilter ? getTierMeta(activeTierFilter) : null;
        centerVal.textContent = activeMeta ? activeMeta.count : total;
        centerLbl.textContent = activeMeta ? activeMeta.label : 'Patrons';

        let offset = 0;
        TIERS.forEach(function (tier) {
          const fraction = tier.count / total;
          const dash = Math.max(fraction * circumference, 2);
          const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
          circle.setAttribute('cx', cx);
          circle.setAttribute('cy', cy);
          circle.setAttribute('r', r);
          circle.setAttribute('fill', 'none');
          circle.setAttribute('stroke', tier.color);
          circle.setAttribute('stroke-width', strokeW);
          circle.setAttribute('stroke-dasharray', dash + ' ' + Math.max(0, circumference - dash));
          circle.setAttribute('stroke-dashoffset', -offset);
          circle.setAttribute('transform', 'rotate(-90 ' + cx + ' ' + cy + ')');
          circle.setAttribute('class', 'cursor-pointer transition-opacity');
          circle.style.opacity = activeTierFilter && activeTierFilter !== tier.id ? '0.28' : '1';

          circle.addEventListener('mouseenter', function () {
            centerVal.textContent = tier.count;
            centerLbl.textContent = tier.label;
          });
          circle.addEventListener('mouseleave', function () {
            const meta = activeTierFilter ? getTierMeta(activeTierFilter) : null;
            centerVal.textContent = meta ? meta.count : total;
            centerLbl.textContent = meta ? meta.label : 'Patrons';
          });
          circle.addEventListener('click', function () { toggleTierFilter(tier.id); });
          svg.appendChild(circle);
          offset += fraction * circumference;

          const pct = ((tier.count / total) * 100).toFixed(1);
          const isSelected = activeTierFilter === tier.id;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'w-full flex items-center justify-between gap-gutter-sm rounded px-gutter-sm py-gutter-xs text-left transition-colors ' +
            (isSelected ? 'bg-surface-container-high border border-primary' : 'hover:bg-surface-container border border-transparent');
          btn.innerHTML =
            '<span class="flex items-center gap-gutter-sm min-w-0">' +
              '<span class="w-2.5 h-2.5 rounded-full shrink-0 ' + tier.dotClass + '" aria-hidden="true"></span>' +
              '<span class="font-mono text-mono-sm text-on-surface truncate">' + escapeHtml(tier.label) + '</span>' +
            '</span>' +
            '<span class="flex items-center gap-gutter-sm shrink-0">' +
              '<span class="font-label text-label-md text-on-surface tabular-nums">' + tier.count + '</span>' +
              '<span class="font-mono text-mono-sm text-outline tabular-nums w-12 text-right">' + pct + '%</span>' +
            '</span>';
          btn.addEventListener('click', function () { toggleTierFilter(tier.id); });
          legend.appendChild(btn);
        });
      }

      function renderGrowth() {
        const svg = document.getElementById('growth-chart');
        const tooltip = document.getElementById('growth-tooltip');
        const tDate = document.getElementById('tooltip-date');
        const tTotal = document.getElementById('tooltip-total');
        const tNew = document.getElementById('tooltip-new');
        const data = GROWTH_POINTS;

        const W = 560, H = 230;
        const padL = 40, padR = 36, padT = 16, padB = 28;
        const plotW = W - padL - padR;
        const plotH = H - padT - padB;

        if (!data || data.length === 0) {
          svg.innerHTML = '<text x="' + (W / 2) + '" y="' + (H / 2) + '" text-anchor="middle" fill="#928EA0" font-family="Instrument Sans, sans-serif" font-size="13">No patron growth data yet.</text>';
          return;
        }

        const rawMinT = Math.min.apply(null, data.map(function (d) { return d.total; }));
        const rawMaxT = Math.max.apply(null, data.map(function (d) { return d.total; }));
        const minT = Math.max(0, rawMinT - 1);
        const spanT = Math.max(4, Math.ceil((rawMaxT + 1 - minT) / 4) * 4);
        const maxT = minT + spanT;
        const rawMaxD = Math.max.apply(null, data.map(function (d) { return d.daily; }));
        const maxD = rawMaxD <= 2 ? 2 : Math.ceil(rawMaxD / 4) * 4;

        const xFor = function (i) {
          if (data.length === 1) return padL + plotW / 2;
          return padL + (i / (data.length - 1)) * plotW;
        };
        const yTotal = function (v) { return padT + plotH - ((v - minT) / (maxT - minT)) * plotH; };
        const yDaily = function (v) { return padT + plotH - (v / maxD) * plotH; };

        let html = '<defs>' +
          '<linearGradient id="totalAreaGrad" x1="0" y1="0" x2="0" y2="1">' +
            '<stop offset="0%" stop-color="#8F7FFF" stop-opacity="0.28"/>' +
            '<stop offset="100%" stop-color="#8F7FFF" stop-opacity="0.0"/>' +
          '</linearGradient>' +
        '</defs>';

        const steps = 4;
        for (let i = 0; i <= steps; i++) {
          const y = padT + (i / steps) * plotH;
          const totalVal = Math.round(maxT - (i / steps) * (maxT - minT));
          const dailyVal = (maxD - (i / steps) * maxD).toFixed(maxD >= 4 ? 0 : 1);
          html += '<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="#35343D" stroke-dasharray="3 3" stroke-width="1"/>';
          html += '<text x="' + (padL - 8) + '" y="' + (y + 4) + '" text-anchor="end" fill="#928EA0" font-family="Source Code Pro, monospace" font-size="11">' + totalVal + '</text>';
          html += '<text x="' + (W - padR + 8) + '" y="' + (y + 4) + '" text-anchor="start" fill="#928EA0" font-family="Source Code Pro, monospace" font-size="11">' + dailyVal + '</text>';
        }

        const labelStep = data.length > 35 ? 14 : data.length > 12 ? 5 : data.length > 8 ? 2 : 1;
        data.forEach(function (d, i) {
          const isLast = i === data.length - 1;
          const isNearLast = data.length > 8 && i >= data.length - Math.max(2, Math.floor(labelStep / 2));
          if ((!isNearLast && i % labelStep === 0) || isLast) {
            html += '<text x="' + xFor(i) + '" y="' + (H - 6) + '" text-anchor="middle" fill="#928EA0" font-family="Source Code Pro, monospace" font-size="11">' + escapeHtml(d.date) + '</text>';
          }
        });

        if (data.length >= 2) {
          const totalPoints = data.map(function (d, i) { return xFor(i) + ',' + yTotal(d.total); });
          const areaPath = 'M ' + xFor(0) + ',' + (padT + plotH) + ' L ' + totalPoints.join(' L ') + ' L ' + xFor(data.length - 1) + ',' + (padT + plotH) + ' Z';
          html += '<path d="' + areaPath + '" fill="url(#totalAreaGrad)"/>';
          html += '<polyline fill="none" stroke="#8F7FFF" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="' + totalPoints.join(' ') + '"/>';

          const dailyPoints = data.map(function (d, i) { return xFor(i) + ',' + yDaily(d.daily); });
          html += '<polyline fill="none" stroke="#22C55E" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="' + dailyPoints.join(' ') + '"/>';
        }

        data.forEach(function (d, i) {
          const cx = xFor(i);
          const cyT = yTotal(d.total);
          const cyD = yDaily(d.daily);
          html += '<g class="growth-point cursor-pointer" data-idx="' + i + '">' +
            '<circle cx="' + cx + '" cy="' + cyT + '" r="3.5" fill="#8F7FFF"/>' +
            '<circle cx="' + cx + '" cy="' + cyD + '" r="3" fill="#22C55E"/>' +
            '<rect x="' + (cx - 10) + '" y="' + padT + '" width="20" height="' + plotH + '" fill="transparent"/>' +
          '</g>';
        });

        svg.innerHTML = html;

        svg.querySelectorAll('.growth-point').forEach(function (g) {
          g.addEventListener('mouseenter', function () {
            const idx = Number(g.getAttribute('data-idx'));
            const pt = data[idx];
            if (!pt) return;
            tDate.textContent = pt.date;
            tTotal.textContent = 'Total: ' + pt.total;
            tNew.textContent = 'New: +' + pt.daily;
            tooltip.hidden = false;
            const leftPct = (xFor(idx) / W) * 100;
            tooltip.style.left = 'min(calc(' + leftPct + '% - 40px), calc(100% - 160px))';
            tooltip.style.top = '12px';
          });
          g.addEventListener('mouseleave', function () {
            tooltip.hidden = true;
          });
        });
      }

      function renderTable() {
        const tbody = document.getElementById('activity-tbody');
        const countText = document.getElementById('activity-count-text');
        const clearBtn = document.getElementById('clear-tier-filter');
        const activeTierLbl = document.getElementById('active-tier-label');

        if (activeTierFilter) {
          clearBtn.hidden = false;
          activeTierLbl.textContent = 'Tier: ' + getTierMeta(activeTierFilter).label;
        } else {
          clearBtn.hidden = true;
        }

        const q = searchQuery.trim().toLowerCase();
        const filtered = ACTIVITY_ROWS.filter(function (row) {
          const matchesTier = !activeTierFilter || row.tierId === activeTierFilter;
          const matchesQuery = !q ||
            row.name.toLowerCase().indexOf(q) !== -1 ||
            row.tierLabel.toLowerCase().indexOf(q) !== -1 ||
            row.tierId.toLowerCase().indexOf(q) !== -1;
          return matchesTier && matchesQuery;
        });

        countText.textContent = filtered.length;
        tbody.innerHTML = '';

        if (filtered.length === 0) {
          tbody.innerHTML =
            '<tr><td colspan="3" class="py-gutter-xl px-gutter-md text-center">' +
              '<span class="font-body text-body-sm text-on-surface-variant">No matching patron activity found.</span>' +
            '</td></tr>';
          return;
        }

        filtered.forEach(function (row) {
          const meta = getTierMeta(row.tierId, row.tierLabel);
          const isSelected = selectedMemberId === row.id;
          const tr = document.createElement('tr');
          tr.setAttribute('aria-selected', isSelected ? 'true' : 'false');
          tr.className = 'cursor-pointer transition-colors ' +
            (isSelected ? 'bg-surface-container-high' : 'hover:bg-surface-container');
          tr.innerHTML =
            '<td class="py-gutter-sm px-gutter-md">' +
              '<span class="' + (isSelected ? 'font-title text-title-md' : 'font-body text-body-md') + ' text-on-surface">' + escapeHtml(row.name) + '</span>' +
            '</td>' +
            '<td class="py-gutter-sm px-gutter-md">' +
              '<span class="inline-flex items-center gap-gutter-xs rounded-full bg-secondary-container text-on-secondary-container border border-outline-variant px-gutter-sm py-gutter-xs">' +
                '<span class="w-2 h-2 rounded-full ' + meta.dotClass + '" aria-hidden="true"></span>' +
                '<span class="font-mono text-mono-sm tabular-nums">' + escapeHtml(row.tierLabel) + '</span>' +
              '</span>' +
            '</td>' +
            '<td class="py-gutter-sm px-gutter-md text-right" title="' + escapeHtml(row.iso) + '">' +
              '<span class="font-mono text-mono-sm text-on-surface-variant tabular-nums">' + escapeHtml(row.updated) + '</span>' +
            '</td>';
          tr.addEventListener('click', function () {
            selectedMemberId = row.id;
            renderTable();
          });
          tbody.appendChild(tr);
        });
      }

      function toggleTierFilter(tierId) {
        activeTierFilter = activeTierFilter === tierId ? null : tierId;
        renderDonut();
        renderTable();
      }

      function setStatusBadge(state) {
        const badge = document.getElementById('status-badge');
        const dot = document.getElementById('status-dot');
        const text = document.getElementById('status-text');
        if (state === 'loading') {
          badge.className = 'inline-flex items-center gap-gutter-xs rounded-full bg-surface-container-high text-on-surface-variant px-gutter-sm py-gutter-xs';
          dot.className = 'w-2 h-2 rounded-full bg-primary';
          text.textContent = 'SYNCING';
        } else if (state === 'live') {
          badge.className = 'inline-flex items-center gap-gutter-xs rounded-full bg-success-container text-on-success-container px-gutter-sm py-gutter-xs';
          dot.className = 'w-2 h-2 rounded-full bg-success';
          text.textContent = 'LIVE';
        } else {
          badge.className = 'inline-flex items-center gap-gutter-xs rounded-full bg-error-container text-on-error-container px-gutter-sm py-gutter-xs';
          dot.className = 'w-2 h-2 rounded-full bg-error';
          text.textContent = 'ERROR';
        }
      }

      function setRefreshingVisual(active) {
        const icon = document.getElementById('refresh-icon');
        if (active) {
          icon.className = 'material-symbols-outlined text-headline-md animate-spin-slow';
        } else {
          icon.className = 'material-symbols-outlined text-headline-md';
        }
      }

      async function loadAll() {
        if (isRefreshing) return;
        isRefreshing = true;
        refreshCountdown = AUTO_REFRESH_INTERVAL;
        setRefreshingVisual(true);
        setStatusBadge('loading');

        try {
          const results = await Promise.allSettled([
            loadSystemAndOverview(),
            loadTiers(),
            loadGrowth(),
            loadRecent()
          ]);

          const sysOk = results[0].status === 'fulfilled' && results[0].value === true;
          const anyAnalyticsFailed =
            results[1].status === 'rejected' ||
            results[2].status === 'rejected' ||
            results[3].status === 'rejected';

          if (anyAnalyticsFailed) {
            setBanner('analytics-error-banner', 'analytics-error-text', 'Some analytics charts failed to load. Check database connectivity.');
          }

          setStatusBadge(sysOk ? 'live' : 'error');

          const now = new Date();
          const hh = String(now.getHours()).padStart(2, '0');
          const mm = String(now.getMinutes()).padStart(2, '0');
          const ss = String(now.getSeconds()).padStart(2, '0');
          document.getElementById('last-updated-time').textContent = hh + ':' + mm + ':' + ss;
        } finally {
          isRefreshing = false;
          setRefreshingVisual(false);
          updateAutoRefreshUI();
        }
      }

      function switchTab(tabName) {
        activeTab = tabName;
        ['overview', 'health', 'metrics'].forEach(function (name) {
          const panel = document.getElementById('panel-' + name);
          const btn = document.getElementById('tab-btn-' + name);
          const active = name === activeTab;
          panel.hidden = !active;
          btn.setAttribute('aria-selected', active ? 'true' : 'false');
          btn.className = active
            ? 'tab-btn inline-flex items-center gap-gutter-xs rounded-sm px-gutter-md py-gutter-xs font-label text-label-md bg-primary text-on-primary transition-colors'
            : 'tab-btn inline-flex items-center gap-gutter-xs rounded-sm px-gutter-md py-gutter-xs font-label text-label-md text-on-surface-variant hover:text-on-surface hover:bg-surface-container transition-colors';
        });
      }

      function updateAutoRefreshUI() {
        const btn = document.getElementById('auto-refresh-toggle');
        const dot = document.getElementById('auto-refresh-dot');
        const lbl = document.getElementById('auto-refresh-label');
        btn.setAttribute('aria-pressed', autoRefreshEnabled ? 'true' : 'false');
        if (autoRefreshEnabled) {
          dot.className = 'w-2 h-2 rounded-full bg-success';
          lbl.textContent = 'Auto: ' + refreshCountdown + 's';
        } else {
          dot.className = 'w-2 h-2 rounded-full bg-outline';
          lbl.textContent = 'Auto: Paused';
        }
      }

      function copyTextToClipboard(text, labelEl, defaultLabel) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).catch(function () {});
        } else {
          try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
          } catch (_e) {}
        }
        labelEl.textContent = 'Copied';
        setTimeout(function () { labelEl.textContent = defaultLabel; }, 1500);
      }

      document.querySelectorAll('.tab-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          switchTab(btn.getAttribute('data-tab'));
        });
      });

      document.getElementById('auto-refresh-toggle').addEventListener('click', function () {
        autoRefreshEnabled = !autoRefreshEnabled;
        if (autoRefreshEnabled) {
          refreshCountdown = AUTO_REFRESH_INTERVAL;
        }
        updateAutoRefreshUI();
      });

      document.getElementById('clear-tier-filter').addEventListener('click', function () {
        toggleTierFilter(activeTierFilter);
      });

      document.getElementById('activity-search').addEventListener('input', function (e) {
        searchQuery = e.target.value;
        renderTable();
      });

      document.querySelectorAll('.range-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          activeRange = btn.getAttribute('data-range');
          document.getElementById('growth-title').textContent =
            'Patron Growth (' + (activeRange === '7d' ? '7 days' : activeRange === '30d' ? '30 days' : '90 days') + ')';
          document.querySelectorAll('.range-btn').forEach(function (b) {
            const active = b.getAttribute('data-range') === activeRange;
            b.setAttribute('aria-pressed', active ? 'true' : 'false');
            b.className = active
              ? 'range-btn rounded-sm px-gutter-sm py-0.5 font-label text-label-sm bg-primary text-on-primary transition-colors'
              : 'range-btn rounded-sm px-gutter-sm py-0.5 font-label text-label-sm text-on-surface-variant transition-colors hover:text-on-surface hover:bg-surface-container';
          });
          loadGrowth().catch(function () {
            setBanner('analytics-error-banner', 'analytics-error-text', 'Failed to load patron growth chart.');
          });
        });
      });

      document.querySelectorAll('.health-range-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          activeHealthRange = btn.getAttribute('data-health-range');
          document.getElementById('health-latency-title').textContent = 'Response Latency (' + activeHealthRange + ')';
          document.querySelectorAll('.health-range-btn').forEach(function (b) {
            const active = b.getAttribute('data-health-range') === activeHealthRange;
            b.setAttribute('aria-pressed', active ? 'true' : 'false');
            b.className = active
              ? 'health-range-btn rounded-sm px-gutter-sm py-0.5 font-label text-label-sm bg-primary text-on-primary'
              : 'health-range-btn rounded-sm px-gutter-sm py-0.5 font-label text-label-sm text-on-surface-variant hover:text-on-surface hover:bg-surface-container';
          });
          if (SYSTEM_DATA && SYSTEM_DATA.telemetry && SYSTEM_DATA.telemetry.health && SYSTEM_DATA.telemetry.health.telemetry) {
            const series = SYSTEM_DATA.telemetry.health.telemetry.series || {};
            renderHealthLatencyChart(series[activeHealthRange] || []);
          }
        });
      });

      document.getElementById('copy-prom-btn').addEventListener('click', function () {
        const text = (SYSTEM_DATA && SYSTEM_DATA.telemetry && SYSTEM_DATA.telemetry.prometheusText) || document.getElementById('prometheus-raw-pre').textContent;
        copyTextToClipboard(text, document.getElementById('copy-prom-label'), 'Copy Prometheus');
      });

      document.getElementById('copy-health-json-btn').addEventListener('click', function () {
        const payload = SYSTEM_DATA && SYSTEM_DATA.telemetry && SYSTEM_DATA.telemetry.health ? SYSTEM_DATA.telemetry.health.payload : null;
        const text = payload ? JSON.stringify(payload, null, 2) : document.getElementById('health-json-pre').textContent;
        copyTextToClipboard(text, document.getElementById('copy-health-json-label'), 'Copy JSON');
      });

      document.getElementById('refresh-btn').addEventListener('click', function () {
        loadAll();
      });

      setInterval(function () {
        if (!autoRefreshEnabled || isRefreshing) return;
        refreshCountdown -= 1;
        if (refreshCountdown <= 0) {
          loadAll();
        } else {
          updateAutoRefreshUI();
        }
      }, 1000);

      updateAutoRefreshUI();
      loadAll();
    })();
  </script>
</body></html>`;
}
