// Обёртки HTTP для функций Vercel (Node: req, res). Логика проверки вынесена, чтобы её тестировать.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

export function safeEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function readBody(req: IncomingMessage, limit = 1_000_000): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error('слишком большой запрос');
    parts.push(c as Buffer);
  }
  return Buffer.concat(parts).toString('utf8');
}

export function reply(res: ServerResponse, status: number, body = ''): void {
  res.statusCode = status;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.end(body);
}

/** waitUntil из контекста запроса Vercel (то же, что делает @vercel/functions). Вне Vercel — undefined. */
export function platformWaitUntil(): ((p: Promise<unknown>) => void) | undefined {
  const ctx = (globalThis as Record<symbol, { get?: () => { waitUntil?: (p: Promise<unknown>) => void } } | undefined>)[Symbol.for('@vercel/request-context')]?.get?.();
  return ctx?.waitUntil;
}

export interface WebhookOptions {
  secret: string | undefined;
  handle: (update: unknown) => Promise<void>;
  waitUntil?: (p: Promise<unknown>) => void;
  log?: (m: string) => void;
  /** забрать накопленные строки журнала (диагностика) */
  drainLogs?: () => string[];
}

/** Вебхук Telegram: секрет в заголовке, быстрый 200, обработка в фоне. */
export function webhookHandler(opts: WebhookOptions) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') return reply(res, 405);
    const got = req.headers['x-telegram-bot-api-secret-token'];
    if (!safeEqual(Array.isArray(got) ? got[0] : got, opts.secret)) return reply(res, 401, 'unauthorized');
    let update: unknown;
    try {
      update = JSON.parse(await readBody(req));
    } catch {
      return reply(res, 400);
    }
    // Диагностика: с верным секретом и заголовком x-detective-debug: 1 обработка идёт синхронно,
    // а в ответе — строки журнала без адресов и длинных ключей.
    if (req.headers['x-detective-debug'] === '1') {
      opts.drainLogs?.();
      const lines: string[] = [];
      try {
        await opts.handle(update);
      } catch (e) {
        lines.push(`throw: ${(e as Error).message}`);
      }
      lines.unshift(...(opts.drainLogs?.() ?? []));
      const clean = lines.map((l) => l.replace(/https?:\/\/\S+/g, '<url>').replace(/[A-Za-z0-9:_-]{30,}/g, '<…>').slice(0, 300));
      return reply(res, 200, `sync; waitUntil=${platformWaitUntil() ? 'yes' : 'no'}\n${clean.join('\n')}`);
    }
    const job = opts.handle(update).catch((e) => opts.log?.(`update: ${(e as Error).message}`));
    const wu = opts.waitUntil ?? platformWaitUntil();
    if (wu) {
      wu(job);
      return reply(res, 200, 'ok');
    }
    await job;
    return reply(res, 200, 'ok');
  };
}

/** Cron / расписание: Authorization: Bearer CRON_SECRET. */
export function tickHandler(opts: { secret: string | undefined; run: () => Promise<number> }) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const auth = req.headers.authorization;
    if (!safeEqual(auth, opts.secret ? `Bearer ${opts.secret}` : undefined)) return reply(res, 401, 'unauthorized');
    const n = await opts.run();
    return reply(res, 200, `games ${n}`);
  };
}
