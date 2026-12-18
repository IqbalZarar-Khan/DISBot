import { getRedis, isRedisConnected } from '../database/redis';
import { logger } from '../utils/logger';
import { validateAndNormalizeIpEntry } from './trustedIps';

export const AUTH_RATE_LIMIT_FAIL_PREFIX = 'disbot:auth_rl:fail:';
export const AUTH_RATE_LIMIT_LOCK_PREFIX = 'disbot:auth_rl:lock:';
export const MAX_IN_MEMORY_RATE_LIMIT_ENTRIES = 10_000;

export const DEFAULT_AUTH_RATE_LIMIT_MAX = 10;
export const DEFAULT_AUTH_RATE_LIMIT_WINDOW_SEC = 300;
export const DEFAULT_AUTH_LOCKOUT_SEC = 900;

export interface AuthRateLimitConfig {
    maxFailures: number;
    windowSec: number;
    lockoutSec: number;
}

export interface AuthRateLimitStatus {
    allowed: boolean;
    lockedOut: boolean;
    retryAfterSec: number;
    remainingAttempts: number;
}

export interface AuthFailureRecordResult {
    count: number;
    lockedOut: boolean;
    retryAfterSec: number;
}

interface InMemoryRateLimitEntry {
    failures: number;
    windowExpiresAt: number;
    lockedUntil: number;
}

const inMemoryStore = new Map<string, InMemoryRateLimitEntry>();

function parsePositiveIntEnv(rawValue: string | undefined, fallback: number): number {
    if (!rawValue) return fallback;
    const trimmed = rawValue.trim();
    if (!/^\d+$/.test(trimmed)) return fallback;
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
    return parsed;
}

/**
 * Read auth rate-limiter thresholds dynamically from environment variables.
 */
export function getAuthRateLimitConfig(): AuthRateLimitConfig {
    return {
        maxFailures: parsePositiveIntEnv(process.env.AUTH_RATE_LIMIT_MAX, DEFAULT_AUTH_RATE_LIMIT_MAX),
        windowSec: parsePositiveIntEnv(process.env.AUTH_RATE_LIMIT_WINDOW_SEC, DEFAULT_AUTH_RATE_LIMIT_WINDOW_SEC),
        lockoutSec: parsePositiveIntEnv(process.env.AUTH_LOCKOUT_SEC, DEFAULT_AUTH_LOCKOUT_SEC),
    };
}

/**
 * Normalize a client IP for consistent per-IP rate limiting (e.g. strips `::ffff:` prefix).
 */
export function normalizeRateLimitIp(rawIp: string): string {
    const trimmed = typeof rawIp === 'string' ? rawIp.trim() : '';
    if (!trimmed) return 'unknown';

    if (!trimmed.includes('/')) {
        const validated = validateAndNormalizeIpEntry(trimmed);
        if (validated.valid && validated.normalized) {
            return validated.normalized;
        }
    }

    const lower = trimmed.toLowerCase();
    return lower.startsWith('::ffff:') ? lower.slice('::ffff:'.length) : lower;
}

function getRedisKeys(normalizedIp: string): { failKey: string; lockKey: string } {
    return {
        failKey: `${AUTH_RATE_LIMIT_FAIL_PREFIX}${normalizedIp}`,
        lockKey: `${AUTH_RATE_LIMIT_LOCK_PREFIX}${normalizedIp}`,
    };
}

function pruneAndBoundInMemoryStore(now: number): void {
    if (inMemoryStore.size < MAX_IN_MEMORY_RATE_LIMIT_ENTRIES) {
        return;
    }

    for (const [key, entry] of inMemoryStore) {
        if (now >= entry.windowExpiresAt && now >= entry.lockedUntil) {
            inMemoryStore.delete(key);
        }
    }

    while (inMemoryStore.size >= MAX_IN_MEMORY_RATE_LIMIT_ENTRIES) {
        const oldestKey = inMemoryStore.keys().next().value;
        if (oldestKey === undefined) break;
        inMemoryStore.delete(oldestKey);
    }
}

function checkInMemoryRateLimit(normalizedIp: string, cfg: AuthRateLimitConfig, now: number): AuthRateLimitStatus {
    const entry = inMemoryStore.get(normalizedIp);
    if (!entry) {
        return {
            allowed: true,
            lockedOut: false,
            retryAfterSec: 0,
            remainingAttempts: cfg.maxFailures,
        };
    }

    if (entry.lockedUntil > now) {
        const retryAfterSec = Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000));
        return {
            allowed: false,
            lockedOut: true,
            retryAfterSec,
            remainingAttempts: 0,
        };
    }

    if (entry.windowExpiresAt <= now) {
        inMemoryStore.delete(normalizedIp);
        return {
            allowed: true,
            lockedOut: false,
            retryAfterSec: 0,
            remainingAttempts: cfg.maxFailures,
        };
    }

    return {
        allowed: true,
        lockedOut: false,
        retryAfterSec: 0,
        remainingAttempts: Math.max(0, cfg.maxFailures - entry.failures),
    };
}

