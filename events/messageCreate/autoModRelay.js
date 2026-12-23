const { PermissionFlagsBits } = require('discord.js');
const path = require('node:path');
const fs = require('fs');
const { isFlagged } = require('../../moderation/moderationScanner');

const WEBHOOK_NAME = 'ModBotRelay';
const AVATAR_PATH = path.join(__dirname, '../../assets/modbot_avatar.png');

let avatarBuffer;
try {
  avatarBuffer = fs.readFileSync(AVATAR_PATH);
} catch {
  avatarBuffer = null;
}

module.exports = async message => {
  if (message.author.bot || !message.guild) return;

  const prefixRegex = /^auto-mod:/i;
  if (!prefixRegex.test(message.content)) return;

  const relayContent = message.content.replace(prefixRegex, '').trim();
  if (!relayContent) return;

  // Relayed text is posted as the bot, so only moderators may use this.
  // Anyone else's message is left alone as an ordinary message.
  const canRelay = message.member
    ?.permissionsIn(message.channel)
    .has(PermissionFlagsBits.ManageMessages);
  if (!canRelay) return;

  // The scanner runs separately and does not stop this handler, so check here
  // too. The text is also checked without the prefix, for rules anchored to
  // the start of a message.
  if (isFlagged(message.member, message.content) || isFlagged(message.member, relayContent)) return;

  try {
    await message.delete();
  } catch (err) {
    console.error('Failed to delete Auto-Mod trigger:', err);
  }

  try {
    let hook;
    const hooks = await message.channel.fetchWebhooks().catch(() => null);
    if (hooks) hook = hooks.find(h => h.name === WEBHOOK_NAME);

    if (!hook) {
      const createOpts = { name: WEBHOOK_NAME };
      if (avatarBuffer) createOpts.avatar = avatarBuffer;
      hook = await message.channel.createWebhook(createOpts).catch(() => null);
    }

    if (!hook) return;

    if (avatarBuffer) await hook.edit({ avatar: avatarBuffer }).catch(() => {});

    await hook.send({ content: relayContent, allowedMentions: { parse: [] } });
    // The original is deleted, so this is the only record of who wrote it.
    console.log(
      `Auto-Mod relay by ${message.author.tag} (${message.author.id}) in channel ${message.channel.id}: ${JSON.stringify(relayContent)}`
    );
  } catch (err) {
    console.error('Failed to relay Auto-Mod message:', err);
  }
};
