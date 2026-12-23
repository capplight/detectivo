// Автопроверки сценария (МЕХАНИКА.md 6.6, пункты 1–8, и ПРОВЕРКА: 9 — карточки ИИ без разгадки).
// C0 — целостность ссылок. Детали содержат только id и числа, без текстов дела.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { CaseBundle } from './load.ts';
import { QUESTIONS, type Question, type Trigger } from './schema.ts';
import { recipientsOf, seatsFor, evidenceGivenBy, rolesOfSeat, materialSeats } from './layout.ts';
import { Vocabulary } from './morph.ts';
import { buildPrompt, COMMON_CAPITALIZED } from '../interrogate/prompt.ts';

export type CheckStatus = 'ok' | 'fail' | 'warn' | 'skip';
export interface CheckResult {
  code: string;
  title: string;
  status: CheckStatus;
  /** короткая сводка числами */
  summary: string;
  /** id и числа, без текстов */
  details: string[];
  /** слова из текста (только для --verbose у владельца) */
  words?: string[];
}

export interface CheckOptions {
  /** проверять наличие картинок (пункт 8); пока картинок нет, можно играть с заглушками */
  checkImages?: boolean;
}

/** День, с которого ключевые улики считаются «поздними» (МЕХАНИКА.md, раздел 2). */
export const LATE_DAY = 4;

export function keyEvidence(b: CaseBundle): Record<Question, string[]> {
  const out = Object.fromEntries(QUESTIONS.map((q) => [q, new Set<string>()])) as Record<Question, Set<string>>;
  for (const q of QUESTIONS) for (const id of b.secret.key_questions_evidence?.[q] ?? []) out[q].add(id);
  for (const [id, t] of Object.entries(b.secret.evidence_tags ?? {})) for (const q of t.is_key_for ?? []) out[q].add(id);
  return Object.fromEntries(QUESTIONS.map((q) => [q, [...out[q]]])) as Record<Question, string[]>;
}

/** Самый ранний день, когда улика может оказаться у группы (по плану или по запросу). */
export function earliestDays(b: CaseBundle): Map<string, number> {
  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const INF = 99;
  const givers = new Map<string, string[]>();
  for (const r of b.pub.requests) for (const e of evidenceGivenBy(r)) givers.set(e, [...(givers.get(e) ?? []), r.id]);
  const unlockers = new Map<string, string[]>();
  for (const c of b.pub.characters)
    for (const a of c.confessions) for (const u of a.unlocks) unlockers.set(u, [...(unlockers.get(u) ?? []), a.id]);

  const trig = (t: Trigger): number => {
    if (t.any_of?.length) return Math.min(...t.any_of.map(trig));
    let d = t.min_day ?? 1;
    for (const id of [...(t.shown ?? []), ...(t.shown_all ?? [])]) d = Math.max(d, ev(id));
    if (t.shown_any?.length) d = Math.max(d, Math.min(...t.shown_any.map(ev)));
    if (t.shown_verdict) d = Math.max(d, ev(t.shown_verdict) + 1);
    return d;
  };
  const confessionDay = (aid: string): number => {
    const owner = b.index.confessionOwner.get(aid);
    const ch = owner ? b.index.characters.get(owner) : undefined;
    const a = ch?.confessions.find((x) => x.id === aid);
    return a ? Math.max(ch!.from_day, trig(a.trigger)) : INF;
  };
  const req = (rid: string): number => {
    const r = b.index.requests.get(rid);
    if (!r) return INF;
    const c = r.available_if;
    let d = c.min_day ?? 1;
    for (const id of c.found ?? []) d = Math.max(d, ev(id));
    if (c.found_any?.length) d = Math.max(d, Math.min(...c.found_any.map(ev)));
    if (c.confession) d = Math.max(d, confessionDay(c.confession));
    const viaUnlock = Math.min(INF, ...(unlockers.get(rid) ?? []).map(confessionDay));
    d = Math.min(d, viaUnlock);
    d += r.delay_days;
    if (r.earliest_result_day) d = Math.max(d, r.earliest_result_day);
    return d;
  };
  function ev(id: string): number {
    if (memo.has(id)) return memo.get(id)!;
    if (visiting.has(id)) return INF;
    visiting.add(id);
    let d = INF;
    const e = b.index.evidence.get(id);
    if (e) {
      for (const r of e.release) if (r.day !== undefined) d = Math.min(d, r.day);
      for (const rid of new Set([...(givers.get(id) ?? []), ...(e.or_by_request ? [e.or_by_request] : [])])) d = Math.min(d, req(rid));
    } else if (b.index.fakes.has(id)) {
      d = 3; // фальшивки подбрасываются с 3-го дня
    }
    visiting.delete(id);
    memo.set(id, d);
    return d;
  }
  for (const e of b.pub.evidence) ev(e.id);
  return memo;
}

