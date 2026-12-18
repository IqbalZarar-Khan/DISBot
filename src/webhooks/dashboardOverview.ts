import * as os from 'os';
import {
    getHealthPayload,
    getHealthTelemetry,
    HealthCheckDependencies,
    HealthPayload,
    HealthTelemetry,
} from './health';
import {
    formatPrometheusMetrics,
    getMetricsSnapshot,
    MetricsDependencies,
    MetricsSnapshot,
    WEBHOOK_DURATION_BUCKETS,
} from './metrics';
import { getDiagnosticCounters } from '../commands/admin/status';
import { isRedisConnected } from '../database/redis';
import { getWebhookQueue } from '../queue/webhookQueue';
import {
    ErrorExplanation,
    getErrorSummary,
    getRecentErrors,
} from '../utils/logger';

export const WEBHOOK_STALE_THRESHOLD_MS = 6 * 60 * 60 * 1000;

export interface DashboardProcessMemory {
    pid: number;
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
    arrayBuffers: number;
}

export interface DashboardSystemInfo {
    platform: string;
    arch: string;
    nodeVersion: string;
    cpuCount: number;
    loadAvg: number[];
    totalMemBytes: number;
    freeMemBytes: number;
    usedMemBytes: number;
}

export interface DashboardRecentError {
    id: number;
    timestamp: string;
    message: string;
    errorMessage: string;
    context?: string;
    severity: ErrorExplanation['severity'];
    cause: string;
    fix: string;
}

export interface DashboardLogsSummary {
    recentErrorCount: number;
    summary: Record<ErrorExplanation['severity'], number>;
    recentErrors: DashboardRecentError[];
}

export interface DashboardWebhookSummary {
    success: number;
    failed: number;
    total: number;
    successRate: number | null;
}

export interface DashboardTierDetectionSummary {
    success: number;
    failed: number;
    total: number;
    fallbackPct: number;
    fallbackAlert: boolean;
}

export interface DashboardLastWebhookInfo {
    timestampMs: number | null;
    timestampSeconds: number;
    iso: string | null;
    humanReadable: string;
    stale: boolean;
    staleReason: string | null;
}

export interface DashboardQueueJobs {
    available: boolean;
    waiting: number | null;
    active: number | null;
    delayed: number | null;
    failed: number | null;
}

export interface DashboardWebhookDurationBucket {
    le: string;
    count: number;
}

export interface DashboardWebhookDuration {
    count: number;
    sumSeconds: number;
    avgSeconds: number;
    buckets: DashboardWebhookDurationBucket[];
}

export interface DashboardDiscordApiMetrics {
    errorsTotal: number;
    rateLimitsTotal: number;
}

export interface DashboardHealthWebhooksSummary extends DashboardWebhookSummary {
    lastWebhookTimestampMs: number | null;
    lastWebhookIso: string | null;
    stale: boolean;
}

export interface DashboardHealthSection {
    status: HealthPayload['status'];
    httpCode: number;
    version: string;
    uptime: number;
    uptimeSeconds: number;
    timestamp: string;
    region: string;
    discord: string;
    db: string;
    memory: HealthPayload['memory'];
    checks: HealthPayload['checks'];
    process: DashboardProcessMemory;
    system: DashboardSystemInfo;
    webhooks: DashboardHealthWebhooksSummary;
    logs: DashboardLogsSummary;
    telemetry: HealthTelemetry;
    payload: HealthPayload;
}

export interface DashboardMetricsMemory {
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
    externalBytes: number;
}

export interface DashboardMetricsSection {
    processStartTimeSeconds: number;
    uptimeSeconds: number;
    memory: DashboardMetricsMemory;
    webhooks: DashboardWebhookSummary;
    tierDetection: DashboardTierDetectionSummary;
    lastWebhook: DashboardLastWebhookInfo;
    redisConnected: boolean;
    queueJobs: DashboardQueueJobs;
    webhookDuration: DashboardWebhookDuration;
    discordApi: DashboardDiscordApiMetrics;
}

export interface DashboardOverviewData {
    generatedAt: string;
    health: DashboardHealthSection;
    metrics: DashboardMetricsSection;
    prometheusText: string;
}

export interface DashboardOverviewDependencies {
    healthDeps?: HealthCheckDependencies;
    recordProbe?: boolean;
    probeEndpoint?: string;
    metricsDeps?: MetricsDependencies;
    getMetricsSnapshot?: () => MetricsSnapshot;
    getRecentErrors?: typeof getRecentErrors;
    getErrorSummary?: typeof getErrorSummary;
    now?: () => number;
}

