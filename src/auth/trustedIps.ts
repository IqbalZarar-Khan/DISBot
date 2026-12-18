import * as net from 'net';
import { getConfig, setConfig } from '../database/db';
import { getRedis, isRedisConnected } from '../database/redis';
import { logger } from '../utils/logger';

export type IpEntryType = 'ipv4' | 'ipv6' | 'cidr4' | 'cidr6';

export interface IpValidationResult {
    valid: boolean;
    normalized?: string;
    type?: IpEntryType;
    error?: string;
}

export interface TrustedIpActor {
    actorId: string;
    actorTag: string;
}

export interface TrustedIpRecord {
    entry: string;
    type: IpEntryType;
    addedById: string;
    addedByTag: string;
    addedAt: string;
}

export interface TrustedIpAuditEntry {
    actorId: string;
    actorTag: string;
    action: 'add' | 'remove';
    entry: string;
    timestamp: string;
}

export interface TrustedIpListResult {
    dynamic: TrustedIpRecord[];
    env: string[];
    effective: string[];
}

export interface TrustedIpMutationResult {
    success: boolean;
    entry?: string;
    type?: IpEntryType;
    alreadyExists?: boolean;
    stillAllowedViaEnv?: boolean;
    error?: string;
    message: string;
}

export type FastifyTrustProxyValue = boolean | string | string[] | number;

export const TRUSTED_IPS_CONFIG_KEY = 'disbot_trusted_ips';
export const TRUSTED_IPS_AUDIT_CONFIG_KEY = 'disbot_trusted_ips_audit';
export const TRUSTED_IPS_REDIS_KEY = 'disbot:trusted_ips:list';

const MAX_AUDIT_ENTRIES = 50;
const CACHE_TTL_MS = 10_000;
const IPV4_MASK_ALL = 0xffffffffn;
const IPV6_MASK_ALL = (1n << 128n) - 1n;
const TRUST_PROXY_KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal']);

interface ParsedStandaloneIp {
    version: 4 | 6;
    value: bigint;
    normalized: string;
}

interface ParsedEntry {
    type: IpEntryType;
    normalized: string;
    version: 4 | 6;
    network: bigint;
    mask: bigint;
}

let cachedDynamicRecords: TrustedIpRecord[] | null = null;
let cacheLoadedAtMs = 0;

function mask4(prefix: number): bigint {
    return (IPV4_MASK_ALL << BigInt(32 - prefix)) & IPV4_MASK_ALL;
}

function mask6(prefix: number): bigint {
    return (IPV6_MASK_ALL << BigInt(128 - prefix)) & IPV6_MASK_ALL;
}

function parseIpv4ToBigInt(ip: string): bigint | null {
    if (net.isIP(ip) !== 4) return null;
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    return (
        (BigInt(Number(parts[0])) << 24n) |
        (BigInt(Number(parts[1])) << 16n) |
        (BigInt(Number(parts[2])) << 8n) |
        BigInt(Number(parts[3]))
    );
}

function formatIpv4(val: bigint): string {
    return [
        Number((val >> 24n) & 0xffn),
        Number((val >> 16n) & 0xffn),
        Number((val >> 8n) & 0xffn),
        Number(val & 0xffn),
    ].join('.');
}

function parseIpv6ToBigInt(ip: string): bigint | null {
    if (net.isIP(ip) !== 6) return null;

    let normalizedInput = ip;
    if (normalizedInput.includes('.')) {
        const lastColon = normalizedInput.lastIndexOf(':');
        if (lastColon === -1) return null;
        const v4Part = normalizedInput.slice(lastColon + 1);
        const v4Val = parseIpv4ToBigInt(v4Part);
        if (v4Val === null) return null;
        const high = ((v4Val >> 16n) & 0xffffn).toString(16);
        const low = (v4Val & 0xffffn).toString(16);
        normalizedInput = `${normalizedInput.slice(0, lastColon + 1)}${high}:${low}`;
    }

    const halves = normalizedInput.split('::');
    if (halves.length > 2) return null;

    let groups: string[];
    if (halves.length === 1) {
        groups = halves[0].split(':');
    } else {
        const left = halves[0] ? halves[0].split(':') : [];
        const right = halves[1] ? halves[1].split(':') : [];
        const missing = 8 - left.length - right.length;
        if (missing < 1) return null;
        groups = [...left, ...Array<string>(missing).fill('0'), ...right];
    }

    if (groups.length !== 8) return null;

    let result = 0n;
    for (const group of groups) {
        if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
        result = (result << 16n) | BigInt(parseInt(group, 16));
    }
    return result;
}