function c0(b: CaseBundle): CheckResult {
  const bad: string[] = [];
  const { index: ix, pub, secret } = b;
  const isItem = (id: string) => ix.evidence.has(id) || ix.fakes.has(id);
  const need = (cond: boolean, what: string) => {
    if (!cond) bad.push(what);
  };
  const days = pub.meta.days;
  for (const e of pub.evidence) {
    for (const r of e.release) {
      if (r.on_request) need(ix.requests.has(r.on_request), `${e.id}.release.on_request=${r.on_request}`);
      if (r.day) need(r.day <= days, `${e.id}.release.day=${r.day}`);
    }
    if (e.or_by_request) need(ix.requests.has(e.or_by_request), `${e.id}.or_by_request`);
  }
  const checkTrigger = (owner: string, t: Trigger) => {
    for (const id of [...(t.shown ?? []), ...(t.shown_any ?? []), ...(t.shown_all ?? [])]) need(isItem(id), `${owner}.trigger:${id}`);
    if (t.shown_verdict) need(isItem(t.shown_verdict), `${owner}.shown_verdict:${t.shown_verdict}`);
    for (const x of t.any_of ?? []) checkTrigger(owner, x);
  };
  for (const c of pub.characters) {
    for (const a of c.confessions) {
      checkTrigger(a.id, a.trigger);
      for (const u of a.unlocks) need(ix.factOwner.has(u) || ix.requests.has(u), `${a.id}.unlocks:${u}`);
    }
    for (const l of c.lies) if (l.until) need(ix.confessionOwner.has(l.until), `${l.id}.until:${l.until}`);
    for (const f of c.knows) if (f.locked) need(c.confessions.some((a) => a.unlocks.includes(f.id)), `${f.id}: locked без признания`);
  }
  for (const r of pub.requests) {
    const c = r.available_if;
    for (const id of [...(c.found ?? []), ...(c.found_any ?? [])]) need(isItem(id), `${r.id}.available_if:${id}`);
    if (c.confession) need(ix.confessionOwner.has(c.confession), `${r.id}.confession`);
    const gives = evidenceGivenBy(r).filter((g) => g !== 'auth_verdict');
    for (const g of gives) need(ix.evidence.has(g), `${r.id}.gives:${g}`);
    if (r.options && !Array.isArray(r.options)) for (const t of r.options.targets) need(ix.characters.has(t), `${r.id}.targets:${t}`);
  }
  for (const f of pub.mole.fakes) if (f.detected_by) need(ix.requests.has(f.detected_by), `${f.id}.detected_by`);
  for (const id of pub.mole.delay_targets ?? []) need(ix.requests.has(id), `mole.delay_targets:${id}`);
  const destroy = pub.mole.call_to_boss?.effect.destroy;
  if (destroy) need(ix.evidence.has(destroy), `mole.call_to_boss.destroy`);
  for (const k of Object.keys(pub.five_player_layout ?? {})) need(ix.evidence.has(k), `five_player_layout.${k}`);
  for (const d of pub.daily) need(d.day <= days, `daily.day=${d.day}`);
  for (const q of QUESTIONS) need((pub.hints[q] ?? []).length >= 3, `hints.${q}: уровней ${(pub.hints[q] ?? []).length}`);
  // разгадка
  const s = secret.solution;
  need(ix.characters.has(s.who), 'solution.who');
  need(pub.report_options.methods.some((m) => m.id === s.how), 'solution.how нет в report_options.methods');
  need(pub.report_options.motives.some((m) => m.id === s.why), 'solution.why нет в report_options.motives');
  if (s.when.option) need(pub.report_options.windows.some((m) => m.id === s.when.option), 'solution.when.option нет в windows');
  else need(pub.report_options.windows.length === 0, 'solution.when.option не задан');
  for (const [a, c] of s.true_links) need((isItem(a) || ix.characters.has(a)) && (isItem(c) || ix.characters.has(c)), `true_links ${a}-${c}`);
  for (const q of ['who', 'how'] as const) for (const id of s.key_evidence?.[q] ?? []) need(isItem(id), `key_evidence.${q}:${id}`);
  for (const v of secret.false_versions) {
    for (const id of [...v.supported_by, ...[v.refuted_by].flat()]) need(isItem(id), `${v.id}:${id}`);
  }
  for (const id of Object.keys(secret.evidence_tags ?? {})) need(isItem(id), `evidence_tags.${id}`);
  for (const q of QUESTIONS) for (const id of secret.key_questions_evidence?.[q] ?? []) need(isItem(id), `key_questions_evidence.${q}:${id}`);
  if (secret.mole_knows) need(secret.mole_knows.culprit === s.who, 'mole_knows.culprit не совпадает с solution.who');
  return { code: 'C0', title: 'Ссылки и структура', status: bad.length ? 'fail' : 'ok', summary: `ошибок ${bad.length}`, details: bad };
}

