import { webhookHandler } from './http.ts';
import { getBot, recentLogs } from './runtime.ts';
import type { TgUpdate } from '../src/tg/bot.ts';

export default webhookHandler({
  secret: process.env.TELEGRAM_WEBHOOK_SECRET,
  handle: async (u) => (await getBot()).handle(u as TgUpdate),
  // ошибки до Bot.handle (например, нет переменной окружения) — в журнал
  log: (m) => console.error(m),
  drainLogs: () => recentLogs.splice(0),
});
