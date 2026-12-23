// Тонкий клиент Telegram Bot API. fetch внедряется, чтобы тесты шли без сети.

export type Fetch = typeof fetch;

export interface InlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}
export type Keyboard = InlineButton[][];

export class TgError extends Error {
  readonly code: number;
  constructor(method: string, code: number, description: string) {
    super(`${method}: ${code} ${description}`);
    this.name = 'TgError';
    this.code = code;
  }
}

export interface TgApi {
  call<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>;
  upload<T = unknown>(method: string, params: Record<string, unknown>, field: string, file: { name: string; data: Uint8Array; type: string }): Promise<T>;
}

export function telegramApi(token: string, fetchImpl: Fetch = fetch): TgApi {
  const base = `https://api.telegram.org/bot${token}/`;
  async function parse<T>(method: string, res: Response): Promise<T> {
    const body = (await res.json()) as { ok: boolean; result?: T; error_code?: number; description?: string };
    if (!body.ok) throw new TgError(method, body.error_code ?? res.status, body.description ?? '');
    return body.result as T;
  }
  return {
    async call<T>(method: string, params: Record<string, unknown>) {
      const res = await fetchImpl(base + method, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) });
      return parse<T>(method, res);
    },
    async upload<T>(method: string, params: Record<string, unknown>, field: string, file: { name: string; data: Uint8Array; type: string }) {
      const form = new FormData();
      for (const [k, v] of Object.entries(params)) if (v !== undefined) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
      form.append(field, new Blob([file.data as Uint8Array<ArrayBuffer>], { type: file.type }), file.name);
      const res = await fetchImpl(base + method, { method: 'POST', body: form });
      return parse<T>(method, res);
    },
  };
}

/** Текст до 4096 символов: режем по абзацам. */
export function chunks(text: string, max = 4000): string[] {
  const out: string[] = [];
  let cur = '';
  for (const para of text.split(/\n(?=\n)/)) {
    if ((cur + para).length > max && cur) {
      out.push(cur);
      cur = '';
    }
    if (para.length > max) {
      for (let i = 0; i < para.length; i += max) out.push(para.slice(i, i + max));
    } else cur += para;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** Markdown документа -> простой текст для Telegram (без parse_mode). */
export function plainText(md: string): string {
  return md
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/(^|\s)\*(\S.*?)\*(?=\s|$)/g, '$1$2')
    .replace(/^>\s?/gm, '')
    .replace(/^\|?\s*-{3,}.*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