function c1(b: CaseBundle, early: Map<string, number>): CheckResult {
  const keys = keyEvidence(b);
  const bad: string[] = [];
  const parts: string[] = [];
  for (const q of QUESTIONS) {
    const list = keys[q];
    const late = list.filter((id) => (early.get(id) ?? 99) >= LATE_DAY && (early.get(id) ?? 99) < 99);
    parts.push(`${q}=${list.length}/поздних ${late.length}`);
    if (list.length < 2) bad.push(`${q}: улик ${list.length}`);
    if (late.length === 0) bad.push(`${q}: нет улики с дня ${LATE_DAY}`);
  }
  return { code: 'C1', title: 'Ключевые вопросы: ≥2 улики, одна не раньше 4-го дня', status: bad.length ? 'fail' : 'ok', summary: parts.join(' '), details: bad };
}

function c2(b: CaseBundle, early: Map<string, number>): CheckResult {
  const bad: string[] = [];
  const parts: string[] = [];
  for (const v of b.secret.false_versions) {
    const refs = [v.refuted_by].flat();
    const ok = refs.some((id) => {
      const d = early.get(id) ?? 99;
      return d >= 3 && d <= 6;
    });
    parts.push(`${v.id}→${refs.map((r) => `${r}(${early.get(r) ?? '?'})`).join(',')}`);
    if (!ok) bad.push(`${v.id}: опровержение не в днях 3–6`);
  }
  if (b.secret.false_versions.length < 2) bad.push(`ложных версий ${b.secret.false_versions.length}`);
  return { code: 'C2', title: '≥2 ложные версии, опровержение в днях 3–6', status: bad.length ? 'fail' : 'ok', summary: parts.join(' '), details: bad };
}

function c3(b: CaseBundle): CheckResult {
  const keys = keyEvidence(b);
  const all = [...new Set(QUESTIONS.flatMap((q) => keys[q]))].filter((id) => b.index.evidence.has(id));
  const bad: string[] = [];
  for (const n of b.pub.meta.players) {
    for (const id of all) {
      const rec = recipientsOf(b.index.evidence.get(id)!, n, b.pub);
      const targets = new Set(rec.map((r) => r.to));
      const hasFull = rec.some((r) => r.version === 'full');
      if (!(targets.has('group') || targets.size >= 2) || !hasFull) bad.push(`${id}@${n}: мест ${targets.size}`);
    }
  }
  return { code: 'C3', title: 'Ключевые улики выдаются ≥2 ролям', status: bad.length ? 'fail' : 'ok', summary: `ключевых ${all.length}, игроков ${b.pub.meta.players.join('/')}`, details: bad };
}

function c4(b: CaseBundle): CheckResult {
  const v = new Vocabulary();
  const g = b.pub.glossary;
  for (const s of [...g.people, ...g.places, ...g.objects, ...g.dates, ...g.times]) v.addText(s);
  for (const w of COMMON_CAPITALIZED) v.addWord(w);
  const bad: string[] = [];
  const wordsOut: string[] = [];
  let texts = 0;
  for (const c of b.pub.characters) {
    const items: [string, string][] = [
      ...c.knows.map((f) => [f.id, f.text] as [string, string]),
      ...c.lies.map((l) => [l.id, l.text] as [string, string]),
      ...c.confessions.map((a) => [a.id, a.text] as [string, string]),
    ];
    for (const [id, text] of items) {
      texts++;
      const u = v.unknownIn(text);
      const n = u.names.length + u.dates.length + u.times.length;
      if (n) {
        bad.push(`${id}: имён ${u.names.length}, дат ${u.dates.length}, времени ${u.times.length}`);
        wordsOut.push(`${id}: ${[...u.names, ...u.dates, ...u.times].join(', ')}`);
      }
    }
  }
  return { code: 'C4', title: 'Имена, места, даты из knows/lies/confessions есть в glossary', status: bad.length ? 'fail' : 'ok', summary: `текстов ${texts}, с пропусками ${bad.length}`, details: bad, words: wordsOut };
}

