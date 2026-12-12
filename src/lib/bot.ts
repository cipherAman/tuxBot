import { Bot, InlineKeyboard, Context } from 'grammy';
import { CONFIG, isBotConfigured } from './config';
import { StorageService } from './storage';
import { AutomationEngine } from './automation';
import { GeminiService } from './gemini';
import { buildTuxSystemInstruction } from './persona';
import {
  ensureStickerPool,
  extractStickerSetName,
  getAvailableStickerSummary,
  indexStickerSet,
  learnStickerFromMessage,
  parseStickerDirective,
  pickStickerForEmoji,
} from './stickers';
import type { ContactCategory, ContactProfile, SavedSticker } from './types';

let botInstance: Bot | null = null;

async function replyMarkdownSafe(ctx: Context, text: string): Promise<void> {
  try {
    await ctx.reply(text, { parse_mode: 'Markdown' });
  } catch {
    await ctx.reply(text);
  }
}

async function sendTuxReply(
  ctx: Context,
  rawReply: string,
  stickers: SavedSticker[]
): Promise<{ sentText: string; stickerEmoji?: string }> {
  const parsed = parseStickerDirective(rawReply);

  if (parsed.cleanText) {
    await replyMarkdownSafe(ctx, parsed.cleanText);
  }

  let sentStickerEmoji: string | undefined;
  if (parsed.stickerEmoji) {
    const chosen = pickStickerForEmoji(stickers, parsed.stickerEmoji);
    if (chosen) {
      try {
        await ctx.replyWithSticker(chosen.fileId);
        sentStickerEmoji = chosen.emoji || parsed.stickerEmoji;
      } catch (err) {
        console.warn('Failed to send sticker:', err);
        if (!parsed.cleanText) {
          await ctx.reply(parsed.stickerEmoji);
        }
      }
    } else if (!parsed.cleanText) {
      await ctx.reply(parsed.stickerEmoji);
    }
  } else if (!parsed.cleanText) {
    await replyMarkdownSafe(ctx, rawReply);
  }

  return { sentText: parsed.cleanText, stickerEmoji: sentStickerEmoji };
}

async function generateAndSendTuxChatReply(
  ctx: Context,
  params: {
    userId: number;
    firstName?: string;
    prompt: string;
    customInstructions?: string;
    contactCategory?: ContactCategory;
  }
): Promise<{ sentText: string; stickerEmoji?: string; rawReply: string }> {
  const [settings, stickers] = await Promise.all([
    StorageService.getSettings(),
    ensureStickerPool(ctx.api),
  ]);

  const instruction = buildTuxSystemInstruction(
    params.firstName || 'there',
    params.customInstructions,
    settings.systemPersona,
    params.contactCategory,
    getAvailableStickerSummary(stickers)
  );

  const aiReply = await GeminiService.generateChatResponse({
    prompt: params.prompt,
    userId: params.userId,
    systemInstruction: instruction,
  });

  const sent = await sendTuxReply(ctx, aiReply, stickers);
  return { ...sent, rawReply: aiReply };
}

async function prepareBusinessReply(
  fromId: number,
  fromUsername: string | undefined,
  fromFirstName: string | undefined,
  isFromOfflineFlag?: boolean
): Promise<{
  shouldReply: boolean;
  contact: ContactProfile | null;
  allowedOwnerIds: number[];
}> {
  const allowedOwnerIds = CONFIG.allowedUserIds;
  // Only the primary account owner (first ID) is considered "owner typing".
  // If other allowed IDs (secondary accounts/friends) send messages, the bot will reply!
  const isFromOwner = allowedOwnerIds.length > 0 && String(allowedOwnerIds[0]) === String(fromId);

  if (isFromOwner) {
    StorageService.recordOwnerActivity();
    return { shouldReply: false, contact: null, allowedOwnerIds };
  }

  const settings = await StorageService.getSettings();
  if (settings.replyOnlyWhenOffline) {
    const telegramFlagOffline = Boolean(isFromOfflineFlag);
    const presence = StorageService.getOwnerPresence(settings.offlineInactivityMinutes || 3);
    if (!telegramFlagOffline && !presence.isOffline) {
      return { shouldReply: false, contact: null, allowedOwnerIds };
    }
  }

  const contact = await StorageService.recordContactInteraction(fromId, fromUsername, fromFirstName);
  if (contact?.category === 'muted') {
    return { shouldReply: false, contact, allowedOwnerIds };
  }

  return { shouldReply: true, contact, allowedOwnerIds };
}

