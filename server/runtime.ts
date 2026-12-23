// Сборка зависимостей бота из переменных окружения Vercel. Ключи не логируются.
import { readFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { Bot } from '../src/tg/bot.ts';
import { telegramApi } from '../src/tg/api.ts';
import { UpstashKv } from '../src/store/kv.ts';
import { RedisStore } from '../src/store/redis.ts';
import type { BoardAssets } from '../src/tg/board.ts';

let bot: Promise<Bot> | null = null;

/** Последние строки журнала (для диагностического режима вебхука). */
export const recentLogs: string[] = [];
export function log(m: string): void {
  recentLogs.push(m);
  if (recentLogs.length > 50) recentLogs.shift();
  console.error(m);
}
let assets: BoardAssets | null = null;

function asset(name: string): Uint8Array {
  return readFileSync(new URL(`./assets/${name}`, import.meta.url));
}

async function loadAssets(): Promise<BoardAssets> {
  assets ??= {
    wasm: asset('resvg.wasm'),
    fonts: [
      { name: 'PTL', data: asset('pt-sans-latin-400-normal.woff'), weight: 400 },
      { name: 'PTC', data: asset('pt-sans-cyrillic-400-normal.woff'), weight: 400 },
      { name: 'PTX', data: asset('pt-sans-cyrillic-ext-400-normal.woff'), weight: 400 },
      { name: 'PTL', data: asset('pt-sans-latin-700-normal.woff'), weight: 700 },
      { name: 'PTC', data: asset('pt-sans-cyrillic-700-normal.woff'), weight: 700 },
      { name: 'PTX', data: asset('pt-sans-cyrillic-ext-700-normal.woff'), weight: 700 },
    ],
  };
  return assets;
}

export function getBot(): Promise<Bot> {
  bot ??= (async () => {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) throw new Error('нет TELEGRAM_BOT_TOKEN');
    const tg = telegramApi(token);
    const me = await tg.call<{ username: string }>('getMe', {});
    const kv = UpstashKv.fromEnv();
    return new Bot({
      tg,
      kv,
      store: new RedisStore(kv),
      claude: process.env.ANTHROPIC_API_KEY ? new Anthropic() : null,
      now: () => Date.now(),
      ownerId: process.env.OWNER_ID || undefined,
      botUsername: me.username,
      defaultCaseId: process.env.DEFAULT_CASE_ID || undefined,
      boardAssets: loadAssets,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log,
    });
  })();
  bot.catch(() => {
    bot = null;
  });
  return bot;
}
