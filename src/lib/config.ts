import { DEFAULT_TUX_PERSONA } from './persona';

export const CONFIG = {
  // Telegram Bot Token (from @BotFather)
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  
  // Telegram Webhook Secret Token for security
  telegramSecretToken: process.env.TELEGRAM_SECRET_TOKEN || '',

  // Allowed Telegram User IDs (comma-separated numbers or single number, e.g. "12345678,87654321")
  // If set, only these Telegram user IDs can interact with the bot (private for personal use)
  allowedUserIds: (process.env.ALLOWED_TELEGRAM_USER_IDS || '')
    .split(',')
    .map((id) => id.replace(/['"\s]/g, '').trim())
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id) && id > 0),

  // Google Gemini API Configuration
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',

  // Upstash Redis Configuration (optional, falls back to memory/local in development)
  upstashRedisRestUrl: process.env.UPSTASH_REDIS_REST_URL || '',
  upstashRedisRestToken: process.env.UPSTASH_REDIS_REST_TOKEN || '',

  // Public App URL for webhook registration
  appUrl: 
    process.env.NEXT_PUBLIC_APP_URL || 
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000'),

  // Bot default persona
  defaultPersona: DEFAULT_TUX_PERSONA,
};

export function isBotConfigured(): boolean {
  return Boolean(CONFIG.telegramBotToken);
}

export function isGeminiConfigured(): boolean {
  return Boolean(CONFIG.geminiApiKey);
}

export function isRedisConfigured(): boolean {
  return Boolean(CONFIG.upstashRedisRestUrl && CONFIG.upstashRedisRestToken);
}