function isIpv4MappedIpv6(val: bigint): boolean {
    return (val >> 32n) === 0xffffn;
}

function formatIpv6Canonical(val: bigint): string {
    const groups: number[] = [];
    for (let i = 0; i < 8; i++) {
        groups.push(Number((val >> BigInt((7 - i) * 16)) & 0xffffn));
    }

    let bestStart = -1;
    let bestLen = 0;
    let curStart = -1;
    let curLen = 0;

    for (let i = 0; i < 8; i++) {
        if (groups[i] === 0) {
            if (curStart === -1) {
                curStart = i;
                curLen = 1;
            } else {
                curLen++;
            }
            if (curLen >= 2 && curLen > bestLen) {
                bestStart = curStart;
                bestLen = curLen;
            }
        } else {
            curStart = -1;
            curLen = 0;
        }
    }

    if (bestStart === -1) {
        return groups.map((g) => g.toString(16)).join(':');
    }

    const left = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':');
    const right = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(':');
    return `${left}::${right}`;
}

function parseStandaloneIp(raw: string): ParsedStandaloneIp | null {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || trimmed.includes('/')) return null;

    const ipVersion = net.isIP(trimmed);
    if (ipVersion === 4) {
        const value = parseIpv4ToBigInt(trimmed);
        if (value === null) return null;
        return { version: 4, value, normalized: formatIpv4(value) };
    }
    if (ipVersion === 6) {
        const value = parseIpv6ToBigInt(trimmed);
        if (value === null) return null;
        if (isIpv4MappedIpv6(value)) {
            const v4 = value & IPV4_MASK_ALL;
            return { version: 4, value: v4, normalized: formatIpv4(v4) };
        }
        return { version: 6, value, normalized: formatIpv6Canonical(value) };
    }
    return null;
}

function parseEntryInternal(raw: string): { parsed?: ParsedEntry; error?: string } {
    if (typeof raw !== 'string') {
        return { error: 'IP or CIDR entry must be a string.' };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
        return { error: 'IP or CIDR entry cannot be empty.' };
    }

    if (!trimmed.includes('/')) {
        const standalone = parseStandaloneIp(trimmed);
        if (!standalone) {
            return { error: `Invalid IP address: "${trimmed}".` };
        }
        if (standalone.version === 4) {
            return {
                parsed: {
                    type: 'ipv4',
                    normalized: standalone.normalized,
                    version: 4,
                    network: standalone.value,
                    mask: IPV4_MASK_ALL,
                },
            };
        }
        return {
            parsed: {
                type: 'ipv6',
                normalized: standalone.normalized,
                version: 6,
                network: standalone.value,
                mask: IPV6_MASK_ALL,
            },
        };
    }

    const slashParts = trimmed.split('/');
    if (slashParts.length !== 2) {
        return { error: `Invalid CIDR syntax: "${trimmed}".` };
    }

    const [ipPart, prefixPart] = slashParts;
    if (!ipPart || !prefixPart || !/^\d+$/.test(prefixPart)) {
        return { error: `Invalid CIDR prefix in "${trimmed}".` };
    }

    const prefix = Number(prefixPart);
    if (!Number.isSafeInteger(prefix)) {
        return { error: `Invalid CIDR prefix in "${trimmed}".` };
    }

    const ipVersion = net.isIP(ipPart);
    if (ipVersion === 4) {
        if (prefix === 0) {
            return { error: 'Wildcard IPv4 CIDR (0.0.0.0/0 or /0) is rejected for security.' };
        }
        if (prefix < 1 || prefix > 32) {
            return { error: `IPv4 CIDR prefix must be between 1 and 32 (got /${prefix}).` };
        }
        const value = parseIpv4ToBigInt(ipPart);
        if (value === null) {
            return { error: `Invalid IPv4 address in CIDR: "${trimmed}".` };
        }
        const m = mask4(prefix);
        const network = value & m;
        return {
            parsed: {
                type: 'cidr4',
                normalized: `${formatIpv4(network)}/${prefix}`,
                version: 4,
                network,
                mask: m,
            },
        };
    }

    if (ipVersion === 6) {
        if (prefix === 0) {
            return { error: 'Wildcard IPv6 CIDR (::/0 or /0) is rejected for security.' };
        }
        if (prefix < 1 || prefix > 128) {
            return { error: `IPv6 CIDR prefix must be between 1 and 128 (got /${prefix}).` };
        }
        const value = parseIpv6ToBigInt(ipPart);
        if (value === null) {
            return { error: `Invalid IPv6 address in CIDR: "${trimmed}".` };
        }

        // Convert IPv4-mapped IPv6 CIDR (::ffff:a.b.c.d/96..128) to IPv4 CIDR so ::ffff:0.0.0.0/96 cannot bypass /0 check,
        // and reject IPv4-mapped IPv6 CIDRs with prefix < 96 which would otherwise collapse to ::/<prefix>.
        if (isIpv4MappedIpv6(value)) {
            if (prefix < 96) {
                return { error: `IPv4-mapped IPv6 CIDR prefix must be between 97 and 128 (got /${prefix}).` };
            }
            const v4Prefix = prefix - 96;
            if (v4Prefix === 0) {
                return { error: 'Wildcard IPv4-mapped CIDR (::ffff:0.0.0.0/96) is rejected for security.' };
            }
            const v4Val = value & IPV4_MASK_ALL;
            const m = mask4(v4Prefix);
            const network = v4Val & m;
            return {
                parsed: {
                    type: 'cidr4',
                    normalized: `${formatIpv4(network)}/${v4Prefix}`,
                    version: 4,
                    network,
                    mask: m,
                },
            };
        }

        const m = mask6(prefix);
        const network = value & m;
        return {
            parsed: {
                type: 'cidr6',
                normalized: `${formatIpv6Canonical(network)}/${prefix}`,
                version: 6,
                network,
                mask: m,
            },
        };
    }

    return { error: `Invalid IP address in CIDR: "${trimmed}".` };
}

