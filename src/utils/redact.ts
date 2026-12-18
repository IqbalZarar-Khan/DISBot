/**
 * Secret redaction and URL sanitization utilities.
 * Zero internal dependencies so logger, sentry, and auth modules can share it without cycles.
 */

const BOT_TOKEN_PATTERN = /disbot_(?:ht|mt)_[a-f0-9]+/gi;
const BEARER_PATTERN = /\b(Bearer)\s+(?:\[REDACTED\]|[^\s"',;\]})>]+)/gi;
const BASIC_PATTERN = /\b(Basic)\s+(?:\[REDACTED\]|[^\s"',;\]})>]+)/gi;
const URL_QUERY_SECRET_PATTERN = /([?&])(token|secret|code|access_token|refresh_token)=(?:\[REDACTED\]|[^&#\s"',;\]})>]+)/gi;
const STANDALONE_SECRET_PARAM_PATTERN = /(^|[\s"'([{,;])(token|secret|access_token|refresh_token)=(?:\[REDACTED\]|[^\s&#"',;\]})>]+)/gi;

const SENSITIVE_KEY_PATTERN = /^(authorization|proxy-authorization|cookie|set-cookie|token|secret|password|passwd|api_?key|access_?token|refresh_?token|client_?secret|x-api-key|x-auth-token)$/i;
const URL_KEY_PATTERN = /^(url|uri|href|path|from|to|query_string|redirect_uri)$/i;

/**
 * Redact known secret patterns (bot API tokens, Bearer/Basic headers, and token/secret/code query params)
 * from arbitrary text before logging or reporting.
 */
export function redactSecrets(text: string): string {
    if (!text || typeof text !== 'string') return text;

    let result = text;
    result = result.replace(URL_QUERY_SECRET_PATTERN, '$1$2=[REDACTED]');
    result = result.replace(STANDALONE_SECRET_PARAM_PATTERN, '$1$2=[REDACTED]');
    result = result.replace(BEARER_PATTERN, '$1 [REDACTED]');
    result = result.replace(BASIC_PATTERN, '$1 [REDACTED]');
    result = result.replace(BOT_TOKEN_PATTERN, '[REDACTED]');
    return result;
}

/**
 * Sanitize a URL or path string by redacting sensitive query parameters (`token`, `secret`, `code`, etc.)
 * as well as embedded token patterns.
 */
export function sanitizeUrlPath(url: string): string {
    if (!url || typeof url !== 'string') return url;

    const sanitizedQuery = url.replace(URL_QUERY_SECRET_PATTERN, '$1$2=[REDACTED]');
    return redactSecrets(sanitizedQuery);
}

/**
 * Recursively scrub strings, sensitive object keys, headers, and URL fields in arbitrary metadata.
 */
export function scrubSensitiveValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
    if (value === null || value === undefined) return value;

    if (typeof value === 'string') {
        return redactSecrets(value);
    }

    if (typeof value !== 'object') {
        return value;
    }

    if (seen.has(value)) {
        return '[Circular]';
    }
    seen.add(value);

    if (Array.isArray(value)) {
        return value.map((item) => scrubSensitiveValue(item, seen));
    }

    if (value instanceof Error) {
        return {
            name: value.name,
            message: redactSecrets(value.message || ''),
            ...(value.stack ? { stack: redactSecrets(value.stack) } : {}),
        };
    }

    const input = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};

    for (const [key, val] of Object.entries(input)) {
        if (SENSITIVE_KEY_PATTERN.test(key)) {
            if (val === undefined || val === null) {
                output[key] = val;
            } else if (typeof val === 'object' && !Array.isArray(val)) {
                output[key] = scrubSensitiveValue(val, seen);
            } else {
                output[key] = '[REDACTED]';
            }
            continue;
        }

        if (URL_KEY_PATTERN.test(key) && typeof val === 'string') {
            output[key] = sanitizeUrlPath(val);
            continue;
        }

        output[key] = scrubSensitiveValue(val, seen);
    }

    return output;
}