function c5(b: CaseBundle): CheckResult {
  const bad: string[] = [];
  const sens = b.pub.evidence.filter((e) => e.sensitive);
  const allKnows = b.pub.characters.flatMap((c) => c.knows);
  for (const e of sens) {
    if (e.release.some((r) => r.day !== undefined)) bad.push(`${e.id}: есть плановая выдача`);
    const re = new RegExp(`\\b${e.id}\\b`);
    for (const f of allKnows) if (re.test(f.text)) bad.push(`${e.id}: упомянута в ${f.id}`);
  }
  return { code: 'C5', title: 'sensitive только через признания и запросы', status: bad.length ? 'fail' : 'ok', summary: `sensitive ${sens.length}`, details: bad };
}

function c6(b: CaseBundle): CheckResult {
  const bad: string[] = [];
  for (const f of b.pub.mole.fakes) {
    if (!f.flaw) bad.push(`${f.id}: нет flaw`);
    if (!f.detected_by || !b.index.requests.has(f.detected_by)) bad.push(`${f.id}: нет запроса-разоблачения`);
  }
  const perSeat: string[] = [];
  for (const n of b.pub.meta.players) {
    const seats = seatsFor(n, b.pub);
    for (const s of seats) {
      const roles = rolesOfSeat(s, seats);
      const cnt = b.pub.mole.fakes.filter((f) => f.looks_like_role === 'any' || (f.available_to ?? [f.looks_like_role]).some((r) => roles.includes(r))).length;
      if (cnt < 2) bad.push(`${s}@${n}: фальшивок ${cnt}`);
      perSeat.push(`${s}@${n}=${cnt}`);
    }
  }
  return { code: 'C6', title: 'У фальшивок есть изъян и разоблачающий запрос', status: bad.length ? 'fail' : 'ok', summary: `фальшивок ${b.pub.mole.fakes.length}; по местам ${perSeat.join(" ")}`, details: bad };
}

/** Сколько плановых материалов получает каждое место в каждый день (с общими). */
export function dailyLoad(b: CaseBundle, players: number): Record<string, number[]> {
  const seats = materialSeats(seatsFor(players, b.pub), b.pub);
  const lastDay = b.pub.meta.days - 1;
  const out: Record<string, number[]> = Object.fromEntries(seats.map((s) => [s, Array(lastDay).fill(0)]));
  for (const e of b.pub.evidence) {
    const rec = recipientsOf(e, players, b.pub);
    for (let d = 1; d <= lastDay; d++) {
      const today = rec.filter((r) => r.day === d);
      if (!today.length) continue;
      const got = new Set<string>();
      for (const r of today) {
        if (r.to === 'group') seats.forEach((s) => got.add(s));
        else got.add(r.to);
      }
      for (const s of got) out[s][d - 1]++;
    }
  }
  return out;
}

function c7(b: CaseBundle): CheckResult {
  const bad: string[] = [];
  const details: string[] = [];
  for (const n of b.pub.meta.players) {
    const load = dailyLoad(b, n);
    for (const [seat, arr] of Object.entries(load)) {
      details.push(`${n}:${seat}=${arr.join('/')}`);
      arr.forEach((c, i) => {
        if (c === 0) bad.push(`${n}:${seat}: день ${i + 1} пустой`);
      });
    }
  }
  return { code: 'C7', title: 'Каждый день 1–6 каждая роль получает материал', status: bad.length ? 'fail' : 'ok', summary: details.join(' '), details: bad };
}

/** Фрагменты выдачи и их файлы (release[].file у version: fragment). Указанный, но отсутствующий файл — ошибка. */
export function fragmentFiles(b: CaseBundle): { evidence: string; to: string; file?: string }[] {
  const out: { evidence: string; to: string; file?: string }[] = [];
  for (const e of b.pub.evidence) for (const r of e.release) if (r.version === 'fragment') out.push({ evidence: e.id, to: r.to, file: r.file });
  return out;
}

