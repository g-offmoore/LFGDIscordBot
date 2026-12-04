// moderation/moderationActions.js
const {
  EmbedBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder, MessageFlags,
} = require('discord.js');
const path = require('node:path');
const fs   = require('fs');

const redis = require('../utils/redis');
const getOrCreateWebhook = require('../utils/webhooks');
const { withStatus, statusLine } = require('./alertStatus');

const LOG_CHANNEL_ID     = process.env.LOG_CHANNEL_ID || '983865514751320124';
const WEBHOOK_NAME       = 'ModBot';
const VIBE_AVATAR_PATH   = path.join(__dirname, '../assets/modbot_vibe.png');
const HAMMER_AVATAR_PATH = path.join(__dirname, '../assets/modbot_hammer.png');
const EPHEMERAL          = MessageFlags.Ephemeral;

// Only these custom IDs belong to moderation; everything else (suggestions,
// recaps, …) is left for its own handler.
const MOD_BUTTON_RE = /^(warn|ban|allow|approve|approveRepost|delete)_(\d+)$/;
const MOD_MODAL_RE  = /^repostModal_(\d+)$/;

// Human-readable labels, used for the log channel and the alert's Status line.
const ACTION_LABELS = {
  warn:          'WARN',
  ban:           'BAN',
  allow:         'FALSE POSITIVE',
  approve:       'APPROVE',
  approveRepost: 'APPROVE & REPOST',
  delete:        'DELETE',
};
const STATUS_LABELS = {
  warned:          '⚠️ Warned',
  approved:        '✅ Approved',
  false_positive:  '✅ Marked false positive (original stays deleted)',
  deleted:         '🗑️ Deleted',
  banned:          '🔨 Banned',
  auto_banned:     '🔨 Auto-banned',
  auto_ban_failed: '⚠️ Auto-ban failed',
};

// preload avatar buffers
let vibeBuffer, hammerBuffer;
try { vibeBuffer  = fs.readFileSync(VIBE_AVATAR_PATH);   } catch {}
try { hammerBuffer = fs.readFileSync(HAMMER_AVATAR_PATH); } catch {}

// Was the flagged message deleted by the scanner? Mirrors the scanner's rule:
// any primary flag_and_hide match hides it.
function wasHidden(flag) {
  const priorities = flag.priorities || [];
  const actions = flag.actions || [];
  return priorities.some((p, i) => p === 'primary' && actions[i] === 'flag_and_hide');
}

async function saveFlag(messageId, flag) {
  // KEEPTTL so updates don't strip the 7-day expiry set by the scanner.
  await redis.set(`flag:${messageId}`, JSON.stringify(flag), { expiration: 'KEEPTTL' });
}

async function logAction(client, action, userField, mod, channelField, reason, content, embedFooter) {
  const logChannel = await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
  if (!logChannel || !logChannel.isTextBased()) return;
  let hook = (await logChannel.fetchWebhooks().catch(() => null))?.find(h => h.name === WEBHOOK_NAME);
  if (!hook) {
    hook = await logChannel.createWebhook({
      name:   WEBHOOK_NAME,
      avatar: vibeBuffer || client.user.displayAvatarURL({ dynamic: true }),
      reason: 'Mod log webhook'
    }).catch(console.error);
  }
  if (!hook) return;
  const avatar = action === 'ban' ? hammerBuffer : vibeBuffer;
  if (avatar) await hook.edit({ avatar }).catch(console.error);

  const logEmbed = new EmbedBuilder()
    .setTitle('📝 Moderation Action')
    .setColor(action === 'ban' ? 0xff0000 : action === 'warn' ? 0xffa500 : 0x00ff00)
    .addFields(
      { name: 'Action',       value: ACTION_LABELS[action] || action.toUpperCase(), inline: true },
      { name: 'User',         value: userField || '(unknown)',          inline: true },
      { name: 'Moderator',    value: `${mod.tag} (<@${mod.id}>)`,       inline: true },
      { name: 'Channel',      value: channelField || '(unknown)',       inline: false },
      { name: 'Reason',       value: reason || '(none)',                inline: false },
      { name: 'Original Msg', value: content?.slice(0, 1000) || '(none)', inline: false }
    )
    .setFooter({ text: embedFooter || 'N/A' })
    .setTimestamp();
  await hook.send({ embeds: [logEmbed] }).catch(console.error);
}

// Edit the alert the button lives on. Final outcomes remove the buttons so
// nobody thinks the flag still needs attention.
async function updateAlert(interaction, embedData, line, { final = true, status } = {}) {
  const embed = withStatus(embedData, line, { final, status });
  const payload = { embeds: [embed] };
  if (final) payload.components = [];
  await interaction.editReply(payload).catch(err => console.error('Failed to update mod alert:', err));
}