function formatRelativeAge(ageMs: number): string {
    const totalSeconds = Math.max(0, Math.floor(ageMs / 1000));
    if (totalSeconds < 60) {
        return totalSeconds <= 5 ? 'Just now' : `${totalSeconds}s ago`;
    }
    const totalMinutes = Math.floor(totalSeconds / 60);
    if (totalMinutes < 60) {
        return `${totalMinutes}m ago`;
    }
    const totalHours = Math.floor(totalMinutes / 60);
    const remMinutes = totalMinutes % 60;
    if (totalHours < 24) {
        return remMinutes > 0 ? `${totalHours}h ${remMinutes}m ago` : `${totalHours}h ago`;
    }
    const days = Math.floor(totalHours / 24);
    const remHours = totalHours % 24;
    return remHours > 0 ? `${days}d ${remHours}h ago` : `${days}d ago`;
}

function buildLastWebhookInfo(rawTimestampMs: number | null | undefined, nowMs: number): DashboardLastWebhookInfo {
    const validTimestampMs =
        typeof rawTimestampMs === 'number' && Number.isFinite(rawTimestampMs) && rawTimestampMs > 0
            ? rawTimestampMs
            : null;

    if (validTimestampMs === null) {
        return {
            timestampMs: null,
            timestampSeconds: 0,
            iso: null,
            humanReadable: 'Never received',
            stale: true,
            staleReason: 'No webhooks received yet',
        };
    }

    const ageMs = Math.max(0, nowMs - validTimestampMs);
    const stale = ageMs > WEBHOOK_STALE_THRESHOLD_MS;

    return {
        timestampMs: validTimestampMs,
        timestampSeconds: Math.floor(validTimestampMs / 1000),
        iso: new Date(validTimestampMs).toISOString(),
        humanReadable: formatRelativeAge(ageMs),
        stale,
        staleReason: stale ? 'Last webhook was more than 6 hours ago' : null,
    };
}

function buildSystemInfo(): DashboardSystemInfo {
    const totalMemBytes = os.totalmem();
    const freeMemBytes = os.freemem();
    return {
        platform: os.platform(),
        arch: os.arch(),
        nodeVersion: process.version,
        cpuCount: os.cpus().length,
        loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
        totalMemBytes,
        freeMemBytes,
        usedMemBytes: Math.max(0, totalMemBytes - freeMemBytes),
    };
}

/**
 * Aggregate all /health and /metrics telemetry in-process with zero HTTP self-calls.
 */