export function getBot(): Bot {
  if (!isBotConfigured()) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  }

  if (botInstance) {
    return botInstance;
  }

  const bot = new Bot(CONFIG.telegramBotToken);

  // Security & Authorization Middleware
  bot.use(async (ctx: Context, next) => {
    // Business messages and connections come from client chats managed by the bot
    if (ctx.businessMessage || ctx.businessConnection) {
      return next();
    }

    const from = ctx.from;
    if (!from) return next();

    const settings = await StorageService.getSettings();

    // Check user restriction if configured
    const effectiveAllowed = Array.from(new Set([
      ...CONFIG.allowedUserIds.map((id) => String(id).trim()),
      ...(settings.allowedUserIds || []).map((id) => String(id).trim()),
    ])).filter(Boolean);

    if (settings.restrictedMode && effectiveAllowed.length > 0) {
      const isAllowed = effectiveAllowed.includes(String(from.id).trim());
      if (!isAllowed) {
        await StorageService.addLog({
          userId: from.id,
          username: from.username,
          eventType: 'blocked',
          summary: `Unauthorized access attempt from user ${from.id} (@${from.username || 'unknown'})`,
          details: { text: ctx.message?.text },
        });

        if (ctx.message) {
          try {
            await ctx.reply(
              `🔒 *Access Restricted*\n\nTux is configured for specific users.\nYour Telegram User ID is: \`${from.id}\`\n\nTo grant access, add this ID to \`ALLOWED_TELEGRAM_USER_IDS\` in your environment variables.`,
              { parse_mode: 'Markdown' }
            );
          } catch {
            await ctx.reply(`🔒 Access Restricted. Your Telegram User ID is: ${from.id}`);
          }
        }
        return;
      }
    }

    return next();
  });

  // --- Commands ---

  // /start
  bot.command('start', async (ctx) => {
    const from = ctx.from;
    const name = from?.first_name || 'there';

    const menu = new InlineKeyboard()
      .text('⚡ Automation Rules', 'menu_rules')
      .text('🧠 AI Modes', 'menu_modes')
      .row()
      .text('📊 System Status', 'menu_status')
      .text('🗑️ Clear Context', 'menu_clear');

    const welcomeMsg = 
      `👋 *Yo, ${name}! Tux here.*\n\n` +
      `What's up? Drop a message anytime, let's chat.\n\n` +
      `_Use the menu below to view rules or clear conversation history._`;

    await ctx.reply(welcomeMsg, {
      parse_mode: 'Markdown',
      reply_markup: menu,
    });

    if (from) {
      await StorageService.addLog({
        userId: from.id,
        username: from.username,
        eventType: 'command',
        summary: `User started the bot`,
      });
    }
  });

  // /help
  bot.command('help', async (ctx) => {
    const helpText = 
      `📖 *Tux Command Guide*\n\n` +
      `*Commands:*\n` +
      `• \`/start\` — Open the main menu\n` +
      `• \`/rules\` — View active chat automation rules\n` +
      `• \`/mode <chat|concise|coder>\` — Switch AI persona\n` +
      `• \`/stickers [pack_or_link]\` — View or add sticker packs\n` +
      `• \`/clear\` — Wipe conversation memory context\n` +
      `• \`/stats\` — View execution counts & storage info\n` +
      `• \`/help\` — Display this guide`;

    await ctx.reply(helpText, { parse_mode: 'Markdown' });
  });

  // /rules
  bot.command('rules', async (ctx) => {
    const rules = await StorageService.getRules();
    const active = rules.filter((r) => r.enabled);

    let msg = `⚡ *Active Automation Rules (${active.length}/${rules.length})*\n\n`;
    active.forEach((r, idx) => {
      msg += `${idx + 1}. *${r.name}*\n`;
      msg += `   • Trigger: \`${r.triggerType}\` (${r.triggerPattern})\n`;
      msg += `   • Action: \`${r.actionType}\` | Runs: ${r.executionCount || 0}\n\n`;
    });

    msg += `_You can manage, create, and test rules via the web dashboard._`;
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  // /clear
  bot.command('clear', async (ctx) => {
    const from = ctx.from;
    if (from) {
      await StorageService.clearChatHistory(from.id);
      await ctx.reply('🧹 *Conversation context cleared!* Next message will start a fresh session.', {
        parse_mode: 'Markdown',
      });
    }
  });

  // /mode
  bot.command('mode', async (ctx) => {
    const arg = ctx.match?.trim().toLowerCase();
    const settings = await StorageService.getSettings();

    if (!arg) {
      await ctx.reply(
        `🧠 *Current AI Persona:*\n\`${settings.model}\`\n\n*Switch mode using:*\n• \`/mode chat\` — Casual, friendly & tone-matched\n• \`/mode concise\` — Direct, ultra-short answers\n• \`/mode coder\` — Code-focused technical expert`,
        { parse_mode: 'Markdown' }
      );
      return;
    }

    let newPersona = CONFIG.defaultPersona;
    if (arg === 'concise') {
      newPersona = 'You are TuxBot in Concise Mode. Provide ultra-short, direct, bulleted answers without conversational filler.';
    } else if (arg === 'coder') {
      newPersona = 'You are TuxBot in Coder Mode. Provide clean, production-grade code, minimal explanation, and highlight key syntax.';
    }

    await StorageService.updateSettings({ systemPersona: newPersona });
    await ctx.reply(`✅ *AI Persona updated to: ${arg.toUpperCase()}*`, { parse_mode: 'Markdown' });
  });

  // /stickers
  bot.command('stickers', async (ctx) => {
    const arg = ctx.match?.trim();

    if (arg?.toLowerCase() === 'clear') {
      await StorageService.clearStickers();
      await ctx.reply('🧹 *Sticker pool cleared.* Send any sticker or `/stickers <pack_name>` to add new ones.', {
        parse_mode: 'Markdown',
      });
      return;
    }

    if (arg?.toLowerCase() === 'seed') {
      await StorageService.clearStickers();
      const seeded = ['HotCherry', 'UtyaDuck', 'BananaFun'];
      let total = 0;
      for (const pack of seeded) {
        total += await indexStickerSet(ctx.api, pack, true);
      }
      const stickers = await StorageService.getStickers();
      await ctx.reply(`🎨 *Starter sticker packs loaded!* Added ${total} stickers (${stickers.length} total).`, {
        parse_mode: 'Markdown',
      });
      return;
    }

    if (arg) {
      const packName = extractStickerSetName(arg);
      if (!packName) {
        await ctx.reply('⚠️ Send a valid Telegram sticker pack name or `t.me/addstickers/...` link.', {
          parse_mode: 'Markdown',
        });
        return;
      }

      const added = await indexStickerSet(ctx.api, packName, true);
      const total = (await StorageService.getStickers()).length;
      if (added > 0) {
        await ctx.reply(`✅ *Added ${added} stickers from \`${packName}\`!* Total in pool: ${total}.`, {
          parse_mode: 'Markdown',
        });
      } else {
        await ctx.reply(`ℹ️ Pack \`${packName}\` had no new stickers or could not be fetched. Total in pool: ${total}.`, {
          parse_mode: 'Markdown',
        });
      }
      return;
    }

    const stickers = await ensureStickerPool(ctx.api);
    const sets = Array.from(new Set(stickers.map((s) => s.setName).filter(Boolean)));
    const summary = getAvailableStickerSummary(stickers);

    await ctx.reply(
      `🎨 *Tux Sticker Pool*\n\n` +
      `• *Stickers loaded:* ${stickers.length}\n` +
      `• *Packs:* ${sets.length > 0 ? sets.join(', ') : 'None yet'}\n` +
      `• *Moods:* ${summary || 'None yet'}\n\n` +
      `*Add stickers:*\n` +
      `• Send any sticker directly to Tux (auto-learns its whole pack!)\n` +
      `• \`/stickers <pack_name_or_link>\` — Import a pack\n` +
      `• \`/stickers seed\` — Reload starter packs\n` +
      `• \`/stickers clear\` — Clear sticker pool`,
      { parse_mode: 'Markdown' }
    );
  });

  // /stats
  bot.command('stats', async (ctx) => {
    const rules = await StorageService.getRules();
    const totalExec = rules.reduce((acc, r) => acc + (r.executionCount || 0), 0);
    const storageType = StorageService.getStorageType();
    const settings = await StorageService.getSettings();

    const statsMsg = 
      `📊 *TuxBot Performance & Stats*\n\n` +
      `• *Active Rules:* ${rules.filter((r) => r.enabled).length}/${rules.length}\n` +
      `• *Total Automations Executed:* ${totalExec}\n` +
      `• *AI Engine:* Google Gemini (\`${settings.model}\`)\n` +
      `• *Storage Backend:* \`${storageType.toUpperCase()}\`\n` +
      `• *Restricted Mode:* ${settings.restrictedMode ? 'Enabled 🔒' : 'Open 🌐'}\n` +
      `• *Secretary Offline-Only:* ${settings.replyOnlyWhenOffline ? 'Yes (Inactive > ' + (settings.offlineInactivityMinutes || 3) + 'm)' : 'Always reply'}`;

    await ctx.reply(statsMsg, { parse_mode: 'Markdown' });
  });

  // /away or /offline
  bot.command(['away', 'offline'], async (ctx) => {
    StorageService.setOwnerManualMode('offline');
    await ctx.reply(
      '📴 *Secretary Offline Mode: ACTIVE*\n\nYou are now set to Away. Tux will promptly assist contacts who message your personal account.',
      { parse_mode: 'Markdown' }
    );
  });

  // /online or /back
  bot.command(['online', 'back'], async (ctx) => {
    StorageService.setOwnerManualMode('online');
    StorageService.recordOwnerActivity();
    await ctx.reply(
      '🟢 *Secretary Mode: STANDBY (Online)*\n\nWelcome back! Tux will stand by and let you chat personally with contacts without auto-replying.',
      { parse_mode: 'Markdown' }
    );
  });

  // /auto
  bot.command('auto', async (ctx) => {
    StorageService.setOwnerManualMode('auto');
    const settings = await StorageService.getSettings();
    await ctx.reply(
      `⏱️ *Secretary Mode: AUTO-DETECT*\n\nTux will auto-reply only when you have been inactive for more than *${settings.offlineInactivityMinutes || 3} minutes*.`,
      { parse_mode: 'Markdown' }
    );
  });

  // /presence
  bot.command('presence', async (ctx) => {
    const settings = await StorageService.getSettings();
    const presence = StorageService.getOwnerPresence(settings.offlineInactivityMinutes || 3);
    const modeLabel = presence.mode.toUpperCase();
    const statusLabel = presence.isOffline ? '📴 AWAY / OFFLINE (Tux will reply)' : '🟢 ONLINE (Tux is standing by)';
    const inactivityMsg = presence.minutesSinceLastActive !== undefined
      ? `Last active: ${presence.minutesSinceLastActive} min ago`
      : 'No recent activity recorded';

    await ctx.reply(
      `👔 *Secretary Presence Status*\n\n• *Mode:* \`${modeLabel}\`\n• *State:* ${statusLabel}\n• *Activity:* ${inactivityMsg}\n• *Inactivity Threshold:* ${settings.offlineInactivityMinutes || 3} mins\n\n*Change Mode:*\n• \`/offline\` — Force away\n• \`/online\` — Force active\n• \`/auto\` — Inactivity auto-detect`,
      { parse_mode: 'Markdown' }
    );
  });



  // Global error handler so the bot never crashes on unexpected API errors
  bot.catch((err) => {
    console.error(`Error while handling update ${err.ctx.update.update_id}:`, err.error);
  });

  // --- Inline Keyboard Callbacks ---
  bot.callbackQuery('menu_rules', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    const rules = await StorageService.getRules();
    const list = rules
      .slice(0, 5)
      .map((r) => `• *${r.name}* [${r.triggerType} -> ${r.actionType}]`)
      .join('\n');
    try {
      await ctx.reply(`⚡ *Top Automation Rules:*\n\n${list}\n\n_Configure more in your web dashboard._`, {
        parse_mode: 'Markdown',
      });
    } catch {
      await ctx.reply(`⚡ Top Automation Rules:\n\n${list}\n\nConfigure more in your web dashboard.`);
    }
  });

  bot.callbackQuery('menu_modes', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    try {
      await ctx.reply(
        `🧠 *Available Modes:*\n• \`/mode chat\`\n• \`/mode concise\`\n• \`/mode coder\``,
        { parse_mode: 'Markdown' }
      );
    } catch {
      await ctx.reply(`🧠 Available Modes:\n• /mode chat\n• /mode concise\n• /mode coder`);
    }
  });

  bot.callbackQuery('menu_status', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    const storage = StorageService.getStorageType();
    try {
      await ctx.reply(`🟢 *TuxBot is Online*\n• Storage: \`${storage}\`\n• Platform: Vercel Serverless`, {
        parse_mode: 'Markdown',
      });
    } catch {
      await ctx.reply(`🟢 TuxBot is Online\n• Storage: ${storage}\n• Platform: Vercel Serverless`);
    }
  });

  bot.callbackQuery('menu_clear', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    if (ctx.from) {
      await StorageService.clearChatHistory(ctx.from.id);
      try {
        await ctx.reply('🧹 *Chat memory cleared.*', { parse_mode: 'Markdown' });
      } catch {
        await ctx.reply('🧹 Chat memory cleared.');
      }
    }
  });

  // --- Direct Document Handler ---
  bot.on('message:document', async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const doc = ctx.message.document;
    await ctx.reply(`Got the document: \`${doc.file_name || 'file'}\`. Thanks!`, { parse_mode: 'Markdown' }).catch(() => {});
  });

  // --- Main Message Dispatcher ---
  bot.on('message:text', async (ctx) => {
    const text = ctx.message.text;
    const from = ctx.from;
    if (!from) return;

    const userContext = {
      id: from.id,
      username: from.username,
      firstName: from.first_name,
    };

    // Step 1: Check Automation Engine first
    const autoResult = await AutomationEngine.evaluate(text, userContext);
    if (autoResult.matched && autoResult.responseText) {
      await replyMarkdownSafe(ctx, autoResult.responseText);
      return;
    }

    // Step 2: Fallback to Conversational AI (Gemini as TUX)
    try {
      await ctx.replyWithChatAction('typing');

      const { sentText, stickerEmoji } = await generateAndSendTuxChatReply(ctx, {
        userId: from.id,
        firstName: from.first_name,
        prompt: text,
      });

      // Log AI interaction
      await StorageService.addLog({
        userId: from.id,
        username: from.username,
        eventType: 'ai_response',
        summary: `Tux replied to message (${text.slice(0, 30)}...)${stickerEmoji ? ` [${stickerEmoji}]` : ''}`,
        details: { sentText, stickerEmoji },
      });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error('Error in message handling:', err);
      await ctx.reply(`⚠️ Sorry, something went wrong while processing: ${errMsg}`);
    }
  });

  // --- Direct Sticker Handler ---
  bot.on('message:sticker', async (ctx) => {
    const from = ctx.from;
    if (!from) return;

    const sticker = ctx.message.sticker;
    await learnStickerFromMessage(ctx.api, sticker);

    try {
      await ctx.replyWithChatAction('typing');

      const prompt = `[The user sent a sticker${sticker.emoji ? ` (${sticker.emoji})` : ''}. React naturally like a friend on Telegram — send a matching sticker back or a short casual reaction!]`;
      const { sentText, stickerEmoji } = await generateAndSendTuxChatReply(ctx, {
        userId: from.id,
        firstName: from.first_name,
        prompt,
      });

      await StorageService.addLog({
        userId: from.id,
        username: from.username,
        eventType: 'ai_response',
        summary: `Tux replied to sticker (${sticker.emoji || 'sticker'})${stickerEmoji ? ` with [${stickerEmoji}]` : ''}`,
        details: { incomingEmoji: sticker.emoji, sentText, stickerEmoji },
      });
    } catch (err: unknown) {
      console.error('Error handling incoming sticker:', err);
    }
  });

  // --- Telegram Business: Connection Event ---
  bot.on('business_connection', async (ctx) => {
    const conn = ctx.businessConnection;
    const isEnabled = conn.is_enabled;

    await StorageService.addLog({
      userId: conn.user.id,
      username: conn.user.username,
      eventType: 'business_connection',
      summary: isEnabled
        ? `Telegram Business connected to @${conn.user.username || conn.user.first_name}`
        : `Telegram Business disconnected from @${conn.user.username || conn.user.first_name}`,
      details: {
        connectionId: conn.id,
        canReply: conn.rights?.can_reply ?? true,
        isEnabled,
      },
    });

    if (isEnabled && conn.user_chat_id) {
      try {
        await ctx.api.sendMessage(
          conn.user_chat_id,
          `⚡ *Tux Telegram Connected!*\n\nConnected to your personal Telegram account.\n\n• Tux will chat naturally with incoming contacts.\n• Matches vibe, acts 100% human, and shares JUT resources only when asked.\n• Whenever Tux replies, you'll receive a notification right here.`,
          { parse_mode: 'Markdown' }
        );
      } catch (err) {
        console.warn('Could not send business connection welcome message:', err);
      }
    }
  });

  // --- Telegram Business: Message Handler ---
  bot.on('business_message:text', async (ctx) => {
    const msg = ctx.businessMessage;
    const text = msg.text;
    const from = msg.from;
    const connectionId = msg.business_connection_id;

    const { shouldReply, contact, allowedOwnerIds } = await prepareBusinessReply(
      from.id,
      from.username,
      from.first_name,
      msg.is_from_offline
    );
    if (!shouldReply) return;

    const isUrgent = contact?.escalateUrgent || /\b(urgent|emergency|asap|critical|call me)\b/i.test(text);

    const contactContext = {
      id: from.id,
      username: from.username,
      firstName: from.first_name,
    };

    // Step 1: Check Automation Engine
    const autoResult = await AutomationEngine.evaluate(text, contactContext);
    if (autoResult.matched && autoResult.responseText) {
      await replyMarkdownSafe(ctx, autoResult.responseText);

      // Notify owner in private bot chat
      if (allowedOwnerIds[0]) {
        const categoryTag = contact?.category === 'vip' ? '⭐ VIP' : contact?.category ? `[${contact.category.toUpperCase()}]` : '';
        const urgentTag = isUrgent ? '🚨 *URGENT ALERT*\n\n' : '';
        try {
          await ctx.api.sendMessage(
            allowedOwnerIds[0],
            `${urgentTag}🔔 *Auto-Reply Sent ${categoryTag}*\n\n👤 *From:* ${from.first_name || 'Contact'} (@${from.username || 'unknown'})\n💬 *Received:* "${text}"\n⚡ *Rule Triggered:* ${autoResult.rule?.name}\n📤 *Replied:* "${autoResult.responseText}"`,
            { parse_mode: 'Markdown' }
          );
        } catch {}
      }
      return;
    }

    // Step 2: AI Response as TUX (acting 100% human)
    try {
      const { sentText, stickerEmoji } = await generateAndSendTuxChatReply(ctx, {
        userId: from.id,
        firstName: from.first_name,
        prompt: text,
        customInstructions: contact?.customInstructions,
        contactCategory: contact?.category,
      });

      const replySummary = [
        sentText ? `"${sentText}"` : '',
        stickerEmoji ? `[Sticker ${stickerEmoji}]` : '',
      ]
        .filter(Boolean)
        .join(' + ');

      await StorageService.addLog({
        userId: from.id,
        username: from.username,
        eventType: 'business_message',
        summary: `Tux replied to @${from.username || from.first_name || from.id}${contact ? ` [${contact.category}]` : ''}`,
        details: { text, reply: sentText, stickerEmoji, connectionId, category: contact?.category, isUrgent },
      });

      // Notify owner in private bot chat
      if (allowedOwnerIds[0]) {
        const categoryTag = contact?.category === 'vip' ? '⭐ VIP' : contact?.category ? `[${contact.category.toUpperCase()}]` : '';
        const urgentTag = isUrgent ? '🚨 *URGENT NOTIFICATION*\n\n' : '';
        try {
          await ctx.api.sendMessage(
            allowedOwnerIds[0],
            `${urgentTag}📬 *Tux Replied to a Message ${categoryTag}*\n\n👤 *From:* ${from.first_name || 'Contact'} (@${from.username || 'unknown'})\n💬 *Their Message:* "${text}"\n💬 *Tux Replied:* ${replySummary}`,
            { parse_mode: 'Markdown' }
          );
        } catch {}
      }
    } catch (err: unknown) {
      console.error('Error handling business message:', err);
    }
  });

  // --- Telegram Business: Sticker Handler ---
  bot.on('business_message:sticker', async (ctx) => {
    const msg = ctx.businessMessage;
    const from = msg.from;
    const sticker = msg.sticker;
    const connectionId = msg.business_connection_id;

    // Auto-learn stickers sent by either the owner or contacts
    await learnStickerFromMessage(ctx.api, sticker);

    const { shouldReply, contact, allowedOwnerIds } = await prepareBusinessReply(
      from.id,
      from.username,
      from.first_name,
      msg.is_from_offline
    );
    if (!shouldReply) return;

    try {
      const prompt = `[The contact sent a sticker${sticker.emoji ? ` (${sticker.emoji})` : ''}. React naturally like a friend on Telegram — reply with a matching sticker or short casual reaction!]`;
      const { sentText, stickerEmoji } = await generateAndSendTuxChatReply(ctx, {
        userId: from.id,
        firstName: from.first_name,
        prompt,
        customInstructions: contact?.customInstructions,
        contactCategory: contact?.category,
      });

      const replySummary = [
        sentText ? `"${sentText}"` : '',
        stickerEmoji ? `[Sticker ${stickerEmoji}]` : '',
      ]
        .filter(Boolean)
        .join(' + ');

      await StorageService.addLog({
        userId: from.id,
        username: from.username,
        eventType: 'business_message',
        summary: `Tux replied to sticker from @${from.username || from.first_name || from.id}${contact ? ` [${contact.category}]` : ''}`,
        details: { incomingEmoji: sticker.emoji, reply: sentText, stickerEmoji, connectionId, category: contact?.category },
      });

      if (allowedOwnerIds[0]) {
        const categoryTag = contact?.category === 'vip' ? '⭐ VIP' : contact?.category ? `[${contact.category.toUpperCase()}]` : '';
        try {
          await ctx.api.sendMessage(
            allowedOwnerIds[0],
            `📬 *Tux Replied to a Sticker ${categoryTag}*\n\n👤 *From:* ${from.first_name || 'Contact'} (@${from.username || 'unknown'})\n🎭 *Their Sticker:* ${sticker.emoji || 'Sticker'}\n💬 *Tux Replied:* ${replySummary}`,
            { parse_mode: 'Markdown' }
          );
        } catch {}
      }
    } catch (err: unknown) {
      console.error('Error handling business sticker:', err);
    }
  });

  botInstance = bot;
  return botInstance;
}
