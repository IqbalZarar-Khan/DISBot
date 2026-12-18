import * as crypto from 'crypto';
import { getConfig, setConfig } from '../database/db';
import { getRedis, isRedisConnected } from '../database/redis';
import { redactSecrets, sanitizeUrlPath } from '../utils/redact';

export { redactSecrets, sanitizeUrlPath };

export type ApiTokenScope = 'health' | 'metrics';
export type RevokeTokenScope = ApiTokenScope | 'all';

export const API_TOKENS_CONFIG_KEY = 'disbot_api_tokens';
export const API_TOKENS_REDIS_KEY = 'disbot:api_tokens:state';

const TOKEN_PREFIXES: Record<ApiTokenScope, string> = {
    health: 'disbot_ht_',
    metrics: 'disbot_mt_',
};

const VALID_SCOPES: readonly ApiTokenScope[] = ['health', 'metrics'];
const CACHE_TTL_MS = 5_000;

export interface ApiTokenMetadata {
    id: string;
    scope: ApiTokenScope;
    prefix: string;
    createdBy: string;
    createdAt: string;
}

export interface StoredApiTokenRecord extends ApiTokenMetadata {
    hash: string;
}

export type StoredTokenState = Partial<Record<ApiTokenScope, StoredApiTokenRecord>>;

export interface GeneratedApiTokenResult {
    token: string;
    metadata: ApiTokenMetadata;
    replacedPrevious: boolean;
}

export interface RevokeApiTokenResult {
    revokedScopes: ApiTokenScope[];
}

export interface TokenExtractableRequest {
    headers?: Record<string, string | string[] | undefined>;
    query?: unknown;
}

let cachedState: StoredTokenState | null = null;
let cacheLoadedAt = 0;

/**
 * Reset the in-memory token cache (intended for unit tests).
 */
export function resetTokenCacheForTests(): void {
    cachedState = null;
    cacheLoadedAt = 0;
}

/**
 * Compute the SHA-256 hex digest of a raw token.
 */