export async function getDashboardOverviewData(
    deps: DashboardOverviewDependencies = {}
): Promise<DashboardOverviewData> {
    const nowFn = deps.now || Date.now;
    const nowMs = nowFn();

    const readCounters = deps.metricsDeps?.getDiagnosticCounters || getDiagnosticCounters;
    const checkRedis = deps.metricsDeps?.isRedisConnected || isRedisConnected;
    const readQueue = deps.metricsDeps?.getWebhookQueue || getWebhookQueue;
    const readSnapshot = deps.getMetricsSnapshot || getMetricsSnapshot;
    const readRecentErrors = deps.getRecentErrors || getRecentErrors;
    const readErrorSummary = deps.getErrorSummary || getErrorSummary;

    const healthPayload = await getHealthPayload(deps.healthDeps, {
        recordProbe: deps.recordProbe ?? true,
        endpoint: deps.probeEndpoint || 'GET /dashboard/overview',
    });
    const healthTelemetry = getHealthTelemetry(healthPayload);

    const counters = readCounters();
    const redisConnected = Boolean(checkRedis());
    const queue = readQueue();
    const snapshot = readSnapshot();

    let queueJobs: DashboardQueueJobs = {
        available: false,
        waiting: null,
        active: null,
        delayed: null,
        failed: null,
    };

    if (queue && redisConnected) {
        try {
            const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
            queueJobs = {
                available: true,
                waiting: counts.waiting ?? 0,
                active: counts.active ?? 0,
                delayed: counts.delayed ?? 0,
                failed: counts.failed ?? 0,
            };
        } catch {
            queueJobs = {
                available: false,
                waiting: null,
                active: null,
                delayed: null,
                failed: null,
            };
        }
    }

    // Reuse the exact counters, redis status, and queue counts when rendering Prometheus text
    // so the structured JSON fields and raw Prometheus text match 1:1.
    const queueForProm = queueJobs.available
        ? ({
              getJobCounts: async () => ({
                  waiting: queueJobs.waiting ?? 0,
                  active: queueJobs.active ?? 0,
                  delayed: queueJobs.delayed ?? 0,
                  failed: queueJobs.failed ?? 0,
              }),
          } as unknown as ReturnType<typeof getWebhookQueue>)
        : null;

    const prometheusText = await formatPrometheusMetrics({
        getDiagnosticCounters: () => counters,
        isRedisConnected: () => redisConnected,
        getWebhookQueue: () => queueForProm,
    });

    const mem = process.memoryUsage();
    const uptimeSeconds = Number(process.uptime().toFixed(2));

    const webhookSuccess = counters.webhookSuccessCount;
    const webhookFailed = counters.webhookFailCount;
    const webhookTotal = webhookSuccess + webhookFailed;
    const webhookSuccessRate =
        webhookTotal > 0 ? Number(((webhookSuccess / webhookTotal) * 100).toFixed(2)) : null;

    const tierSuccess = counters.tierDetectionSuccess;
    const tierFailed = counters.tierDetectionFail;
    const tierTotal = tierSuccess + tierFailed;
    const fallbackPct = tierTotal > 0 ? Number(((tierFailed / tierTotal) * 100).toFixed(2)) : 0;
    const fallbackAlert = fallbackPct > 5;

    const lastWebhook = buildLastWebhookInfo(counters.lastWebhookTimestamp, nowMs);

    const durationCount = snapshot.webhookDurationCount;
    const durationSumSeconds = Number(snapshot.webhookDurationSum.toFixed(6));
    const durationAvgSeconds =
        durationCount > 0 ? Number((snapshot.webhookDurationSum / durationCount).toFixed(6)) : 0;

    const buckets: DashboardWebhookDurationBucket[] = [
        ...WEBHOOK_DURATION_BUCKETS.map((le, idx) => ({
            le: String(le),
            count: snapshot.webhookDurationBuckets[idx] ?? 0,
        })),
        {
            le: '+Inf',
            count: durationCount,
        },
    ];

    const errorSummary = readErrorSummary();
    const recentErrorCount =
        errorSummary.low + errorSummary.medium + errorSummary.high + errorSummary.critical;
    const recentErrors: DashboardRecentError[] = readRecentErrors(10).map((entry) => ({
        id: entry.id,
        timestamp: entry.timestamp,
        message: entry.message,
        errorMessage: entry.errorMessage,
        context: entry.context,
        severity: entry.explanation.severity,
        cause: entry.explanation.cause,
        fix: entry.explanation.fix,
    }));

    return {
        generatedAt: new Date(nowMs).toISOString(),
        health: {
            status: healthPayload.status,
            httpCode: healthPayload.http_code,
            version: healthPayload.version,
            uptime: healthPayload.uptime,
            uptimeSeconds: healthPayload.uptime_seconds,
            timestamp: healthPayload.timestamp,
            region: healthPayload.region,
            discord: healthPayload.discord,
            db: healthPayload.db,
            memory: healthPayload.memory,
            checks: healthPayload.checks,
            process: {
                pid: process.pid,
                rss: mem.rss,
                heapTotal: mem.heapTotal,
                heapUsed: mem.heapUsed,
                external: mem.external,
                arrayBuffers: mem.arrayBuffers ?? 0,
            },
            system: buildSystemInfo(),
            webhooks: {
                success: webhookSuccess,
                failed: webhookFailed,
                total: webhookTotal,
                successRate: webhookSuccessRate,
                lastWebhookTimestampMs: lastWebhook.timestampMs,
                lastWebhookIso: lastWebhook.iso,
                stale: lastWebhook.stale,
            },
            logs: {
                recentErrorCount,
                summary: errorSummary,
                recentErrors,
            },
            telemetry: healthTelemetry,
            payload: healthPayload,
        },
        metrics: {
            processStartTimeSeconds: snapshot.processStartTimeSeconds,
            uptimeSeconds,
            memory: {
                rssBytes: mem.rss,
                heapUsedBytes: mem.heapUsed,
                heapTotalBytes: mem.heapTotal,
                externalBytes: mem.external,
            },
            webhooks: {
                success: webhookSuccess,
                failed: webhookFailed,
                total: webhookTotal,
                successRate: webhookSuccessRate,
            },
            tierDetection: {
                success: tierSuccess,
                failed: tierFailed,
                total: tierTotal,
                fallbackPct,
                fallbackAlert,
            },
            lastWebhook,
            redisConnected,
            queueJobs,
            webhookDuration: {
                count: durationCount,
                sumSeconds: durationSumSeconds,
                avgSeconds: durationAvgSeconds,
                buckets,
            },
            discordApi: {
                errorsTotal: snapshot.discordApiErrorsTotal,
                rateLimitsTotal: snapshot.discordRateLimitsTotal,
            },
        },
        prometheusText,
    };
}
