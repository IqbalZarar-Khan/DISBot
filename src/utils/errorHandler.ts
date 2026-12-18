import { Client } from 'discord.js';
import { logger } from '../utils/logger';
import {
    incrementDiscordApiErrors,
    incrementDiscordRateLimits,
} from '../webhooks/metrics';

/**
 * Determine whether an error represents a Discord HTTP 429 rate-limit response.
 */
export function isDiscordRateLimitError(error: any): boolean {
    if (!error) return false;
    if (error?.status === 429 || error?.httpStatus === 429 || error?.code === 429) {
        return true;
    }
    if (error?.name === 'RateLimitError') {
        return true;
    }
    const errMsg = String(error?.message || error || '');
    return /\b429\b|too many requests|rate\s*limit/i.test(errMsg);
}

/**
 * Increment the Prometheus counter for Discord API errors.
 * Exposed for direct use by REST/client hooks as well as internal error handlers.
 */
export function recordDiscordApiError(count: number = 1): void {
    incrementDiscordApiErrors(count);
}

/**
 * Increment the Prometheus counter for Discord API rate limits (HTTP 429).
 * Exposed for direct use by discord.js REST `rateLimited` hooks or callers.
 */
export function recordDiscordRateLimit(count: number = 1): void {
    incrementDiscordRateLimits(count);
}

/**
 * Classify a Discord API / REST error and increment the appropriate Prometheus counter(s).
 */
export function recordDiscordError(error: any): void {
    if (isDiscordRateLimitError(error)) {
        incrementDiscordRateLimits(1);
    }
    incrementDiscordApiErrors(1);
}

/**
 * Error handler wrapper for async functions
 */
export function asyncErrorHandler<T extends (...args: any[]) => Promise<any>>(
    fn: T,
    context: string
): T {
    return (async (...args: any[]) => {
        try {
            return await fn(...args);
        } catch (error) {
            logger.error(`Error in ${context}`, error as Error);
            throw error;
        }
    }) as T;
}

/**
 * Retry function with exponential backoff
 */
export async function retryWithBackoff<T>(
    fn: () => Promise<T>,
    maxRetries: number = 3,
    baseDelay: number = 1000,
    context: string = 'operation'
): Promise<T> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
            return await fn();
        } catch (error) {
            lastError = error as Error;

            if (attempt < maxRetries - 1) {
                const delay = baseDelay * Math.pow(2, attempt);
                logger.warn(`${context} failed (attempt ${attempt + 1}/${maxRetries}), retrying in ${delay}ms...`);
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        }
    }

    logger.error(`${context} failed after ${maxRetries} attempts`, lastError!);
    throw lastError;
}

/**
 * Send a message to a Discord channel with automatic retry and exponential backoff
 * for transient network errors (TLS/SSL handshake failure, ECONNRESET, ETIMEDOUT, socket hang up, 5xx).
 */
export async function sendChannelWithRetry(
    channel: any,
    options: any,
    maxRetries: number = 3,
    context: string = 'channel alert'
): Promise<any> {
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await channel.send(options);
        } catch (err: any) {
            lastError = err;
            recordDiscordError(err);
            const errMsg = String(err?.message || err || '');
            // Discord API error codes that are non-transient (permissions, missing access, etc.)
            const isPermissionError =
                err?.code === 50013 || // Missing Permissions
                err?.code === 50001 || // Missing Access
                err?.code === 10003 || // Unknown Channel
                err?.code === 50035 || // Invalid Form Body
                errMsg.includes('Missing Permissions') ||
                errMsg.includes('Missing Access') ||
                errMsg.includes('Unknown Channel');

            const isTransient = !isPermissionError && (
                errMsg.includes('SSL') ||
                errMsg.includes('ssl') ||
                errMsg.includes('TLS') ||
                errMsg.includes('tls') ||
                errMsg.includes('handshake') ||
                errMsg.includes('ECONNRESET') ||
                errMsg.includes('ETIMEDOUT') ||
                errMsg.includes('socket hang up') ||
                errMsg.includes('ENOTFOUND') ||
                errMsg.includes('EAI_AGAIN') ||
                /\b(500|502|503|504)\s*(Internal|Bad Gateway|Service|Gateway|Error)?\b/i.test(errMsg) ||
                err?.code === 'ECONNRESET' ||
                err?.code === 'ETIMEDOUT' ||
                (typeof err?.status === 'number' && err.status >= 500)
            );

            if (attempt < maxRetries && isTransient) {
                const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
                logger.warn(`⚠️ [RETRY] ${context} failed (${errMsg}) — retrying attempt ${attempt + 1}/${maxRetries} in ${delay}ms...`);
                await new Promise(resolve => setTimeout(resolve, delay));
            } else {
                break;
            }
        }
    }

    throw lastError;
}

/**
 * Safe channel send with error handling
 */
export async function safeChannelSend(
    client: Client,
    channelId: string,
    content: any
): Promise<boolean> {
    let attemptedSend = false;
    try {
        const channel = await client.channels.fetch(channelId);

        if (!channel || !channel.isTextBased()) {
            logger.warn(`Channel ${channelId} not found or not text-based`);
            return false;
        }

        attemptedSend = true;
        await sendChannelWithRetry(channel, content, 3, `channel ${channelId}`);
        return true;
    } catch (error) {
        if (!attemptedSend) {
            recordDiscordError(error);
        }
        logger.error(`Failed to send message to channel ${channelId}`, error as Error);
        return false;
    }
}

/**
 * Validate environment configuration
 */
export function validateEnvironment(required: string[]): void {
    const missing = required.filter(key => !process.env[key]);

    if (missing.length > 0) {
        throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
    }
}

/**
 * Parse Patreon API error
 */
export function parsePatreonError(error: any): string {
    if (error.response?.data?.errors) {
        const errors = error.response.data.errors;
        return errors.map((e: any) => e.detail || e.title || 'Unknown error').join(', ');
    }

    return error.message || 'Unknown Patreon API error';
}