function c8(b: CaseBundle, opts: CheckOptions): CheckResult {
  const bad: string[] = [];
  const has = (f: string) => existsSync(join(b.baseDir, f));
  if (!b.pub.meta.content_notes.trim()) bad.push('нет content_notes');
  const docs = [...b.pub.evidence.map((e) => [e.id, e.file] as const), ...b.pub.mole.fakes.map((f) => [f.id, f.file] as const)];
  let docsMissing = 0;
  for (const [id, f] of docs) if (f && /\.(md|txt|pdf)$/i.test(f) && !has(f)) {
    docsMissing++;
    bad.push(`${id}: нет документа`);
  }
  const images: [string, string][] = [];
  for (const e of b.pub.evidence) {
    if (e.file && !/\.(md|txt|pdf)$/i.test(e.file)) images.push([e.id, e.file]);
    for (const i of e.images ?? []) images.push([e.id, i]);
  }
  for (const c of b.pub.characters) if (c.photo) images.push([c.id, c.photo]);
  for (const r of b.secret.reveal) if (r.image) images.push([`reveal${r.part}`, r.image]);
  for (const f of b.pub.mole.fakes) if (f.file && !/\.(md|txt|pdf)$/i.test(f.file)) images.push([f.id, f.file]);
  const missingImg = images.filter(([, f]) => !has(f));
  const frags = fragmentFiles(b);
  const fragMissing = frags.filter((f) => !f.file || !has(f.file)).length;
  for (const f of frags) if (f.file && !has(f.file)) bad.push(`${f.evidence}→${f.to}: нет файла фрагмента`);
  const summary = `документов ${docs.length} (нет ${docsMissing}), картинок ${images.length} (нет ${missingImg.length}), фрагментов ${frags.length} (без файла ${fragMissing})`;
  if (opts.checkImages) for (const [id] of missingImg) bad.push(`${id}: нет картинки`);
  const status: CheckStatus = bad.length ? 'fail' : (!opts.checkImages && missingImg.length) || fragMissing ? 'warn' : 'ok';
  return { code: 'C8', title: 'content_notes и файлы на месте', status, summary, details: bad };
}

/** Слова, которых не должно быть в промпте ИИ (из ПРОВЕРКА.md, проверка 9). */
export const FORBIDDEN_IN_PROMPT = ['истина', 'solution', 'culprit', 'true_links', 'mole', 'разгадк'];

function c9(b: CaseBundle): CheckResult {
  const bad: string[] = [];
  const s = b.secret.solution;
  const ids = [...b.secret.false_versions.map((v) => v.id), s.how, s.why, ...(s.when.option ? [s.when.option] : [])];
  const secretTexts = [
    ...b.secret.timeline_truth.map((t) => t.event),
    ...b.secret.reveal.flatMap((r) => r.text.split(/(?<=[.!?])\s+/)),
    ...b.secret.false_versions.map((v) => v.text),
    ...(b.secret.mole_knows?.dangerous_early ? [b.secret.mole_knows.dangerous_early] : []),
  ].filter((t) => t.trim().length >= 40);
  const allFacts = new Set(b.pub.characters.flatMap((c) => c.knows.map((f) => f.id)));
  for (const c of b.pub.characters) {
    const p = buildPrompt(b.pub, c.id, { day: b.pub.meta.days, unlockedFacts: allFacts, firedConfessions: new Set(), allConditional: true });
    const text = p.fullText;
    const low = text.toLowerCase();
    for (const w of FORBIDDEN_IN_PROMPT) if (low.includes(w)) bad.push(`${c.id}: слово-маркер`);
    for (const id of ids) if (new RegExp(`(?<![A-Za-z0-9])${id}(?![0-9])`).test(text)) bad.push(`${c.id}: id ${id}`);
    for (const t of secretTexts) if (text.includes(t.trim())) bad.push(`${c.id}: текст из разгадки`);
    for (const a of c.confessions) if (a.text.length >= 40 && text.includes(a.text)) bad.push(`${c.id}: текст признания ${a.id}`);
  }
  return { code: 'C9', title: 'Карточки для ИИ не содержат разгадки', status: bad.length ? 'fail' : 'ok', summary: `персонажей ${b.pub.characters.length}, текстов разгадки ${secretTexts.length}`, details: bad };
}

export function runChecks(b: CaseBundle, opts: CheckOptions = {}): CheckResult[] {
  const early = earliestDays(b);
  return [c0(b), c1(b, early), c2(b, early), c3(b), c4(b), c5(b), c6(b), c7(b), c8(b, opts), c9(b)];
}

export function checksPassed(results: CheckResult[]): boolean {
  return results.every((r) => r.status !== 'fail');
}

export class CaseRejectedError extends Error {
  readonly results: CheckResult[];
  constructor(results: CheckResult[]) {
    const failed = results.filter((r) => r.status === 'fail');
    super('Сценарий не принят: ' + failed.map((r) => `${r.code} ${r.title}: ${r.details.slice(0, 5).join('; ')}`).join(' | '));
    this.name = 'CaseRejectedError';
    this.results = results;
  }
}

/** Загрузить и проверить: бросает CaseRejectedError со списком, что поправить. */
export function assertCaseValid(b: CaseBundle, opts: CheckOptions = {}): CheckResult[] {
  const res = runChecks(b, opts);
  if (!checksPassed(res)) throw new CaseRejectedError(res);
  return res;
}
