import { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { getSupabase } from '../database/supabase';

/**
 * Verify dashboard JWT token.
 * Returns the payload if valid, null otherwise.
 */
function verifyDashboardToken(token: string): any {
    try {
        const secret = config.webhookSecret;
        if (!secret) return null;
        const payload = jwt.verify(token, secret) as any;
        if (payload.type !== 'dashboard') return null;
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

/**
 * Dashboard Fastify plugin.
 * Serves the DISBot Analytics SPA gated by JWT.
 */
export const dashboardPlugin: FastifyPluginAsync = async (fastify, _opts) => {

    // Auth hook for all dashboard routes
    fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        const query = request.query as Record<string, string>;
        const token = query.token;

        if (!token || !verifyDashboardToken(token)) {
            return reply.code(401).type('text/html').send(`
                <html><body style="background:#0E0D15;color:#E5E0EC;font-family:'Instrument Sans',system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
                <div style="text-align:center;background:#1C1B23;border:1px solid #35343D;border-radius:12px;padding:2rem 2.5rem;max-width:420px">
                    <h1 style="color:#FFB4AB;margin:0 0 0.75rem 0;font-size:1.35rem">🔒 Access Denied</h1>
                    <p style="color:#C9C4D6;margin:0 0 0.5rem 0">This dashboard link is invalid or expired.</p>
                    <p style="color:#928EA0;font-size:0.9rem;margin:0">Use <code>/admin dashboard</code> in Discord to generate a new link.</p>
                </div></body></html>
            `);
        }
    });

    // ── API Endpoints ──────────────────────────────────────

    fastify.get('/data/overview', async (_request: FastifyRequest, reply: FastifyReply) => {
        try {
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

            return reply.send({
                totalMembers,
                totalPosts,
                activeTiers,
                roleMappings,
                recentMembers30d,
                totalTiers,
            });
        } catch (err: any) {
            return reply.code(500).send({ error: err.message });
        }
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
            return reply.code(500).send({ error: err.message });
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
            return reply.code(500).send({ error: err.message });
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
            return reply.code(500).send({ error: err.message });
        }
    });

    // ── SPA HTML ────────────────────────────────────────────────

    fastify.get('/', async (request: FastifyRequest, reply: FastifyReply) => {
        const query = request.query as Record<string, string>;
        const token = query.token;

        return reply.type('text/html; charset=utf-8').send(getDashboardHTML(token));
    });
};