export function hashToken(raw: string): string {
    return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function isValidStoredRecord(record: unknown, expectedScope: ApiTokenScope): record is StoredApiTokenRecord {
    if (!record || typeof record !== 'object') return false;
    const candidate = record as Record<string, unknown>;
    return (
        typeof candidate.id === 'string' &&
        candidate.scope === expectedScope &&
        typeof candidate.prefix === 'string' &&
        typeof candidate.createdBy === 'string' &&
        typeof candidate.createdAt === 'string' &&
        typeof candidate.hash === 'string' &&
        /^[a-f0-9]{64}$/i.test(candidate.hash)
    );
}

function parseTokenState(rawJson: string | null | undefined): StoredTokenState {
    if (!rawJson) return {};
    try {
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') return {};
        const state: StoredTokenState = {};
        for (const scope of VALID_SCOPES) {
            if (isValidStoredRecord(parsed[scope], scope)) {
                state[scope] = parsed[scope];
            }
        }
        return state;
    } catch {
        return {};
    }
}

function stripHashes(state: StoredTokenState): Partial<Record<ApiTokenScope, ApiTokenMetadata>> {
    const metadata: Partial<Record<ApiTokenScope, ApiTokenMetadata>> = {};
    for (const scope of VALID_SCOPES) {
        const record = state[scope];
        if (record) {
            metadata[scope] = {
                id: record.id,
                scope: record.scope,
                prefix: record.prefix,
                createdBy: record.createdBy,
                createdAt: record.createdAt,
            };
        }
    }
    return metadata;
}

async function mirrorStateToRedis(serialized: string): Promise<void> {
    if (!isRedisConnected()) return;
    try {
        const redis = getRedis();
        if (redis) {
            await redis.set(API_TOKENS_REDIS_KEY, serialized);
        }
    } catch {
        // Redis failure is non-fatal; DB and in-memory cache remain authoritative.
    }
}

async function persistTokenState(state: StoredTokenState): Promise<void> {
    const serialized = JSON.stringify(state);
    await setConfig(API_TOKENS_CONFIG_KEY, serialized);
    await mirrorStateToRedis(serialized);
    cachedState = { ...state };
    cacheLoadedAt = Date.now();
}

async function loadTokenState(forceRefresh: boolean = false): Promise<StoredTokenState> {
    const now = Date.now();
    if (!forceRefresh && cachedState !== null && now - cacheLoadedAt < CACHE_TTL_MS) {
        return cachedState;
    }

    // 1. Try Redis first when connected
    if (isRedisConnected()) {
        try {
            const redis = getRedis();
            if (redis) {
                const rawRedis = await redis.get(API_TOKENS_REDIS_KEY);
                if (rawRedis !== null) {
                    const parsed = parseTokenState(rawRedis);
                    cachedState = parsed;
                    cacheLoadedAt = now;
                    return parsed;
                }
            }
        } catch {
            // Fall through to bot_config / cached fallback
        }
    }

    // 2. Load from bot_config in database
    try {
        const rawConfig = await getConfig(API_TOKENS_CONFIG_KEY);
        const parsed = parseTokenState(rawConfig);
        cachedState = parsed;
        cacheLoadedAt = now;

        // Backfill Redis cache if connected and DB had tokens
        if (rawConfig !== null) {
            await mirrorStateToRedis(JSON.stringify(parsed));
        }

        return parsed;
    } catch {
        // 3. Survive transient DB/Redis outages using existing in-memory cache
        if (cachedState !== null) {
            return cachedState;
        }
        return {};
    }
}

/**
 * Generate a new high-entropy API token for the given scope ('health' | 'metrics').
 * Replaces and immediately invalidates any previous token for that scope.
 * Returns the plaintext token ONCE along with safe non-secret metadata.
 */
export async function generateApiToken(
    scope: ApiTokenScope,
    createdBy: string
): Promise<GeneratedApiTokenResult> {
    const currentState = await loadTokenState(true);
    const replacedPrevious = Boolean(currentState[scope]);

    const randomHex = crypto.randomBytes(32).toString('hex');
    const tokenPrefix = TOKEN_PREFIXES[scope];
    const token = `${tokenPrefix}${randomHex}`;
    const displayPrefix = `${tokenPrefix}${randomHex.slice(0, 6)}...`;

    const metadata: ApiTokenMetadata = {
        id: crypto.randomUUID(),
        scope,
        prefix: displayPrefix,
        createdBy,
        createdAt: new Date().toISOString(),
    };

    const nextState: StoredTokenState = {
        ...currentState,
        [scope]: {
            ...metadata,
            hash: hashToken(token),
        },
    };

    await persistTokenState(nextState);

    return {
        token,
        metadata,
        replacedPrevious,
    };
}

/**
 * Verify a candidate token against the stored SHA-256 hash for `scope` using constant-time comparison.
 * Never compares plaintext tokens or logs token values.
 */
export async function verifyApiToken(
    scope: ApiTokenScope,
    candidateToken: string
): Promise<boolean> {
    if (typeof candidateToken !== 'string' || !candidateToken.trim()) {
        return false;
    }

    let state = await loadTokenState(false);

    // Sync lazily on cache miss for this scope so tokens created by another process apply immediately
    if (!state[scope]) {
        state = await loadTokenState(true);
    }

    const matchesRecord = (record: StoredApiTokenRecord | undefined): boolean => {
        if (!record) return false;
        const candidateDigest = crypto.createHash('sha256').update(candidateToken, 'utf8').digest();
        const storedDigest = Buffer.from(record.hash, 'hex');
        if (candidateDigest.length !== storedDigest.length) {
            return false;
        }
        return crypto.timingSafeEqual(candidateDigest, storedDigest);
    };

    if (matchesRecord(state[scope])) {
        return true;
    }

    // If cache might be stale (>1s old), refresh once in case another process rotated the token
    if (Date.now() - cacheLoadedAt > 1_000) {
        state = await loadTokenState(true);
        return matchesRecord(state[scope]);
    }

    return false;
}

/**
 * Immediately revoke active token(s) for `'health'`, `'metrics'`, or `'all'` across memory, Redis, and bot_config.
 */
export async function revokeApiToken(
    scope: RevokeTokenScope,
    _actorId?: string
): Promise<RevokeApiTokenResult> {
    const currentState = await loadTokenState(true);
    const targets: readonly ApiTokenScope[] = scope === 'all' ? VALID_SCOPES : [scope];
    const nextState: StoredTokenState = { ...currentState };
    const revokedScopes: ApiTokenScope[] = [];

    for (const target of targets) {
        if (nextState[target]) {
            delete nextState[target];
            revokedScopes.push(target);
        }
    }

    await persistTokenState(nextState);

    return { revokedScopes };
}

/**
 * Return non-secret metadata for currently active API tokens (never hashes or plaintext tokens).
 */
export async function getTokenMetadata(): Promise<Partial<Record<ApiTokenScope, ApiTokenMetadata>>> {
    const state = await loadTokenState(false);
    return stripHashes(state);
}

/**
 * Extract an API token from `Authorization: Bearer <token>` or optionally from `?token=<token>`.
 */
export function extractBearerOrQueryToken(
    request: TokenExtractableRequest,
    allowQuery: boolean = true
): string | null {
    const rawAuth = request.headers?.authorization ?? request.headers?.Authorization;
    const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;

    if (typeof authHeader === 'string') {
        const match = authHeader.match(/^Bearer\s+(.+)$/i);
        if (match && match[1]) {
            const trimmed = match[1].trim();
            if (trimmed) return trimmed;
        }
    }

    if (allowQuery && request.query && typeof request.query === 'object') {
        const query = request.query as Record<string, unknown>;
        if (typeof query.token === 'string') {
            const trimmed = query.token.trim();
            if (trimmed) return trimmed;
        }
    }

    return null;
}