/**
 * Validate and normalize an IPv4, IPv6, IPv4 CIDR, or IPv6 CIDR entry.
 * Rejects wildcard `0.0.0.0/0`, `::/0`, and invalid syntax.
 * Normalizes IPv4-mapped IPv6 (`::ffff:a.b.c.d` -> `a.b.c.d`) and canonicalizes IPv6.
 */
export function validateAndNormalizeIpEntry(raw: string): IpValidationResult {
    const { parsed, error } = parseEntryInternal(raw);
    if (!parsed) {
        return { valid: false, error: error || 'Invalid IP or CIDR entry.' };
    }
    return {
        valid: true,
        normalized: parsed.normalized,
        type: parsed.type,
    };
}

/**
 * Return true if `clientIp` matches the given IP or CIDR entry.
 */
export function ipMatchesEntry(clientIp: string, entry: string): boolean {
    const client = parseStandaloneIp(clientIp);
    if (!client) return false;

    const { parsed } = parseEntryInternal(entry);
    if (!parsed) return false;

    if (client.version !== parsed.version) return false;
    return (client.value & parsed.mask) === parsed.network;
}

/**
 * Return true if `clientIp` matches any entry in `entries`.
 */
export function isIpTrusted(clientIp: string, entries: readonly string[]): boolean {
    const client = parseStandaloneIp(clientIp);
    if (!client) return false;

    for (const entry of entries) {
        const { parsed } = parseEntryInternal(entry);
        if (!parsed) continue;
        if (client.version === parsed.version && (client.value & parsed.mask) === parsed.network) {
            return true;
        }
    }
    return false;
}

/**
 * Parse and validate `METRICS_ALLOWED_IPS` entries from the environment.
 */
export function getEnvTrustedIps(): string[] {
    const raw = (process.env.METRICS_ALLOWED_IPS || '').trim();
    if (!raw) return [];

    const seen = new Set<string>();
    const result: string[] = [];

    for (const part of raw.split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const validation = validateAndNormalizeIpEntry(trimmed);
        if (!validation.valid || !validation.normalized) {
            logger.warn(`⚠️ [TRUSTED_IPS] Ignoring invalid METRICS_ALLOWED_IPS entry "${trimmed}": ${validation.error}`);
            continue;
        }
        if (!seen.has(validation.normalized)) {
            seen.add(validation.normalized);
            result.push(validation.normalized);
        }
    }

    return result;
}

