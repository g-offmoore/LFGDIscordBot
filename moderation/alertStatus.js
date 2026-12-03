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
 * Return a copy of the alert embed with a Status field set (replacing any
 * previous one) and, for final outcomes, a recoloured border and title.
 */
function withStatus(embedData, statusLine, { final = true, status } = {}) {
  const embed = EmbedBuilder.from(embedData || {});
  const fields = (embed.data.fields || []).filter(f => f.name !== STATUS_FIELD);
  fields.push({ name: STATUS_FIELD, value: statusLine.slice(0, 1024), inline: false });
  embed.setFields(fields);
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