function recordInMemoryFailure(normalizedIp: string, cfg: AuthRateLimitConfig, now: number): AuthFailureRecordResult {
    let entry = inMemoryStore.get(normalizedIp);

    if (entry && entry.lockedUntil > now) {
        const retryAfterSec = Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000));
        return {
            count: cfg.maxFailures,
            lockedOut: true,
            retryAfterSec,
        };
    }

    if (!entry || entry.windowExpiresAt <= now) {
        if (!entry) {
            pruneAndBoundInMemoryStore(now);
        } else {
            // Refresh insertion order for LRU eviction when recycling an expired key.
            inMemoryStore.delete(normalizedIp);
        }
        entry = {
            failures: 0,
            windowExpiresAt: now + cfg.windowSec * 1000,
            lockedUntil: 0,
        };
    } else {
        // Touch insertion order for LRU eviction.
        inMemoryStore.delete(normalizedIp);
    }

    entry.failures += 1;

    if (entry.failures >= cfg.maxFailures) {
        entry.failures = 0;
        entry.windowExpiresAt = 0;
        entry.lockedUntil = now + cfg.lockoutSec * 1000;
        inMemoryStore.set(normalizedIp, entry);
        logger.warn(
            `🔒 [AUTH_RATE_LIMIT] Locked out IP ${normalizedIp} for ${cfg.lockoutSec}s after ${cfg.maxFailures} failed auth attempts`
        );
        return {
            count: cfg.maxFailures,
            lockedOut: true,
            retryAfterSec: cfg.lockoutSec,
        };
    }

    inMemoryStore.set(normalizedIp, entry);
    return {
        count: entry.failures,
        lockedOut: false,
        retryAfterSec: 0,
    };
}

/**
 * Check whether `clientIp` is currently locked out due to repeated auth failures.
 * Uses Redis when connected and automatically falls back to a bounded in-memory Map.
 */
export async function checkAuthRateLimit(clientIp: string): Promise<AuthRateLimitStatus> {
    const normalizedIp = normalizeRateLimitIp(clientIp);
    const cfg = getAuthRateLimitConfig();
    const now = Date.now();

    if (isRedisConnected()) {
        const redis = getRedis();
        if (redis) {
            try {
                const { failKey, lockKey } = getRedisKeys(normalizedIp);
                const [lockTtl, failRaw] = await Promise.all([
                    redis.ttl(lockKey),
                    redis.get(failKey),
                ]);

                if (lockTtl > 0) {
                    return {
                        allowed: false,
                        lockedOut: true,
                        retryAfterSec: lockTtl,
                        remainingAttempts: 0,
                    };
                }

                if (lockTtl === -1) {
                    await redis.expire(lockKey, cfg.lockoutSec);
                    return {
                        allowed: false,
                        lockedOut: true,
                        retryAfterSec: cfg.lockoutSec,
                        remainingAttempts: 0,
                    };
                }

                const parsedFailures = failRaw ? Number(failRaw) : 0;
                const failures = Number.isFinite(parsedFailures) && parsedFailures > 0 ? parsedFailures : 0;
                return {
                    allowed: true,
                    lockedOut: false,
                    retryAfterSec: 0,
                    remainingAttempts: Math.max(0, cfg.maxFailures - failures),
                };
            } catch {
                // Fall back to in-memory store if Redis fails mid-operation.
            }
        }
    }

    return checkInMemoryRateLimit(normalizedIp, cfg, now);
}

/**
 * Record a failed authentication attempt for `clientIp` and activate lockout once
 * `AUTH_RATE_LIMIT_MAX` failures are reached within `AUTH_RATE_LIMIT_WINDOW_SEC`.
 */
export async function recordAuthFailure(clientIp: string): Promise<AuthFailureRecordResult> {
    const normalizedIp = normalizeRateLimitIp(clientIp);
    const cfg = getAuthRateLimitConfig();
    const now = Date.now();

    if (isRedisConnected()) {
        const redis = getRedis();
        if (redis) {
            try {
                const { failKey, lockKey } = getRedisKeys(normalizedIp);
                const lockTtl = await redis.ttl(lockKey);
                if (lockTtl > 0) {
                    return {
                        count: cfg.maxFailures,
                        lockedOut: true,
                        retryAfterSec: lockTtl,
                    };
                }

                const count = await redis.incr(failKey);
                if (count === 1) {
                    await redis.expire(failKey, cfg.windowSec);
                }

                if (count >= cfg.maxFailures) {
                    await redis.set(lockKey, '1', 'EX', cfg.lockoutSec);
                    await redis.del(failKey);
                    logger.warn(
                        `🔒 [AUTH_RATE_LIMIT] Locked out IP ${normalizedIp} for ${cfg.lockoutSec}s after ${cfg.maxFailures} failed auth attempts`
                    );
                    return {
                        count,
                        lockedOut: true,
                        retryAfterSec: cfg.lockoutSec,
                    };
                }

                return {
                    count,
                    lockedOut: false,
                    retryAfterSec: 0,
                };
            } catch {
                // Fall back to in-memory store if Redis fails mid-operation.
            }
        }
    }

    return recordInMemoryFailure(normalizedIp, cfg, now);
}

/**
 * Clear stored auth failure counters (and any stale lockout) for `clientIp` on successful auth.
 */
export async function clearAuthFailures(clientIp: string): Promise<void> {
    const normalizedIp = normalizeRateLimitIp(clientIp);
    inMemoryStore.delete(normalizedIp);

    if (isRedisConnected()) {
        const redis = getRedis();
        if (redis) {
            try {
                const { failKey, lockKey } = getRedisKeys(normalizedIp);
                await redis.del(failKey, lockKey);
            } catch {
                // Non-fatal; Redis key will expire via TTL.
            }
        }
    }
}

/**
 * Reset in-memory rate-limiter state (intended for unit tests).
 */
export function resetAuthRateLimiterForTests(): void {
    inMemoryStore.clear();
}