function parseStoredRecords(raw: string | null): TrustedIpRecord[] {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];

        const seen = new Set<string>();
        const records: TrustedIpRecord[] = [];
        for (const item of parsed) {
            const rawEntry = typeof item === 'string' ? item : item?.entry;
            if (typeof rawEntry !== 'string') continue;

            const validation = validateAndNormalizeIpEntry(rawEntry);
            if (!validation.valid || !validation.normalized || !validation.type) continue;
            if (seen.has(validation.normalized)) continue;
            seen.add(validation.normalized);

            records.push({
                entry: validation.normalized,
                type: validation.type,
                addedById: typeof item?.addedById === 'string' ? item.addedById : 'unknown',
                addedByTag: typeof item?.addedByTag === 'string' ? item.addedByTag : 'unknown',
                addedAt: typeof item?.addedAt === 'string' ? item.addedAt : new Date(0).toISOString(),
            });
        }
        return records;
    } catch {
        return [];
    }
}

async function mirrorDynamicListToRedis(records: TrustedIpRecord[]): Promise<void> {
    if (!isRedisConnected()) return;
    const redis = getRedis();
    if (!redis) return;
    try {
        await redis.set(TRUSTED_IPS_REDIS_KEY, JSON.stringify(records));
    } catch (err) {
        logger.warn(`⚠️ [TRUSTED_IPS] Failed to mirror trusted IPs to Redis: ${(err as Error).message}`);
    }
}

async function loadDynamicTrustedIpsFromStore(): Promise<TrustedIpRecord[]> {
    try {
        const raw = await getConfig(TRUSTED_IPS_CONFIG_KEY);
        const records = parseStoredRecords(raw);
        cachedDynamicRecords = records;
        cacheLoadedAtMs = Date.now();
        return records;
    } catch (dbErr) {
        if (isRedisConnected()) {
            const redis = getRedis();
            if (redis) {
                try {
                    const redisRaw = await redis.get(TRUSTED_IPS_REDIS_KEY);
                    if (redisRaw !== null) {
                        const records = parseStoredRecords(redisRaw);
                        cachedDynamicRecords = records;
                        cacheLoadedAtMs = Date.now();
                        return records;
                    }
                } catch {
                    // Fall through to cached/empty fallback
                }
            }
        }
        logger.warn(`⚠️ [TRUSTED_IPS] Failed to read trusted IPs from DB: ${(dbErr as Error).message}`);
        return cachedDynamicRecords ? [...cachedDynamicRecords] : [];
    }
}

async function getDynamicTrustedIps(forceRefresh: boolean = false): Promise<TrustedIpRecord[]> {
    const now = Date.now();
    if (!forceRefresh && cachedDynamicRecords !== null && (now - cacheLoadedAtMs) < CACHE_TTL_MS) {
        return [...cachedDynamicRecords];
    }
    return loadDynamicTrustedIpsFromStore();
}

/**
 * Invalidate the in-memory trusted IP cache so the next check reloads from storage.
 */
export function invalidateTrustedIpCache(): void {
    cachedDynamicRecords = null;
    cacheLoadedAtMs = 0;
}

/**
 * List dynamic trusted IPs, `METRICS_ALLOWED_IPS` env entries, and deduplicated effective entries.
 */
export async function listTrustedIps(): Promise<TrustedIpListResult> {
    const dynamic = await getDynamicTrustedIps();
    const env = getEnvTrustedIps();

    const effectiveSet = new Set<string>();
    for (const record of dynamic) {
        effectiveSet.add(record.entry);
    }
    for (const envEntry of env) {
        effectiveSet.add(envEntry);
    }

    return {
        dynamic,
        env,
        effective: Array.from(effectiveSet),
    };
}

/**
 * Retrieve persisted trusted IP audit log entries (capped at 50).
 */
