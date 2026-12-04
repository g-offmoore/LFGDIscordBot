// moderation/alertStatus.js
// Helpers for marking a mod alert embed as handled so moderators can see at a
// glance that no further work is needed.
const { EmbedBuilder } = require('discord.js');

const STATUS_FIELD = 'Status';

const STATUS_COLORS = {
  approved:       0x2ecc71,
  false_positive: 0x2ecc71,
  deleted:        0x95a5a6,
  banned:         0x992d22,
  warned:         0xffa500,
};

/**
 * Return a copy of the alert embed with the status shown at the top (as the
 * embed description) and, for final outcomes, a recoloured border and title.
 */
function withStatus(embedData, statusLine, { final = true, status } = {}) {
  const embed = EmbedBuilder.from(embedData || {});
  // Drop the bottom-of-embed Status field older versions added; the status
  // now lives in the description so it's the first thing mods see.
  embed.setFields((embed.data.fields || []).filter(f => f.name !== STATUS_FIELD));
  embed.setDescription(`**${statusLine}**`.slice(0, 4096));
  if (final) {
    if (status && STATUS_COLORS[status]) embed.setColor(STATUS_COLORS[status]);
    const title = embed.data.title || 'Message Flagged';
    if (!title.startsWith('✅ Resolved')) embed.setTitle(`✅ Resolved: ${title.replace(/^🚨\s*/, '')}`);
  }
  else if (status && STATUS_COLORS[status]) {
    embed.setColor(STATUS_COLORS[status]);
  }
  return embed;
}

function statusLine(label, userId, at = Date.now()) {
  const who = userId ? ` by <@${userId}>` : '';
  return `${label}${who} · <t:${Math.floor(at / 1000)}:R>`;
}

module.exports = { withStatus, statusLine, STATUS_FIELD };
