import { ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { checkAdminPermission } from '../middleware/adminCheck';
import { config } from '../config';
import { logger } from '../utils/logger';
import { redactSecrets } from '../utils/redact';
import {
    TrustedIpActor,
    TrustedIpRecord,
    addTrustedIp,
    getFastifyTrustProxyConfig,
    listTrustedIps,
    removeTrustedIp,
} from '../auth/trustedIps';

const MAX_EMBED_FIELD_LEN = 1000;

function formatFieldLines(lines: string[], emptyText: string): string {
    if (lines.length === 0) return emptyText;

    const kept: string[] = [];
    let currentLen = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const addedLen = line.length + (kept.length > 0 ? 1 : 0);
        const remainingCount = lines.length - i;
        const suffixReserve = remainingCount > 1 ? 30 : 0;

        if (currentLen + addedLen + suffixReserve > MAX_EMBED_FIELD_LEN) {
            kept.push(`… and ${remainingCount} more`);
            break;
        }
        kept.push(line);
        currentLen += addedLen;
    }

    return kept.join('\n');
}

function formatDynamicRecordLine(record: TrustedIpRecord): string {
    const parsedMs = Date.parse(record.addedAt);
    const whenText = Number.isFinite(parsedMs)
        ? `<t:${Math.floor(parsedMs / 1000)}:R> (${record.addedAt})`
        : record.addedAt;
    return `• \`${record.entry}\` (${record.type}) — added by **${record.addedByTag}** ${whenText}`;
}

function formatTrustProxySummary(): string {
    const raw = (process.env.TRUST_PROXY || '').trim();
    const resolved = getFastifyTrustProxyConfig({ warn: false });
    const cfProxied = (process.env.CLOUDFLARE_PROXIED || '').trim().toLowerCase() === 'true';

    let modeStr: string;
    if (!raw) {
        modeStr = '`loopback` (default — trusts X-Forwarded-For only from 127.0.0.1 / ::1)';
    } else if (Array.isArray(resolved)) {
        modeStr = `\`${resolved.join(', ')}\` (from TRUST_PROXY)`;
    } else {
        modeStr = `\`${String(resolved)}\` (from TRUST_PROXY)`;
    }

    return `${modeStr}\nCloudflare \`CF-Connecting-IP\`: ${cfProxied ? 'enabled (`CLOUDFLARE_PROXIED=true`)' : 'disabled (ignored)'}`;
}

async function postAuditToLogChannel(
    interaction: ChatInputCommandInteraction,
    action: 'add' | 'remove',
    entry: string,
    actor: TrustedIpActor
): Promise<void> {
    if (!config.logChannelId || !interaction.client?.channels?.fetch) {
        return;
    }

    try {
        const channel = await interaction.client.channels.fetch(config.logChannelId).catch(() => null);
        if (channel && 'send' in channel && typeof (channel as any).send === 'function') {
            const embed = new EmbedBuilder()
                .setTitle(action === 'add' ? '🛡️ Trusted IP Added' : '🛡️ Trusted IP Removed')
                .setDescription(
                    `**Action:** \`${action.toUpperCase()}\`\n` +
                    `**Entry:** \`${entry}\`\n` +
                    `**Admin:** ${actor.actorTag} (\`${actor.actorId}\`)`
                )
                .setColor(action === 'add' ? 0x43b581 : 0xf04747)
                .setTimestamp();

            await (channel as any).send({ embeds: [embed] }).catch(() => {});
        }
    } catch {
        // Non-critical audit channel notification
    }
}

/**
 * `/trustedip <add|remove|list>`
 * Root Admin command to manage dynamic trusted IPs/CIDRs and inspect proxy config.
 */
