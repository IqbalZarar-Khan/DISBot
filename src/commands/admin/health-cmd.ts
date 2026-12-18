import { ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { checkAdminPermission } from '../../middleware/adminCheck';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { redactSecrets } from '../../utils/redact';
import jwt from 'jsonwebtoken';

/**
 * /admin health
 * Generates a short-lived JWT link to the detailed health diagnostics UI (/health/details).
 */
export async function handleHealth(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!await checkAdminPermission(interaction)) return;

    await interaction.deferReply({ ephemeral: true });

    try {
        const secret = (config.webhookSecret || '').trim();
        if (!secret) {
            await interaction.editReply({
                content: '❌ WEBHOOK_SECRET is not configured. Health diagnostics links require it for JWT signing.'
            });
            return;
        }

        // Determine the base URL
        let baseUrl = config.publicUrl
            || process.env.PUBLIC_URL
            || `http://localhost:${config.webhookPort}`;

        // Remove trailing slash if present
        baseUrl = baseUrl.replace(/\/+$/, '');

        // Generate a JWT that expires in 1 hour
        const token = jwt.sign(
            {
                sub: interaction.user.id,
                guildId: config.guildId,
                type: 'health',
            },
            secret,
            { expiresIn: '1h' }
        );

        const healthUrl = `${baseUrl}/health/details?token=${token}`;

        const embed = new EmbedBuilder()
            .setTitle('🩺 Health Diagnostics')
            .setDescription('Your secure health diagnostics link is ready.\nThis link expires in **1 hour**.')
            .addFields(
                { name: '🔗 Health URL', value: `[Open Health Diagnostics](${healthUrl})` },
                { name: '⏰ Expires', value: `<t:${Math.floor(Date.now() / 1000) + 3600}:R>`, inline: true },
            )
            .setColor(0x5865f2)
            .setFooter({ text: 'Do not share this link — it grants access to internal service diagnostics.' })
            .setTimestamp();

        await interaction.editReply({ embeds: [embed] });

        logger.info(`🩺 [HEALTH] Link generated for ${interaction.user.tag}`);

    } catch (error: any) {
        const safeMsg = redactSecrets(error?.message || 'Unknown error');
        await interaction.editReply({ content: `❌ Failed to generate health diagnostics link: ${safeMsg}` });
        logger.error('Error in /admin health', error as Error);
    }
}