async function handleButton(client, interaction, action, messageId) {
  const mod = interaction.user;

  let flag = await redis.get(`flag:${messageId}`);
  flag = flag ? JSON.parse(flag) : null;

  // Map buttons on alerts posted by older versions onto the current flow:
  // "False Positive" on a hidden message means approve & repost, and
  // "Approve & Repost" on a still-visible message would only duplicate it.
  if (action === 'allow') action = 'approveRepost';
  if (action === 'approveRepost' && flag && !wasHidden(flag)) action = 'approve';

  // Approve & Repost must answer with a modal, so it cannot be deferred.
  if (action === 'approveRepost') {
    if (flag && flag.status !== 'pending') {
      await interaction.reply({ content: 'This flag has already been handled.', flags: EPHEMERAL });
      return;
    }
    const modal = new ModalBuilder()
      .setCustomId(`repostModal_${messageId}`)
      .setTitle('Approve & Repost');
    const note = new TextInputBuilder()
      .setCustomId('note')
      .setLabel('Moderator note (optional)')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(false)
      .setMaxLength(500);
    modal.addComponents(new ActionRowBuilder().addComponents(note));
    await interaction.showModal(modal);
    return;
  }

  // Acknowledge within Discord's 3s window; the alert is edited afterwards.
  await interaction.deferUpdate();

  const embedData = interaction.message.embeds[0] || {};
  const field = name => embedData.fields?.find(f => f.name === name)?.value || '';
  const userField    = field('User');
  const channelField = field('Channel');
  const reason       = field('Reason(s)') || field('Reason');
  const content      = field('Content');
  const userId = /<@(\d+)>/.exec(userField)?.[1] || flag?.authorId || null;

  // Every action resolves the flag, so once handled, all buttons are refused
  // (this also covers alerts posted before buttons were removed on resolve).
  if (flag && flag.status !== 'pending') {
    await interaction.followUp({ content: 'This flag has already been handled.', flags: EPHEMERAL });
    const label = STATUS_LABELS[flag.status] || `Handled (${flag.status})`;
    await updateAlert(interaction, embedData, statusLine(label, flag.handledBy, flag.handledAt), { status: flag.status });
    return;
  }

  const now = Date.now();
  let line;
  let final = true;
  let status;

  switch (action) {
    case 'warn': {
      const member = userId ? await interaction.guild.members.fetch(userId).catch(() => null) : null;
      let dmSent = false;
      if (member) {
        const dmEmbed = new EmbedBuilder()
          .setTitle('⚠️ Your message was flagged')
          .setColor(0xffa500)
          .addFields(
            { name: 'Reason',       value: reason || 'Community guidelines', inline: false },
            { name: 'Your message', value: content?.slice(0, 1000) || '(none)', inline: false },
            { name: 'Next steps',   value: 'Please review our guidelines.', inline: false }
          );
        dmSent = await member.send({ embeds: [dmEmbed] }).then(() => true).catch(() => false);
      }
      await interaction.followUp({
        content: dmSent ? `⚠️ Warned ${userField}.` : `⚠️ Could not DM ${userField || 'the user'} (DMs closed or user left).`,
        flags: EPHEMERAL,
      });
      // Warning resolves the flag (the message is already deleted for hard
      // flags); escalate to a ban in Discord directly if needed.
      if (flag) {
        flag.status = 'warned';
        await redis.zRem('autoApproveQueue', messageId).catch(() => {});
      }
      line = statusLine(dmSent ? STATUS_LABELS.warned : '⚠️ Warned (DM failed: DMs closed or user left)', mod.id, now);
      status = 'warned';
      break;
    }
    case 'ban': {
      if (!userId) {
        await interaction.followUp({ content: '❌ Unable to extract user ID.', flags: EPHEMERAL });
        return;
      }
      const member = await interaction.guild.members.fetch(userId).catch(() => null);
      if (!member) {
        await interaction.followUp({ content: '❌ User not found in this guild.', flags: EPHEMERAL });
        return;
      }
      if (!member.bannable) {
        await interaction.followUp({ content: '❌ Cannot ban this user (check permissions/role hierarchy).', flags: EPHEMERAL });
        return;
      }
      try {
        await member.ban({ reason: `Scam/Spam auto-mod (by ${mod.tag})`.slice(0, 512) });
      } catch (banErr) {
        console.error('Failed to ban user:', banErr);
        await interaction.followUp({ content: '❌ An error occurred while banning the user.', flags: EPHEMERAL });
        return;
      }
      await interaction.followUp({ content: '🔨 Banned user.', flags: EPHEMERAL });
      if (flag) {
        flag.status = 'banned';
        await redis.zRem('autoApproveQueue', messageId).catch(() => {});
      }
      status = 'banned';
      line = statusLine(STATUS_LABELS.banned, mod.id, now);
      break;
    }
    case 'approve': {
      await interaction.followUp({ content: '✅ Approved.', flags: EPHEMERAL });
      if (flag) {
        flag.status = 'approved';
        await redis.zRem('autoApproveQueue', messageId).catch(() => {});
      }
      status = 'approved';
      line = statusLine(STATUS_LABELS.approved, mod.id, now);
      break;
    }
    case 'delete': {
      if (flag) {
        try {
          const channel = await client.channels.fetch(flag.channelId).catch(() => null);
          const msg = channel ? await channel.messages.fetch(flag.messageId).catch(() => null) : null;
          if (msg) await msg.delete().catch(() => {});
          flag.status = 'deleted';
          await redis.zRem('autoApproveQueue', messageId).catch(() => {});
        } catch (err) {
          console.error('Delete action failed', err);
        }
      }
      await interaction.followUp({ content: '🗑️ Message deleted.', flags: EPHEMERAL });
      status = 'deleted';
      line = statusLine(STATUS_LABELS.deleted, mod.id, now);
      break;
    }
    default:
      return;
  }

  if (flag && final) {
    flag.handledBy = mod.id;
    flag.handledAt = now;
    await saveFlag(messageId, flag);
  }

  await updateAlert(interaction, embedData, line, { final, status });
  await logAction(client, action, userField, mod, channelField, reason, content, embedData.footer?.text);
}

