// Документы улик: текст для игрока без служебной шапки, выбор варианта, подстановки {{...}}.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/** Тело документа: всё после первой строки «---» (выше — служебная шапка для автора). */
export function documentBody(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const sep = lines.findIndex((l) => l.trim() === '---');
  if (sep < 0) return md.trim();
  return lines.slice(sep + 1).join('\n').trim();
}

const VARIANT_RE = /^(?:#+\s*)?\**\s*Вариант\s+([A-Za-zА-Яа-яЁё])(?!\p{L})/u;

/**
 * Оставляет общий текст и один вариант. Варианты размечены строками «## Вариант А …»
 * или «**Вариант Б …:**». Если выбранный вариант ссылается на другой («тот же, что в варианте Б»),
 * берётся тот.
 */
export function pickVariant(body: string, letter: string): string {
  const lines = body.split('\n');
  const sections: { letter: string | null; lines: string[] }[] = [{ letter: null, lines: [] }];
  for (const l of lines) {
    const m = l.match(VARIANT_RE);
    if (m) sections.push({ letter: m[1].toUpperCase(), lines: [] });
    else sections[sections.length - 1].lines.push(l);
  }
  if (sections.length === 1) return body;
  const want = letter.toUpperCase();
  let chosen = sections.find((s) => s.letter === want);
  if (chosen) {
    const ref = chosen.lines.join('\n').match(/вариант[еа]?\s+([A-Za-zА-Яа-яЁё])(?!\p{L})/iu);
    if (ref && chosen.lines.join('\n').length < 200) {
      const other = sections.find((s) => s.letter === ref[1].toUpperCase());
      if (other) chosen = other;
    }
  }
  const common = sections[0].lines.join('\n').trim();
  return [common, chosen ? chosen.lines.join('\n').trim() : ''].filter(Boolean).join('\n\n');
}

export function fillPlaceholders(text: string, vars: Record<string, string | number | undefined>): string {
  return text.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (all, key: string) => {
    const v = vars[key];
    return v === undefined ? all : String(v);
  });
}

export function placeholdersIn(text: string): string[] {
  return [...new Set([...text.matchAll(/\{\{\s*([^}\s]+)\s*\}\}/g)].map((m) => m[1]))];
}

export function readDocument(baseDir: string, file: string): string | null {
  const p = join(baseDir, file);
  if (!existsSync(p)) return null;
  return readFileSync(p, 'utf8');
}

/** Дата игрового дня по календарю дела (meta.case_calendar.day1 = день 1). */
export function calendarDate(day1: string | undefined, day: number): string | undefined {
  if (!day1) return undefined;
  const [dd, mm, yyyy] = day1.split('.').map(Number);
  const d = new Date(Date.UTC(yyyy, mm - 1, dd + day - 1));
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
}
