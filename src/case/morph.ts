// Сравнение слов по основе (грубый стеммер для русского с казахскими буквами)
// и поиск имён, дат и времени в тексте. Нужен валидатору ответов ИИ и проверке словаря.

// «ов»/«ев» не срезаем: это конец многих фамилий (Крылов -> крылов, а не крыл).
const ENDINGS = [
  'иями', 'ями', 'ами', 'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ией',
  'ия', 'ие', 'ий', 'ый', 'ой', 'ая', 'яя', 'ое', 'ее', 'ую', 'юю', 'ом', 'ем', 'ам', 'ям', 'ах', 'ях',
  'ей', 'ым', 'им', 'ою', 'ею', 'ых', 'их',
  'ы', 'и', 'а', 'я', 'у', 'ю', 'е', 'о', 'ь', 'й',
];

export function normalizeWord(w: string): string {
  return w.toLowerCase().replace(/ё/g, 'е').replace(/[«»"'„“”()]/g, '');
}

/** Основа слова: убирает одно самое длинное окончание, если остаётся не меньше 3 букв. */
export function stem(word: string): string {
  const w = normalizeWord(word);
  for (const e of ENDINGS) {
    if (w.length - e.length >= 3 && w.endsWith(e)) return w.slice(0, -e.length);
  }
  return w;
}

/** Совпадают ли слова по основе: равные основы или одна начинается с другой (от 4 букв). */
export function sameStem(a: string, b: string): boolean {
  const sa = stem(a);
  const sb = stem(b);
  if (sa === sb) return true;
  const [short, long] = sa.length <= sb.length ? [sa, sb] : [sb, sa];
  return short.length >= 4 && long.startsWith(short) && long.length - short.length <= 3;
}

const LETTER = 'A-Za-zА-Яа-яЁёӘәҒғҚқҢңӨөҰұҮүҺһІі';
const UPPER = 'A-ZА-ЯЁӘҒҚҢӨҰҮҺІ';
const WORD_RE = new RegExp(`[${LETTER}][${LETTER}0-9-]*`, 'gu');
const CAP_RE = new RegExp(`^[${UPPER}]`, 'u');

export function words(text: string): string[] {
  return text.match(WORD_RE) ?? [];
}

/**
 * Слова с большой буквы, которые стоят не в начале предложения: кандидаты в имена,
 * названия мест и предметов. Аббревиатуры (КПП, ДЭС) тоже попадают сюда.
 */
export function capitalizedNames(text: string): string[] {
  const out: string[] = [];
  const re = new RegExp(WORD_RE.source, 'gu');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const w = m[0];
    if (!CAP_RE.test(w)) continue;
    if (/^[A-Za-zА-Яа-яЁё]\d/u.test(w)) continue; // коды вроде A5, Б2
    if (/^[A-ZА-ЯЁ]{1,3}$/u.test(w) && w.length > 1) continue; // короткие аббревиатуры (ТБ, ИТ)
    const before = text.slice(0, m.index).replace(/[\s«»"„“”()*\-–—]+$/u, '');
    const sentenceStart = before === '' || /[.!?…:;]$/u.test(before) || /\n\s*$/u.test(text.slice(0, m.index));
    if (sentenceStart) continue;
    out.push(w);
  }
  return out;
}

export function datesIn(text: string): string[] {
  return text.match(/(?<![\d.])\d{1,2}\.\d{2}(?:\.\d{2,4})?(?![\d.]*\d)/g) ?? [];
}

export function timesIn(text: string): string[] {
  return text.match(/(?<!\d)\d{1,2}:\d{2}(?::\d{2})?(?!\d)/g) ?? [];
}

function normDate(d: string): string {
  const [dd, mm, yy] = d.split('.');
  return `${dd.padStart(2, '0')}.${mm}${yy ? '.' + (yy.length === 2 ? '20' + yy : yy) : ''}`;
}
function normTime(t: string): string {
  const [h, m] = t.split(':');
  return `${h.padStart(2, '0')}:${m}`;
}

/** Словарь допустимых имён, дат и времени. */
export class Vocabulary {
  private stems = new Set<string>();
  private stemList: string[] = [];
  private dates = new Set<string>();
  private times = new Set<string>();

  addText(text: string): this {
    for (const w of words(text)) this.addWord(w);
    for (const d of datesIn(text)) this.dates.add(normDate(d));
    for (const t of timesIn(text)) this.times.add(normTime(t));
    return this;
  }
  addWord(w: string): void {
    if (w.includes('-')) for (const part of w.split('-')) if (/\p{L}{2,}/u.test(part)) this.addWord(part);
    const s = stem(w);
    if (!this.stems.has(s)) {
      this.stems.add(s);
      this.stemList.push(s);
    }
  }
  hasWord(w: string): boolean {
    const s = stem(w);
    if (this.stems.has(s)) return true;
    return this.stemList.some((k) => sameStem(k, s));
  }
  hasDate(d: string): boolean {
    const n = normDate(d);
    if (this.dates.has(n)) return true;
    // «18.07» подходит к «18.07.2026» и наоборот
    const short = n.slice(0, 5);
    for (const x of this.dates) if (x.slice(0, 5) === short) return true;
    return false;
  }
  hasTime(t: string): boolean {
    return this.times.has(normTime(t));
  }

  /** Что в тексте не покрыто словарём. */
  unknownIn(text: string): { names: string[]; dates: string[]; times: string[] } {
    return {
      names: [...new Set(capitalizedNames(text).filter((w) => !this.hasWord(w)))],
      dates: [...new Set(datesIn(text).filter((d) => !this.hasDate(d)))],
      times: [...new Set(timesIn(text).filter((t) => !this.hasTime(t)))],
    };
  }
}

/** Встречается ли в тексте хотя бы одно из ключевых слов (по основе). */
export function mentionsAny(text: string, keywords: readonly string[]): boolean {
  const ws = words(text);
  return keywords.some((k) => {
    const kws = words(k);
    if (kws.length === 0) return text.toLowerCase().includes(k.toLowerCase());
    // фраза из нескольких слов: все слова фразы должны встретиться
    return kws.every((kw) => ws.some((w) => sameStem(w, kw)));
  });
}
