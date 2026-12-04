// utils/welcomeManager.js
require('dotenv/config');
const { WebhookClient } = require('discord.js');
const axios            = require('axios');
const logger           = require('./logger');
const redis            = require('../utils/redis');

// ─── Configuration ───────────────────────────────────────────────────────────
const AI_ENDPOINT        = process.env.AI_WELCOME_ENDPOINT || 'http://localhost:11434/api/chat';
const AI_MODEL           = process.env.testwelcomeModel;
const WEBHOOK_ID         = process.env.webhookId_7;
const WEBHOOK_TOKEN      = process.env.webhookToken_7;
// Allow setting a custom timeout via env (ms). Default 120s: a cold load of the
// lucky model takes ~55s on this GPU (measured 2026-12-03). If the model can't
// answer by then, post the fallback promptly instead of making the member wait.
const WELCOME_TIMEOUT_MS = parseInt(process.env.WELCOME_TIMEOUT_MS, 10) || 120000;
const MAX_GREETING_LENGTH = 1000;

if (!AI_MODEL) {
  logger.warn('WelcomeManager: missing testwelcomeModel in .env – using default greeting only');
}
if (!WEBHOOK_ID || !WEBHOOK_TOKEN) {
  logger.warn('WelcomeManager: missing webhookId_7 or webhookToken_7 – will fallback to systemChannel/DM');
}

// ─── Helper: send a single welcome ────────────────────────────────────────────
async function sendWelcome(member) {
  // Build AI prompt
  const messagesPayload = [{
    role:    'user',
    content: `Welcome a new member named ${member.displayName || member.user?.username || 'friend'}! `
      + 'Remember to keep your message short but informative and invite them to introduce themselves. '
      + 'Do not mention or tag anyone.'
  }];

  const data = { model: AI_MODEL, messages: messagesPayload, stream: false };
  let greeting = 'Hey there! Welcome to Luck Factory Games! Please introduce yourself and tell us about your favorite games!';

  if (AI_MODEL) {
    try {
      const resp = await axios.post(AI_ENDPOINT, data, {
        timeout: WELCOME_TIMEOUT_MS,
        headers: { 'Content-Type': 'application/json' }
      });
      const text = resp.data?.message?.content;
      if (typeof text === 'string' && text.length > 0 && text.length <= MAX_GREETING_LENGTH) {
        greeting = text;
      } else {
        throw new Error('Invalid AI greeting length');
      }
    } catch (err) {
      if (err.code === 'ECONNABORTED') {
        logger.warn(`AI welcome request timed out after ${WELCOME_TIMEOUT_MS}ms, using fallback greeting.`);
      } else {
        logger.error(err, 'AI welcome failed');
      }
    }
  }

  const content = `Welcome <@${member.id}>! ${greeting}`;

  // Send via webhook if configured
  if (WEBHOOK_ID && WEBHOOK_TOKEN) {
    try {
      const webhook = new WebhookClient({ id: WEBHOOK_ID, token: WEBHOOK_TOKEN });
      await webhook.send({ content });
      logger.info(`Welcomed ${member.id} via webhook`);
      return;
    } catch (err) {
      logger.error(err, `Webhook send failed for ${member.id}`);
    }
  }

  // Fallback to system channel
  const sysChan = member.guild.systemChannel;
  if (sysChan && sysChan.isTextBased()) {
    try {
      await sysChan.send(content);
      logger.info(`Welcomed ${member.id} in systemChannel`);
      return;
    } catch (err) {
      logger.error(err, `SystemChannel send failed for ${member.id}`);
    }
  }

  // Final fallback: DM
  try {
    await member.send(content);
    logger.info(`Welcomed ${member.id} via DM`);
  } catch (err) {
    logger.error(err, `DM welcome failed for ${member.id}`);
  }
}

// ─── Queue & process pending welcomes ─────────────────────────────────────────
async function queueWelcome(member) {
  if (member.user.bot) return;
  const payload = JSON.stringify({ memberId: member.id, guildId: member.guild.id });
  await redis.lPush('pending_welcome', payload);
}

async function processPendingWelcomes(client) {
  const items = await redis.lRange('pending_welcome', 0, -1);
  for (const item of items) {
    let info;
    try { info = JSON.parse(item); } catch { continue; }

    const guild = client.guilds.cache.get(info.guildId);
    if (!guild) continue;

    let member;
    try { member = await guild.members.fetch(info.memberId); }
    catch {
      // Member left before finishing onboarding: drop the entry.
      await redis.lRem('pending_welcome', 1, item);
      continue;
    }

    if (member.roles.cache.size <= 1) continue;

    // Claim the entry before the (slow) AI call so a concurrent run triggered
    // by another member's role change can't welcome the same person twice.
    const claimed = await redis.lRem('pending_welcome', 1, item);
    if (!claimed) continue;

    await sendWelcome(member);
  }
}

module.exports = { sendWelcome, queueWelcome, processPendingWelcomes };