export function getDashboardHTML(token: string): string {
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
        'page-margin': '24px',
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
        'display-md': ['36px', { lineHeight: '40px', letterSpacing: '-0.5px', fontWeight: '600' }],
        'display-md-mobile': ['28px', { lineHeight: '32px', letterSpacing: '-0.25px', fontWeight: '600' }],
        'headline-lg': ['24px', { lineHeight: '30px', letterSpacing: '-0.25px', fontWeight: '600' }],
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
  </style>
</head>
<body class="bg-background text-on-background font-body antialiased selection:bg-primary-container selection:text-on-primary-container">
  <div class="min-h-[1024px] flex flex-col" data-stitch-vh="min-h-[1024px]===min-h-screen">

    <!-- Top Header -->
    <header class="sticky top-0 z-20 bg-surface border-b border-outline-variant">
      <div class="max-w-7xl mx-auto px-page-margin py-gutter-md flex flex-wrap items-center justify-between gap-gutter-md">
        <div class="flex items-center gap-gutter-md">
          <div class="w-9 h-9 rounded bg-primary-container text-on-primary-container border border-outline-variant flex items-center justify-center" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
              <rect x="2.5" y="10.5" width="3.5" height="7" rx="1" fill="currentColor" opacity="0.65"></rect>
              <rect x="8.25" y="5.5" width="3.5" height="12" rx="1" fill="currentColor"></rect>
              <rect x="14" y="2.5" width="3.5" height="15" rx="1" fill="#22C55E"></rect>
            </svg>
          </div>
          <div class="flex items-center gap-gutter-sm">
            <h1 data-design-text-token="headline-lg" class="font-headline text-headline-lg text-on-surface">DISBot Analytics</h1>
            <!-- COMPONENT: badge-success -->
            <span id="status-badge" data-component-id="badge-success" data-component-type="badge" data-component-variant="success" role="status" class="inline-flex items-center gap-gutter-xs rounded-full bg-success-container text-on-success-container px-gutter-sm py-gutter-xs">
              <span id="status-dot" class="w-2 h-2 rounded-full bg-success" aria-hidden="true"></span>
              <span id="status-text" data-design-text-token="label-sm" class="font-label text-label-sm uppercase">LIVE</span>
            </span>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-gutter-md">
          <!-- Time-Range Segmented Pill -->
          <div class="inline-flex items-center rounded bg-surface-container-low border border-outline-variant p-gutter-xs gap-gutter-xs" role="group" aria-label="Growth time window">
            <button type="button" data-range="7d" class="range-btn rounded-sm px-gutter-sm py-gutter-xs font-label text-label-md text-on-surface-variant transition-colors duration-state-change ease-state-change hover:text-on-surface hover:bg-surface-container">
              <span data-design-text-token="label-md">7d</span>
            </button>
            <button type="button" data-range="30d" aria-pressed="true" class="range-btn rounded-sm px-gutter-sm py-gutter-xs font-label text-label-md bg-primary text-on-primary transition-colors duration-state-change ease-state-change">
              <span data-design-text-token="label-md">30d</span>
            </button>
            <button type="button" data-range="90d" class="range-btn rounded-sm px-gutter-sm py-gutter-xs font-label text-label-md text-on-surface-variant transition-colors duration-state-change ease-state-change hover:text-on-surface hover:bg-surface-container">
              <span data-design-text-token="label-md">90d</span>
            </button>
          </div>

          <div class="flex items-center gap-gutter-sm">
            <span data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface-variant tabular-nums">Last updated: <span id="last-updated-time">—</span></span>
            <!-- COMPONENT: button-icon -->
            <button id="refresh-btn" data-component-id="button-icon" data-component-type="button" data-component-variant="icon" type="button" aria-label="Refresh telemetry" class="inline-flex items-center justify-center w-9 h-9 rounded bg-surface-container-low text-on-surface-variant border border-outline-variant transition-colors duration-state-change ease-state-change hover:bg-surface-container-high hover:text-on-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
              <span class="material-symbols-outlined text-headline-md">refresh</span>
            </button>
          </div>
        </div>
      </div>
    </header>

    <!-- Main Content -->
    <main class="flex-1 max-w-7xl w-full mx-auto px-page-margin py-gutter-xl flex flex-col gap-gutter-xl">

      <!-- KPI Strip (4 Equal Cards) -->
      <section aria-label="Key metrics" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-gutter-md items-stretch">
        <!-- KPI 1: Total Patrons -->
        <article data-component-id="card-elevated" data-component-type="card" data-component-variant="elevated" class="h-full rounded-md bg-surface-container-low border border-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-sm">
          <header class="flex items-center justify-between gap-gutter-sm">
            <span data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant">Total Patrons</span>
            <span class="material-symbols-outlined text-title-md text-primary" aria-hidden="true">group</span>
          </header>
          <div class="flex items-baseline justify-between gap-gutter-sm">
            <span id="totalMembers" data-design-text-token="display-md" class="font-display text-display-md text-on-surface tabular-nums">—</span>
            <span id="totalMembersDelta" data-design-text-token="label-md" class="font-label text-label-md text-success tabular-nums">—</span>
          </div>
        </article>

        <!-- KPI 2: Tracked Posts -->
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

        <!-- KPI 3: Active Tiers -->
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

        <!-- KPI 4: Role Mappings -->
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
            <!-- Donut SVG -->
            <div class="sm:col-span-5 flex items-center justify-center relative">
              <svg id="tier-donut" viewBox="0 0 220 220" class="w-48 h-48" role="img" aria-label="Tier Distribution donut chart">
                <!-- Segments rendered by inline script -->
              </svg>
              <div class="absolute inset-0 flex flex-col items-center justify-center pointer-events-none px-4 text-center">
                <span id="donut-center-value" data-design-text-token="headline-lg" class="font-headline text-headline-lg text-on-surface tabular-nums">—</span>
                <span id="donut-center-label" data-design-text-token="label-md" class="font-label text-label-md text-on-surface-variant truncate max-w-[110px]">Patrons</span>
              </div>
            </div>

            <!-- Interactive Legend -->
            <div id="tier-legend" class="sm:col-span-7 flex flex-col gap-gutter-xs">
              <!-- Populated by script -->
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
          </header>

          <div class="relative flex-1 rounded bg-surface-container-lowest border border-outline-variant p-gutter-md flex flex-col justify-center">
            <svg id="growth-chart" viewBox="0 0 560 230" class="w-full h-56 overflow-visible" role="img" aria-label="Patron Growth dual-axis line chart">
              <!-- Rendered by inline script -->
            </svg>
            <!-- Hover Tooltip -->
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

            <div class="flex flex-wrap items-center gap-gutter-sm">
              <!-- Active Tier Filter Chip -->
              <button id="clear-tier-filter" hidden type="button" class="inline-flex items-center gap-gutter-xs rounded-full bg-primary-container text-on-primary-container px-gutter-sm py-gutter-xs font-label text-label-md transition-colors duration-state-change ease-state-change hover:bg-secondary-container">
                <span id="active-tier-label" data-design-text-token="label-md" class="font-mono text-mono-sm"></span>
                <span class="material-symbols-outlined text-body-sm" aria-hidden="true">close</span>
              </button>

              <!-- Search Input -->
              <div class="relative">
                <span class="material-symbols-outlined text-body-md text-outline absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true">search</span>
                <input id="activity-search" type="search" placeholder="Search patron name..." aria-label="Search patron name" class="w-56 rounded bg-surface-container-lowest border border-outline-variant pl-8 pr-gutter-sm py-gutter-xs font-body text-body-sm text-on-surface placeholder:text-outline focus:border-primary focus:ring-0">
              </div>
            </div>
          </header>

          <div data-component-id="table-standard" data-component-type="table" data-component-variant="standard" class="w-full overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b border-outline-variant text-on-surface-variant">
                  <th scope="col" class="py-gutter-sm px-gutter-md font-label text-label-md">
                    <span data-design-text-token="label-md">Name</span>
                  </th>
                  <th scope="col" class="py-gutter-sm px-gutter-md font-label text-label-md">
                    <span data-design-text-token="label-md">Tier</span>
                  </th>
                  <th scope="col" class="py-gutter-sm px-gutter-md font-label text-label-md text-right">
                    <span data-design-text-token="label-md">Last Updated</span>
                  </th>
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

    </main>
  </div>

  <script>
    (function () {
      const TOKEN = ${serializedToken};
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

      let activeTierFilter = null;
      let searchQuery = '';
      let activeRange = '30d';
      let selectedMemberId = null;

      function escapeHtml(str) {
        return String(str == null ? '' : str)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      async function fetchAPI(endpoint, extraParams) {
        const sep = '?token=' + encodeURIComponent(TOKEN) + (extraParams ? '&' + extraParams : '');
        const url = BASE + endpoint + sep;
        const res = await fetch(url);
        if (!res.ok) throw new Error('API error: ' + res.status);
        return await res.json();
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
        if (parts.length === 3) {
          return parts[1] + '/' + parts[2];
        }
        const d = new Date(isoDate);
        if (isNaN(d.getTime())) return String(isoDate);
        return String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0');
      }

      async function loadOverview() {
        const data = await fetchAPI('/data/overview');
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
        if (ACTIVITY_ROWS.length > 0) {
          renderTable();
        }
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
          circle.setAttribute('class', 'cursor-pointer transition-opacity duration-state-change ease-state-change');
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
          btn.className = 'w-full flex items-center justify-between gap-gutter-sm rounded px-gutter-sm py-gutter-xs text-left transition-colors duration-state-change ease-state-change ' +
            (isSelected ? 'bg-surface-container-high border border-primary' : 'hover:bg-surface-container border border-transparent');
          btn.innerHTML =
            '<span class="flex items-center gap-gutter-sm min-w-0">' +
              '<span class="w-2.5 h-2.5 rounded-full shrink-0 ' + tier.dotClass + '" aria-hidden="true"></span>' +
              '<span data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface truncate">' + escapeHtml(tier.label) + '</span>' +
            '</span>' +
            '<span class="flex items-center gap-gutter-sm shrink-0">' +
              '<span data-design-text-token="label-md" class="font-label text-label-md text-on-surface tabular-nums">' + tier.count + '</span>' +
              '<span data-design-text-token="mono-sm" class="font-mono text-mono-sm text-outline tabular-nums w-12 text-right">' + pct + '%</span>' +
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
              '<span data-design-text-token="body-sm" class="font-body text-body-sm text-on-surface-variant">No matching patron activity found.</span>' +
            '</td></tr>';
          return;
        }

        filtered.forEach(function (row) {
          const meta = getTierMeta(row.tierId, row.tierLabel);
          const isSelected = selectedMemberId === row.id;
          const tr = document.createElement('tr');
          tr.setAttribute('aria-selected', isSelected ? 'true' : 'false');
          tr.className = 'cursor-pointer transition-colors duration-state-change ease-state-change ' +
            (isSelected ? 'bg-surface-container-high' : 'hover:bg-surface-container');
          tr.innerHTML =
            '<td class="py-gutter-sm px-gutter-md">' +
              '<span data-design-text-token="' + (isSelected ? 'title-md' : 'body-md') + '" class="' + (isSelected ? 'font-title text-title-md' : 'font-body text-body-md') + ' text-on-surface">' + escapeHtml(row.name) + '</span>' +
            '</td>' +
            '<td class="py-gutter-sm px-gutter-md">' +
              '<span data-component-id="badge-tier" data-component-type="badge" data-component-variant="status" class="inline-flex items-center gap-gutter-xs rounded-full bg-secondary-container text-on-secondary-container border border-outline-variant px-gutter-sm py-gutter-xs">' +
                '<span class="w-2 h-2 rounded-full ' + meta.dotClass + '" aria-hidden="true"></span>' +
                '<span data-design-text-token="mono-sm" class="font-mono text-mono-sm tabular-nums">' + escapeHtml(row.tierLabel) + '</span>' +
              '</span>' +
            '</td>' +
            '<td class="py-gutter-sm px-gutter-md text-right" title="' + escapeHtml(row.iso) + '">' +
              '<span data-design-text-token="mono-sm" class="font-mono text-mono-sm text-on-surface-variant tabular-nums">' + escapeHtml(row.updated) + '</span>' +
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

      function setStatusLive(ok) {
        const badge = document.getElementById('status-badge');
        const dot = document.getElementById('status-dot');
        const text = document.getElementById('status-text');
        if (ok) {
          badge.className = 'inline-flex items-center gap-gutter-xs rounded-full bg-success-container text-on-success-container px-gutter-sm py-gutter-xs';
          dot.className = 'w-2 h-2 rounded-full bg-success';
          text.textContent = 'LIVE';
        } else {
          badge.className = 'inline-flex items-center gap-gutter-xs rounded-full bg-error-container text-on-error-container px-gutter-sm py-gutter-xs';
          dot.className = 'w-2 h-2 rounded-full bg-error';
          text.textContent = 'ERROR';
        }
      }

      async function loadAll() {
        try {
          await Promise.all([
            loadOverview(),
            loadTiers(),
            loadGrowth(),
            loadRecent()
          ]);
          setStatusLive(true);
          const now = new Date();
          const hh = String(now.getHours()).padStart(2, '0');
          const mm = String(now.getMinutes()).padStart(2, '0');
          const ss = String(now.getSeconds()).padStart(2, '0');
          document.getElementById('last-updated-time').textContent = hh + ':' + mm + ':' + ss;
        } catch (err) {
          console.error('Dashboard load error:', err);
          setStatusLive(false);
        }
      }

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
              ? 'range-btn rounded-sm px-gutter-sm py-gutter-xs font-label text-label-md bg-primary text-on-primary transition-colors duration-state-change ease-state-change'
              : 'range-btn rounded-sm px-gutter-sm py-gutter-xs font-label text-label-md text-on-surface-variant transition-colors duration-state-change ease-state-change hover:text-on-surface hover:bg-surface-container';
          });
          loadGrowth().catch(function (err) {
            console.error('Growth load error:', err);
          });
        });
      });

      document.getElementById('refresh-btn').addEventListener('click', function () {
        loadAll();
      });

      loadAll();
      setInterval(loadAll, 60000);
    })();
  </script>
</body></html>`;
}
