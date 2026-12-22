// Очки и раскрытие (МЕХАНИКА.md 4.5).
import type { CaseBundle } from '../case/load.ts';
import { QUESTIONS, type Question } from '../case/schema.ts';
import { fillPlaceholders } from '../case/docs.ts';
import type { Game, GameEvent, Scores, Answers } from './types.ts';

export const POINTS = {
  answer: 20,
  keyEvidence: 10,
  link: 3,
  linksMax: 15,
  hint: -10,
  falseSuspension: -15,
  personalAnswer: 5,
  fakeDetected: 10,
  moleWrongWho: 40,
  moleNotNamed: 30,
  moleFakeUndetected: 10,
} as const;

export const RANKS: [number, string][] = [
  [110, 'Дело раскрыто образцово'],
  [80, 'Дело раскрыто'],
  [50, 'Дело раскрыто частично'],
  [Number.NEGATIVE_INFINITY, 'Дело ушло в архив'],
];

export function correctAnswers(g: Game, b: CaseBundle, a: Answers): Record<Question, boolean> {
  const s = b.secret.solution;
  return {
    who: a.who === s.who,
    how: a.how === s.how,
    when: s.when.option ? a.when === s.when.option : a.when === `${s.when.from}-${s.when.to}`,
    why: a.why === s.why,
    mole: g.moleUserId ? a.mole === g.moleUserId : a.mole === 'none',
  };
}

export function computeScores(g: Game, b: CaseBundle): Scores {
  const acc = g.group.accusation;
  const correct: Record<Question, boolean> = acc
    ? correctAnswers(g, b, acc.answers)
    : (Object.fromEntries(QUESTIONS.map((q) => [q, false])) as Record<Question, boolean>);
  const answers = QUESTIONS.filter((q) => correct[q]).length * POINTS.answer;
  const keyOf = (q: 'who' | 'how') => b.secret.solution.key_evidence?.[q] ?? b.secret.key_questions_evidence?.[q] ?? [];
  let key = 0;
  for (const q of ['who', 'how'] as const) {
    const k = acc?.key[q];
    if (k && keyOf(q).includes(k)) key += POINTS.keyEvidence;
  }
  const truth = b.secret.solution.true_links;
  const matched = g.board.links.filter((l) => truth.some(([a, c]) => (a === l.a && c === l.b) || (a === l.b && c === l.a))).length;
  const links = Math.min(POINTS.linksMax, matched * POINTS.link);
  const hints = g.hints.filter((h) => !h.auto).length * POINTS.hint;
  const falseSuspension = g.suspension.result && !g.suspension.result.correct ? POINTS.falseSuspension : 0;
  const group = { total: answers + key + links + hints + falseSuspension, answers, key, links, hints, falseSuspension, correct };

  const detected = new Set(g.verdicts.filter((v) => v.isFake).map((v) => v.docId));
  const personal: Scores['personal'] = {};
  for (const p of g.players) {
    const a = g.accusations[p.userId];
    const pa = a ? QUESTIONS.filter((q) => correctAnswers(g, b, a.answers)[q]).length * POINTS.personalAnswer : 0;
    // за раскрытую фальшивку получает тот, кто заказал проверку
    const fakes = g.verdicts.filter((v) => v.isFake && v.byUserId === p.userId && g.mole.planted.some((x) => x.fakeId === v.docId)).length * POINTS.fakeDetected;
    let mole = 0;
    if (p.userId === g.moleUserId) {
      if (!correct.who) mole += POINTS.moleWrongWho;
      const caught = g.suspension.result?.correct === true;
      if (!caught) {
        if (!correct.mole) mole += POINTS.moleNotNamed;
        mole += g.mole.planted.filter((x) => !detected.has(x.fakeId)).length * POINTS.moleFakeUndetected;
      }
    }
    personal[p.userId] = { total: pa + fakes + mole, answers: pa, fakesDetected: fakes, mole };
  }
  const rank = RANKS.find(([min]) => group.total >= min)![1];
  const best = Object.entries(personal).sort((x, y) => y[1].total - x[1].total)[0]?.[0] ?? null;
  return { group, personal, rank, best };
}

/** Тексты раскрытия по частям с паузой; плейсхолдеры: {{крот_или_нет}}, {{журнал_крота}}, {{очки}}. */
export function renderReveal(g: Game, b: CaseBundle): GameEvent[] {
  const name = (uid: string | null) => g.players.find((p) => p.userId === uid)?.name ?? '';
  const mole = g.moleUserId ? `Крот был среди вас. Это ${name(g.moleUserId)}.` : 'Крота не было.';
  const log = g.mole.log
    .map((x) => {
      if (x.action === 'plant') return `День ${x.day}: подброшен материал ${b.index.fakes.get(x.ref)?.title ?? x.ref}.`;
      if (x.action === 'delay') return `День ${x.day}: затянута экспертиза «${b.index.requests.get(x.ref)?.title ?? x.ref}».`;
      return `День ${x.day}: звонок заказчику.`;
    })
    .join('\n') || (g.moleUserId ? 'Крот ничего не успел сделать.' : '');
  const s = g.scores!;
  const scoreText = [
    `Группа: ${s.group.total} (${s.rank}).`,
    ...g.players.map((p) => `${p.name}: ${s.personal[p.userId]?.total ?? 0}`),
    s.best ? `Лучший сыщик: ${name(s.best)}.` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const vars = { 'крот_или_нет': mole, 'журнал_крота': log, 'очки': scoreText };
  const parts = [...b.secret.reveal].sort((a, c) => a.part - c.part);
  const out: GameEvent[] = parts.map((r) => ({ type: 'reveal' as const, part: r.part, text: fillPlaceholders(r.text, vars), image: r.image, pauseSec: 12 }));
  const all = parts.map((r) => r.text).join('\n');
  // если сценарист не поставил плейсхолдеры, крот и очки всё равно объявляются
  if (!all.includes('{{крот_или_нет}}')) out.push({ type: 'reveal', part: 100, text: [mole, log].filter(Boolean).join('\n'), pauseSec: 12 });
  if (!all.includes('{{очки}}')) out.push({ type: 'reveal', part: 101, text: scoreText, pauseSec: 12 });
  return out;
}
