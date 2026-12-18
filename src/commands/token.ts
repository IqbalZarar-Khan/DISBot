import {
    ChatInputCommandInteraction,
    EmbedBuilder,
    SlashCommandBuilder,
} from 'discord.js';
import { checkAdminPermission } from '../middleware/adminCheck';
import {
    ApiTokenScope,
    RevokeTokenScope,
    generateApiToken,
    redactSecrets,
    revokeApiToken,
} from '../auth/tokenManager';
import { logger } from '../utils/logger';

/**
 * Returns the /token slash command builder for registration in commandData.ts.
 */
export function getTokenCommandBuilder(): SlashCommandBuilder {
    const builder = new SlashCommandBuilder()
        .setName('token')
        .setDescription('Manage bot-generated API tokens for health and metrics endpoints (Root Admin only)')
        .setDefaultMemberPermissions(0)
        .setDMPermission(false);

    builder.addSubcommand((subcommand) =>
        subcommand
            .setName('health')
            .setDescription('Generate a new API token for /health/details and /health/data (invalidates previous)')
    );

    builder.addSubcommand((subcommand) =>
        subcommand
            .setName('metrics')
            .setDescription('Generate a new API token for /metrics (invalidates previous)')
    );

    builder.addSubcommand((subcommand) =>
        subcommand
            .setName('revoke')
            .setDescription('Immediately revoke active API token(s)')
            .addStringOption((option) =>
                option
                    .setName('scope')
                    .setDescription('Which token scope to revoke (default: all)')
                    .setRequired(false)
                    .addChoices(
                        { name: 'All tokens (health + metrics)', value: 'all' },
                        { name: 'Health token only', value: 'health' },
                        { name: 'Metrics token only', value: 'metrics' }
                    )
            )
    );

    return builder;
}

function isApiTokenScope(value: string): value is ApiTokenScope {
    return value === 'health' || value === 'metrics';
}

function isRevokeScope(value: string): value is RevokeTokenScope {
    return value === 'health' || value === 'metrics' || value === 'all';
}

/**
 * Handle `/token <health|metrics|revoke>` slash command.
 * Strictly Root Admin only, ephemeral responses, never logs plaintext tokens.
 */
export async function handleTokenCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!(await checkAdminPermission(interaction))) {
        return;
    }

    await interaction.deferReply({ ephemeral: true });

    const subcommand = interaction.options.getSubcommand();

    try {
        if (isApiTokenScope(subcommand)) {
            const result = await generateApiToken(subcommand, interaction.user.id);
            const scopeLabel = subcommand === 'health' ? 'Health' : 'Metrics';
            const endpointList = subcommand === 'health'
                ? '`/health/details` and `/health/data`'
                : '`/metrics`';

            const rotationNotice = result.replacedPrevious
                ? `Any previous **${subcommand}** token has been **immediately invalidated**.`
                : `Generating a new **${subcommand}** token in the future will immediately invalidate this one.`;

            const embed = new EmbedBuilder()
                .setTitle(`🔑 ${scopeLabel} API Token Generated`)
                .setDescription(
                    `Your new **${subcommand}** API token is shown below **once** and cannot be retrieved again.\n` +
                    `${rotationNotice}\n\n` +
                    `**Token:**\n\`\`\`\n${result.token}\n\`\`\`\n` +
                    `**Bearer Usage (${endpointList}):**\n\`\`\`\nAuthorization: Bearer ${result.token}\n\`\`\``
                )
                .addFields(
                    { name: 'Scope', value: subcommand, inline: true },
                    { name: 'Token ID', value: result.metadata.id, inline: true },
                    { name: 'Prefix', value: `\`${result.metadata.prefix}\``, inline: true },
                    {
                        name: 'Previous Token',
                        value: result.replacedPrevious ? 'Invalidated' : 'None active',
                        inline: true,
                    }
                )
                .setColor(0x43b581)
                .setFooter({ text: 'Store this token securely. Never share it or commit it to source control.' })
                .setTimestamp();

            await interaction.editReply({ embeds: [embed] });

            logger.info(
                `🔑 [TOKEN] Generated ${subcommand} API token (id=${result.metadata.id}) by ${interaction.user.tag} (${interaction.user.id})`
            );
            return;
        }

        if (subcommand === 'revoke') {
            const requestedScope = interaction.options.getString('scope') ?? 'all';
            if (!isRevokeScope(requestedScope)) {
                await interaction.editReply({
                    content: '❌ Invalid token scope. Choose `health`, `metrics`, or `all`.',
                });
                return;
            }

            const { revokedScopes } = await revokeApiToken(requestedScope, interaction.user.id);
            const description = revokedScopes.length > 0
                ? `Immediately revoked active token(s) for: **${revokedScopes.join(', ')}**.`
                : `No active bot-generated token(s) were found for scope **${requestedScope}**.`;

            const embed = new EmbedBuilder()
                .setTitle('🛑 API Token Revocation')
                .setDescription(description)
                .addFields(
                    { name: 'Requested Scope', value: requestedScope, inline: true },
                    {
                        name: 'Revoked Scopes',
                        value: revokedScopes.length > 0 ? revokedScopes.join(', ') : 'None',
                        inline: true,
                    }
                )
                .setColor(revokedScopes.length > 0 ? 0xe67e22 : 0x95a5a6)
                .setTimestamp();

            await interaction.editReply({ embeds: [embed] });

            logger.info(
                `🛑 [TOKEN] Revocation executed (requested=${requestedScope}, revoked=${revokedScopes.join(',') || 'none'}) by ${interaction.user.tag} (${interaction.user.id})`
            );
            return;
        }

        await interaction.editReply({
            content: '❌ Unknown `/token` subcommand.',
        });
    } catch (error: unknown) {
        const rawMessage = error instanceof Error ? error.message : String(error);
        const safeMessage = redactSecrets(rawMessage);
        await interaction.editReply({
            content: `❌ Failed to manage API token: ${safeMessage}`,
        });
        logger.error(
            `Error in /token ${subcommand}`,
            error instanceof Error ? error : new Error(safeMessage)
        );
    }
}