async function handleRepostModal(interaction, messageId) {
  // Modals opened from a button can update that button's message.
  const fromAlert = typeof interaction.isFromMessage === 'function' && interaction.isFromMessage();
  if (fromAlert) await interaction.deferUpdate();
  else await interaction.deferReply({ flags: EPHEMERAL });
  const respond = content => (fromAlert
    ? interaction.followUp({ content, flags: EPHEMERAL })
    : interaction.editReply({ content }));

  let flag = await redis.get(`flag:${messageId}`);
  if (!flag) {
    await respond('Flag record missing (it may have expired).');
    return;
  }
  flag = JSON.parse(flag);
  if (flag.status !== 'pending') {
    await respond('Already processed.');
    return;
  }

  const note = interaction.fields.getTextInputValue('note') || '';
  let reposted = false;
  try {
    const channel = await interaction.client.channels.fetch(flag.channelId).catch(() => null);
    const hook = await getOrCreateWebhook(channel);
    if (hook) {
      const msg = {
        content: `✅ Approved post from <@${flag.authorId}>:\n${flag.content}\n\n— Approved by <@${interaction.user.id}>${note ? `: ${note}` : ''}`.slice(0, 2000),
        allowedMentions: { users: [flag.authorId] },
      };
      if (flag.attachmentUrls && flag.attachmentUrls.length) {
        msg.files = flag.attachmentUrls;
      }
      await hook.send(msg);
      reposted = true;
    }
  } catch (err) {
    console.error('Approve & Repost failed', err);
  }

  if (!reposted) {
    await respond('❌ Could not repost the message (channel or webhook unavailable). The flag is still open.');
    return;
  }

  const now = Date.now();
  flag.status = 'approved';
  flag.handledBy = interaction.user.id;
  flag.handledAt = now;
  await saveFlag(messageId, flag);
  await redis.zRem('autoApproveQueue', messageId).catch(() => {});

  await respond('Reposted.');
  if (fromAlert) {
    await updateAlert(
      interaction,
      interaction.message.embeds[0] || {},
      statusLine('✅ Approved & reposted', interaction.user.id, now) + (note ? `\nNote: ${note}` : ''),
      { status: 'approved' },
    );
  }
  await logAction(interaction.client, 'approveRepost', `<@${flag.authorId}>`, interaction.user, `<#${flag.channelId}>`, 'approved', flag.content, `Rule IDs: ${(flag.ruleIds || []).join(',')}`);
}

module.exports = async function handleModerationInteractions(client, interaction) {
  try {
    if (interaction.isButton()) {
      const match = MOD_BUTTON_RE.exec(interaction.customId);
      if (!match) return;
      await handleButton(client, interaction, match[1], match[2]);
    }
    else if (interaction.isModalSubmit()) {
      const match = MOD_MODAL_RE.exec(interaction.customId);
      if (!match) return;
      await handleRepostModal(interaction, match[1]);
    }
  }
  catch (err) {
    console.error('Moderation action error:', err);
    const msg = { content: '⚠️ An error occurred during moderation.', flags: EPHEMERAL };
    if (interaction.deferred || interaction.replied) await interaction.followUp(msg).catch(() => {});
    else await interaction.reply(msg).catch(() => {});
  }
};