export async function handleTrustedIpCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!await checkAdminPermission(interaction)) return;

    const subcommand = interaction.options.getSubcommand();
    await interaction.deferReply({ ephemeral: true });

    const actor: TrustedIpActor = {
        actorId: interaction.user.id,
        actorTag: interaction.user.tag || interaction.user.username || interaction.user.id,
    };

    try {
        if (subcommand === 'add') {
            const rawIp = interaction.options.getString('ip', true);
            const result = await addTrustedIp(rawIp, actor);

            if (!result.success) {
                if (result.alreadyExists) {
                    await interaction.editReply({
                        content: `⚠️ \`${result.entry}\` is already in the dynamic trusted IP list.`,
                    });
                    return;
                }
                await interaction.editReply({
                    content: `❌ **Rejected:** ${result.message}`,
                });
                return;
            }

            await postAuditToLogChannel(interaction, 'add', result.entry!, actor);

            const embed = new EmbedBuilder()
                .setTitle('🛡️ Trusted IP Added')
                .setDescription(`\`${result.entry}\` is now trusted immediately (no restart required).`)
                .addFields(
                    { name: 'Entry', value: `\`${result.entry}\``, inline: true },
                    { name: 'Type', value: `\`${result.type}\``, inline: true },
                    { name: 'Added By', value: `${actor.actorTag}`, inline: true }
                )
                .setColor(0x43b581)
                .setTimestamp();

            if (result.stillAllowedViaEnv) {
                embed.addFields({
                    name: 'ℹ️ Environment Note',
                    value: 'This entry is also present in `METRICS_ALLOWED_IPS`.',
                });
            }

            await interaction.editReply({ embeds: [embed] });
            return;
        }

        if (subcommand === 'remove') {
            const rawIp = interaction.options.getString('ip', true);
            const result = await removeTrustedIp(rawIp, actor);

            if (!result.success) {
                if (result.stillAllowedViaEnv) {
                    await interaction.editReply({
                        content: `⚠️ **Cannot Remove Env Entry:** ${result.message}`,
                    });
                    return;
                }
                await interaction.editReply({
                    content: `❌ ${result.message}`,
                });
                return;
            }

            await postAuditToLogChannel(interaction, 'remove', result.entry!, actor);

            const embed = new EmbedBuilder()
                .setTitle('🛡️ Trusted IP Removed')
                .setDescription(`\`${result.entry}\` has been removed from the dynamic trusted IP list.`)
                .addFields(
                    { name: 'Entry', value: `\`${result.entry}\``, inline: true },
                    { name: 'Removed By', value: `${actor.actorTag}`, inline: true }
                )
                .setColor(0xf04747)
                .setTimestamp();

            if (result.stillAllowedViaEnv) {
                embed.addFields({
                    name: '⚠️ Still Active via Environment',
                    value: `\`${result.entry}\` is still configured in \`METRICS_ALLOWED_IPS\` and remains allowed until that env var is updated.`,
                });
            }

            await interaction.editReply({ embeds: [embed] });
            return;
        }

        if (subcommand === 'list') {
            const { dynamic, env, effective } = await listTrustedIps();

            const dynamicText = formatFieldLines(
                dynamic.map(formatDynamicRecordLine),
                '_No dynamic entries configured. Use `/trustedip add <ip>` to add one._'
            );
            const envText = formatFieldLines(
                env.map((entry) => `• \`${entry}\``),
                '_None configured in `METRICS_ALLOWED_IPS`._'
            );

            const embed = new EmbedBuilder()
                .setTitle('🛡️ Trusted IPs & Proxy Configuration')
                .setDescription(`**Effective trusted entries:** ${effective.length}`)
                .addFields(
                    {
                        name: `Dynamic Entries (${dynamic.length})`,
                        value: dynamicText,
                    },
                    {
                        name: `Environment METRICS_ALLOWED_IPS (${env.length})`,
                        value: envText,
                    },
                    {
                        name: 'Proxy Trust Mode (TRUST_PROXY)',
                        value: formatTrustProxySummary(),
                    }
                )
                .setColor(0x5865f2)
                .setTimestamp();

            await interaction.editReply({ embeds: [embed] });
            return;
        }

        await interaction.editReply({
            content: `❌ Unknown subcommand: \`${subcommand}\`.`,
        });
    } catch (error: any) {
        logger.error('Error in /trustedip command', error as Error);
        const safeErrMsg = redactSecrets(error?.message || 'Unknown error');
        await interaction.editReply({
            content: `❌ Failed to process \`/trustedip ${subcommand}\`: ${safeErrMsg}`,
        });
    }
}
