// moderation/autoApproveWorker.js
const redis = require('../utils/redis');
const getOrCreateWebhook = require('../utils/webhooks');
const { withStatus, statusLine } = require('./alertStatus');

const LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID || '983865514751320124';
const AUTO_APPROVE_HOURS = parseInt(process.env.AUTO_APPROVE_HOURS || '24', 10);

// Mark the original mod alert as resolved so it doesn't look like open work.
async function resolveAlert(client, flag, now) {
  if (!flag.alertChannelId || !flag.alertMessageId) return; // alerts sent before this was tracked
  try {
    const modChannel = await client.channels.fetch(flag.alertChannelId).catch(() => null);
    if (!modChannel) return;
    const alertMsg = await modChannel.messages.fetch(flag.alertMessageId).catch(() => null);
    const hook = await getOrCreateWebhook(modChannel);
    if (!alertMsg || !hook) return;
    const embed = withStatus(
      alertMsg.embeds[0] || {},
      statusLine(`✅ Auto-approved after ${AUTO_APPROVE_HOURS}h (no mod action)`, null, now),
      { status: 'approved' },
    );
    await hook.editMessage(flag.alertMessageId, { embeds: [embed], components: [] });
  } catch (err) {
    console.error('Failed to update auto-approved alert:', err);
  }
}

module.exports = function startAutoApproveWorker(client) {
  setInterval(async () => {
    try {
      const now = Date.now();
      const ids = await redis.zRangeByScore('autoApproveQueue', 0, now);
      for (const id of ids) {
        const raw = await redis.get(`flag:${id}`);
        if (!raw) {
          await redis.zRem('autoApproveQueue', id);
          continue;
        }
        const flag = JSON.parse(raw);
        if (flag.status === 'pending' && flag.autoApproveAt && flag.autoApproveAt <= now) {
          flag.status = 'approved';
          flag.handledAt = now;
          await redis.set(`flag:${id}`, JSON.stringify(flag), { expiration: 'KEEPTTL' });
          await redis.zRem('autoApproveQueue', id);
          await resolveAlert(client, flag, now);
          const channel = await client.channels.fetch(flag.channelId).catch(() => null);
          const hook = channel ? await getOrCreateWebhook(channel) : null;
          if (hook) await hook.send({ content: '✅ Auto-approved after 24h.' });
          const logChannel = await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
          const logHook = logChannel ? await getOrCreateWebhook(logChannel) : null;
          if (logHook) await logHook.send({ content: `Auto-approved message ${id}` });
        }
        else if (flag.status !== 'pending') {
          // Already handled by a mod; just drop it from the queue.
          await redis.zRem('autoApproveQueue', id);
        }
      }
    } catch (err) {
      console.error('Auto-approve worker error:', err);
    }
  }, 60 * 1000);
};