export async function getTrustedIpAuditLog(): Promise<TrustedIpAuditEntry[]> {
    try {
        const raw = await getConfig(TRUSTED_IPS_AUDIT_CONFIG_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(
            (item): item is TrustedIpAuditEntry =>
                Boolean(item) &&
                typeof item.actorId === 'string' &&
                typeof item.actorTag === 'string' &&
                (item.action === 'add' || item.action === 'remove') &&
                typeof item.entry === 'string' &&
                typeof item.timestamp === 'string'
        );
    } catch {
        return [];
    }
}

async function recordAuditEntry(entry: TrustedIpAuditEntry): Promise<void> {
    const existing = await getTrustedIpAuditLog();
    const updated = [...existing, entry].slice(-MAX_AUDIT_ENTRIES);
    await setConfig(TRUSTED_IPS_AUDIT_CONFIG_KEY, JSON.stringify(updated));
    logger.info(
        `🛡️ [TRUSTED_IPS] ${entry.action.toUpperCase()} ${entry.entry} by ${entry.actorTag} (${entry.actorId}) at ${entry.timestamp}`
    );
}

/**
 * Validate, persist, cache, mirror to Redis, and audit-log adding a trusted IP or CIDR entry.
 */
export async function addTrustedIp(
    rawEntry: string,
    actor: TrustedIpActor
): Promise<TrustedIpMutationResult> {
    const validation = validateAndNormalizeIpEntry(rawEntry);
    if (!validation.valid || !validation.normalized || !validation.type) {
        const errorMsg = validation.error || 'Invalid IP or CIDR entry.';
        return {
            success: false,
            error: errorMsg,
            message: errorMsg,
        };
    }

    const normalized = validation.normalized;
    const current = await getDynamicTrustedIps(true);
    const envEntries = getEnvTrustedIps();
    const inEnv = envEntries.includes(normalized);

    if (current.some((record) => record.entry === normalized)) {
        return {
            success: false,
            entry: normalized,
            type: validation.type,
            alreadyExists: true,
            stillAllowedViaEnv: inEnv,
            error: `Entry ${normalized} is already in the dynamic trusted IP list.`,
            message: `Entry ${normalized} is already in the dynamic trusted IP list.`,
        };
    }

    const timestamp = new Date().toISOString();
    const newRecord: TrustedIpRecord = {
        entry: normalized,
        type: validation.type,
        addedById: actor.actorId,
        addedByTag: actor.actorTag,
        addedAt: timestamp,
    };

    const updated = [...current, newRecord];
    await setConfig(TRUSTED_IPS_CONFIG_KEY, JSON.stringify(updated));
    cachedDynamicRecords = updated;
    cacheLoadedAtMs = Date.now();

    await mirrorDynamicListToRedis(updated);
    await recordAuditEntry({
        actorId: actor.actorId,
        actorTag: actor.actorTag,
        action: 'add',
        entry: normalized,
        timestamp,
    });

    return {
        success: true,
        entry: normalized,
        type: validation.type,
        stillAllowedViaEnv: inEnv,
        message: `Added ${normalized} (${validation.type}) to trusted IPs.`,
    };
}

/**
 * Remove a trusted IP or CIDR entry from dynamic storage, protecting against silent removal of env-only entries.
 */
export async function removeTrustedIp(
    rawEntry: string,
    actor: TrustedIpActor
): Promise<TrustedIpMutationResult> {
    const validation = validateAndNormalizeIpEntry(rawEntry);
    if (!validation.valid || !validation.normalized || !validation.type) {
        const errorMsg = validation.error || 'Invalid IP or CIDR entry.';
        return {
            success: false,
            error: errorMsg,
            message: errorMsg,
        };
    }

    const normalized = validation.normalized;
    const current = await getDynamicTrustedIps(true);
    const envEntries = getEnvTrustedIps();
    const inEnv = envEntries.includes(normalized);
    const existsInDynamic = current.some((record) => record.entry === normalized);

    if (!existsInDynamic) {
        if (inEnv) {
            const msg = `${normalized} is set via METRICS_ALLOWED_IPS environment variable (not in the dynamic list) and cannot be removed at runtime. Update METRICS_ALLOWED_IPS and restart to remove it.`;
            return {
                success: false,
                entry: normalized,
                type: validation.type,
                stillAllowedViaEnv: true,
                error: msg,
                message: msg,
            };
        }
        const msg = `${normalized} is not in the trusted IP list.`;
        return {
            success: false,
            entry: normalized,
            type: validation.type,
            stillAllowedViaEnv: false,
            error: msg,
            message: msg,
        };
    }

    const updated = current.filter((record) => record.entry !== normalized);
    await setConfig(TRUSTED_IPS_CONFIG_KEY, JSON.stringify(updated));
    cachedDynamicRecords = updated;
    cacheLoadedAtMs = Date.now();

    await mirrorDynamicListToRedis(updated);
    const timestamp = new Date().toISOString();
    await recordAuditEntry({
        actorId: actor.actorId,
        actorTag: actor.actorTag,
        action: 'remove',
        entry: normalized,
        timestamp,
    });

    const msg = inEnv
        ? `Removed ${normalized} from dynamic trusted IPs, but it is still allowed via METRICS_ALLOWED_IPS.`
        : `Removed ${normalized} from dynamic trusted IPs.`;

    return {
        success: true,
        entry: normalized,
        type: validation.type,
        stillAllowedViaEnv: inEnv,
        message: msg,
    };
}

/**
 * Check whether `clientIp` is explicitly trusted via dynamic storage or `METRICS_ALLOWED_IPS`.
 */
export async function isClientIpExplicitlyTrusted(clientIp: string): Promise<boolean> {
    const { effective } = await listTrustedIps();
    return isIpTrusted(clientIp, effective);
}

/**
 * Build a spoof-resistant `trustProxy` setting for `Fastify({ trustProxy })` from `TRUST_PROXY`.
 * Defaults to `'loopback'` when `TRUST_PROXY` is unset.
 */
export function getFastifyTrustProxyConfig(options?: { warn?: boolean }): FastifyTrustProxyValue {
    const shouldWarn = options?.warn !== false;
    const raw = (process.env.TRUST_PROXY || '').trim();
    if (!raw) {
        return 'loopback';
    }

    const lower = raw.toLowerCase();
    if (lower === 'false') {
        return false;
    }
    if (lower === 'true') {
        if (shouldWarn) {
            logger.warn(
                '⚠️ [TRUST_PROXY] TRUST_PROXY=true trusts X-Forwarded-For from ANY client! Prefer loopback, hop count, or explicit proxy CIDRs.'
            );
        }
        return true;
    }

    if (/^\d+$/.test(raw)) {
        const hops = Number(raw);
        if (Number.isSafeInteger(hops) && hops >= 0) {
            return hops;
        }
    }

    if (TRUST_PROXY_KEYWORDS.has(lower)) {
        return lower;
    }

    const entries: string[] = [];
    for (const part of raw.split(',')) {
        const token = part.trim();
        if (!token) continue;
        const tokenLower = token.toLowerCase();
        if (TRUST_PROXY_KEYWORDS.has(tokenLower)) {
            entries.push(tokenLower);
            continue;
        }
        const validation = validateAndNormalizeIpEntry(token);
        if (!validation.valid || !validation.normalized) {
            if (shouldWarn) {
                logger.warn(
                    `⚠️ [TRUST_PROXY] Invalid TRUST_PROXY entry "${token}" (${validation.error || 'invalid'}) — falling back to "loopback".`
                );
            }
            return 'loopback';
        }
        entries.push(validation.normalized);
    }

    if (entries.length === 0) {
        return 'loopback';
    }

    return entries;
}

function getHeaderCaseInsensitive(headers: Record<string, unknown>, targetName: string): string | undefined {
    const lowerTarget = targetName.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() !== lowerTarget) continue;
        if (typeof value === 'string') return value.trim();
        if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim();
    }
    return undefined;
}

/**
 * Resolve the client IP safely from a Fastify-like request.
 * Uses `request.ip` (resolved by Fastify's `trustProxy`) and only honors
 * `CF-Connecting-IP` when `CLOUDFLARE_PROXIED=true` and the header is a valid IP.
 */
export function resolveClientIp(request: { ip: string; headers: Record<string, unknown> }): string {
    const cloudflareProxied = (process.env.CLOUDFLARE_PROXIED || '').trim().toLowerCase() === 'true';

    if (cloudflareProxied && request.headers) {
        const cfIp = getHeaderCaseInsensitive(request.headers, 'cf-connecting-ip');
        if (cfIp) {
            const parsedCf = parseStandaloneIp(cfIp);
            if (parsedCf) {
                return parsedCf.normalized;
            }
        }
    }

    const parsedReqIp = parseStandaloneIp(request.ip || '');
    if (parsedReqIp) {
        return parsedReqIp.normalized;
    }
    return (request.ip || '').trim();
}
