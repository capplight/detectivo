import { webhookHandler } from './http.ts';
import { getBot } from './runtime.ts';
import type { TgUpdate } from '../src/tg/bot.ts';

export default webhookHandler({
  secret: process.env.TELEGRAM_WEBHOOK_SECRET,
  handle: async (u) => (await getBot()).handle(u as TgUpdate),
  log: (m) => console.error(m),
});
