import * as Sentry from '@sentry/node';
import { redactSecrets, sanitizeUrlPath, scrubSensitiveValue } from './redact';

let initialized = false;

function scrubRequestObject(request: Record<string, unknown>): Record<string, unknown> {
    const scrubbed: Record<string, unknown> = { ...request };

    if (typeof scrubbed.url === 'string') {
        scrubbed.url = sanitizeUrlPath(scrubbed.url);
    }

    if (typeof scrubbed.query_string === 'string') {
        scrubbed.query_string = sanitizeUrlPath(scrubbed.query_string);
    } else if (scrubbed.query_string && typeof scrubbed.query_string === 'object') {
        scrubbed.query_string = scrubSensitiveValue(scrubbed.query_string);
    }

    if (scrubbed.headers && typeof scrubbed.headers === 'object' && !Array.isArray(scrubbed.headers)) {
        const headers = scrubbed.headers as Record<string, unknown>;
        const safeHeaders: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(headers)) {
            const lowerKey = key.toLowerCase();
            if (
                lowerKey === 'authorization' ||
                lowerKey === 'proxy-authorization' ||
                lowerKey === 'cookie' ||
                lowerKey === 'set-cookie' ||
                lowerKey === 'x-api-key' ||
                lowerKey === 'x-auth-token'
            ) {
                safeHeaders[key] = '[REDACTED]';
            } else {
                safeHeaders[key] = scrubSensitiveValue(value);
            }
        }
        scrubbed.headers = safeHeaders;
    }

    if (scrubbed.cookies !== undefined) {
        scrubbed.cookies = '[REDACTED]';
    }

    if (scrubbed.data !== undefined) {
        scrubbed.data = scrubSensitiveValue(scrubbed.data);
    }

    if (scrubbed.env !== undefined) {
        scrubbed.env = scrubSensitiveValue(scrubbed.env);
    }

    return scrubbed;
}

/**
 * Scrub secrets, auth headers, cookies, and token query parameters from a Sentry breadcrumb.
 */
export function sanitizeSentryBreadcrumb<T extends Sentry.Breadcrumb>(breadcrumb: T): T {
    const sanitized = { ...breadcrumb } as T;

    if (typeof sanitized.message === 'string') {
        sanitized.message = sanitizeUrlPath(sanitized.message);
    }

    if (sanitized.data && typeof sanitized.data === 'object') {
        sanitized.data = scrubSensitiveValue(sanitized.data) as Record<string, unknown>;
    }

    return sanitized;
}

/**
 * Scrub PII, authorization/cookie headers, query params, and secrets from a Sentry event.
 */
export function sanitizeSentryEvent<T extends Sentry.ErrorEvent>(event: T): T {
    const sanitized = { ...event } as T;

    if (sanitized.user) {
        sanitized.user = { ...sanitized.user };
        delete sanitized.user.email;
        delete sanitized.user.ip_address;
        delete sanitized.user.username;
    }

    if (typeof sanitized.message === 'string') {
        sanitized.message = redactSecrets(sanitized.message);
    }

    if (sanitized.request && typeof sanitized.request === 'object') {
        sanitized.request = scrubRequestObject(
            sanitized.request as Record<string, unknown>
        ) as T['request'];
    }

    if (sanitized.extra && typeof sanitized.extra === 'object') {
        sanitized.extra = scrubSensitiveValue(sanitized.extra) as Record<string, unknown>;
    }

    if (sanitized.contexts && typeof sanitized.contexts === 'object') {
        sanitized.contexts = scrubSensitiveValue(sanitized.contexts) as T['contexts'];
    }

    if (sanitized.exception?.values && Array.isArray(sanitized.exception.values)) {
        sanitized.exception = {
            ...sanitized.exception,
            values: sanitized.exception.values.map((ex) => ({
                ...ex,
                ...(typeof ex.value === 'string' ? { value: redactSecrets(ex.value) } : {}),
                ...(ex.stacktrace?.frames
                    ? {
                        stacktrace: {
                            ...ex.stacktrace,
                            frames: ex.stacktrace.frames.map((frame) => ({
                                ...frame,
                                ...(typeof frame.context_line === 'string'
                                    ? { context_line: redactSecrets(frame.context_line) }
                                    : {}),
                                ...(Array.isArray(frame.pre_context)
                                    ? { pre_context: frame.pre_context.map((line) => redactSecrets(line)) }
                                    : {}),
                                ...(Array.isArray(frame.post_context)
                                    ? { post_context: frame.post_context.map((line) => redactSecrets(line)) }
                                    : {}),
                            })),
                        },
                    }
                    : {}),
            })),
        };
    }

    if (Array.isArray(sanitized.breadcrumbs)) {
        sanitized.breadcrumbs = sanitized.breadcrumbs.map((crumb) => sanitizeSentryBreadcrumb(crumb));
    }

    return sanitized;
}

/**
 * Initialize Sentry SDK for error tracking and APM.
 * Completely no-op if SENTRY_DSN is unset.
 */
export function initSentry(): void {
    const dsn = process.env.SENTRY_DSN;
    if (!dsn) return; // silent no-op when SENTRY_DSN is not configured

    Sentry.init({
        dsn,
        environment: process.env.NODE_ENV ?? 'development',
        release: process.env.npm_package_version,
        // Breadcrumbs: last 50 actions before an error
        maxBreadcrumbs: 50,
        // Ignore known non-actionable errors
        ignoreErrors: [
            'DiscordAPIError[10062]', // Unknown interaction (expired)
            'DiscordAPIError[40060]', // Interaction already acknowledged
        ],
        beforeSend(event) {
            return sanitizeSentryEvent(event);
        },
        beforeBreadcrumb(breadcrumb) {
            return sanitizeSentryBreadcrumb(breadcrumb);
        },
    });

    initialized = true;
    console.log('🛡️  [SENTRY] Initialized successfully');
}

function sanitizeErrorInstance(err: Error): Error {
    const safeMessage = redactSecrets(err.message || '');
    const safeStack = err.stack ? redactSecrets(err.stack) : undefined;
    if (err.message === safeMessage && (!err.stack || err.stack === safeStack)) {
        return err;
    }
    const sanitized = new Error(safeMessage);
    sanitized.name = err.name;
    if (safeStack) {
        sanitized.stack = safeStack;
    }
    return sanitized;
}

/**
 * Capture an exception in Sentry with optional contextual metadata.
 * Strips PII and redacts secrets from error and context metadata before sending.
 */
export function captureError(err: Error, context?: Record<string, unknown>): void {
    if (!initialized) return;
    const safeErr = sanitizeErrorInstance(err);
    Sentry.withScope((scope) => {
        if (context) {
            const safeContext = scrubSensitiveValue(context) as Record<string, unknown>;
            scope.setExtras(safeContext);
        }
        Sentry.captureException(safeErr);
    });
}

/**
 * Record a breadcrumb in Sentry for tracing events leading up to errors.
 */
export function addBreadcrumb(message: string, data?: Record<string, unknown>): void {
    if (!initialized) return;
    const safeMessage = sanitizeUrlPath(message);
    const safeData = data ? (scrubSensitiveValue(data) as Record<string, unknown>) : undefined;
    Sentry.addBreadcrumb({ message: safeMessage, data: safeData, level: 'info' });
}

/**
 * Check if Sentry is currently active
 */
export function isSentryInitialized(): boolean {
    return initialized;
}
