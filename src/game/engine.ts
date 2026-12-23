// Правила партии как чистые функции: (состояние, сценарий, действие, «сейчас») -> новое состояние + события.
// Входное состояние не меняется. Время всегда передаётся снаружи (now, мс).
import type { CaseBundle } from '../case/load.ts';
import { QUESTIONS, type Question, type Trigger, type CaseRequest, type Evidence } from '../case/schema.ts';
import { seatsFor, recipientsOf, seatForRequest, rolesOfSeat, evidenceGivenBy, type Seat, type Target, type Recipient } from '../case/layout.ts';
import { calendarDate, fillPlaceholders } from '../case/docs.ts';
import { rng, shuffle, numberFrom } from './rng.ts';
import {
  GameError,
  type Game,
  type GameEvent,
  type Result,
  type Player,
  type Delivery,
  type Order,
  type Answers,
  type HistoryItem,
  type AnswerSource,
} from './types.ts';
import { computeScores, renderReveal, correctAnswers } from './score.ts';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const RULES = {
  tokensPerDay: 3,
  tokensMax: 5,
  questionsPerPlayer: 2,
  questionsShared: 4,
  hintsPaid: 3,
  suspendFromDay: 4,
  falseSuspensionTokenLoss: 2,
  plantFromDay: 3,
  plantsMax: 2,
  maxQuestionChars: 300,
  maxLinkLabel: 40,
  theoriesKept: 3,
  /** потолок расхода ИИ за партию, $ */
  costCapUsd: 2.5,
} as const;

// ───────────────────────── служебное ─────────────────────────

function clone(g: Game): Game {
  return structuredClone(g);
}
function nextId(g: Game, prefix: string): string {
  g.seq += 1;
  return `${prefix}${g.seq}`;
}
function player(g: Game, userId: string): Player {
  const p = g.players.find((x) => x.userId === userId);
  if (!p) throw new GameError('not_in_game');
  return p;
}
function activePlayer(g: Game, userId: string): Player {
  const p = player(g, userId);
  if (p.status !== 'active') throw new GameError('not_active');
  return p;
}
function activePlayers(g: Game): Player[] {
  return g.players.filter((p) => p.status === 'active');
}
function touch(g: Game, userId: string | null, now: number): void {
  g.lastActionAt = Math.max(g.lastActionAt, now);
  if (userId) {
    const p = g.players.find((x) => x.userId === userId);
    if (p) p.lastSeenAt = Math.max(p.lastSeenAt, now);
  }
}
function requireRunning(g: Game): void {
  if (g.status !== 'running' && g.status !== 'accusation') throw new GameError('not_running');
}
/** Сколько игроков считать для раскладки материалов: в одиночном режиме — как при 4. */
function layoutPlayers(g: Game): number {
  return g.solo ? SOLO_LAYOUT : g.players.filter((p) => p.seat).length;
}
export const SOLO_LAYOUT = 4;
export function seatsOf(g: Game, b: CaseBundle): Seat[] {
  return seatsFor(layoutPlayers(g), b.pub);
}
/** Держит ли игрок место (в одиночном режиме — все места). */
export function hasSeat(p: Player, seat: Seat | 'group'): boolean {
  return p.seat === seat || !!p.seats?.includes(seat as Seat);
}
export function seatsOfPlayer(p: Player): Seat[] {
  return p.seats ?? (p.seat ? [p.seat] : []);
}
export function holder(g: Game, seat: Seat): Player | undefined {
  return g.players.find((p) => hasSeat(p, seat) && p.status === 'active');
}

/** Кто сейчас действует за следователя: он сам или, если пропал больше суток, последний заходивший. */
export function investigatorId(g: Game, now: number): string | null {
  const inv = holder(g, 'investigator');
  if (inv && now - inv.lastSeenAt <= g.dayMs) return inv.userId;
  const act = activePlayers(g).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  return act[0]?.userId ?? inv?.userId ?? null;
}
/** Следователь (вернувшийся сразу получает права обратно) или его временный заместитель. */
export function isInvestigator(g: Game, userId: string, now: number): boolean {
  return holder(g, 'investigator')?.userId === userId || investigatorId(g, now) === userId;
}
function requireInvestigator(g: Game, userId: string, now: number): void {
  activePlayer(g, userId);
  if (!isInvestigator(g, userId, now)) throw new GameError('investigator_only');
}

export function dayAt(g: Game, now: number): number {
  if (g.startAt === undefined) return 0;
  return Math.max(1, Math.min(g.days, 1 + Math.floor((now - g.startAt) / g.dayMs)));
}
export function dayStart(g: Game, day: number): number {
  return (g.startAt ?? 0) + (day - 1) * g.dayMs;
}

// ───────────────────────── создание и сбор ─────────────────────────

export interface CreateInput {
  id: string;
  chatId: string;
  ownerId: string;
  seed: string;
  now: number;
  /** длина дня: по умолчанию сутки; для тестовой партии за вечер — например 30 минут */
  dayMs?: number;
  /** одиночный режим */
  solo?: boolean;
}

export function createGame(b: CaseBundle, input: CreateInput): Result {
  const g: Game = {
    ...(input.solo ? { solo: true } : {}),
    v: 1,
    id: input.id,
    chatId: input.chatId,
    ownerId: input.ownerId,
    caseId: b.pub.meta.id,
    caseVersion: b.pub.meta.version,
    seed: input.seed,
    status: 'lobby',
    createdAt: input.now,
    dayMs: input.dayMs ?? DAY_MS,
    day: 0,
    days: b.pub.meta.days,
    players: [],
    moleUserId: null,
    deliveries: [],
    held: [],
    found: [],
    destroyed: [],
    orders: [],
    verdicts: [],
    tokens: 0,
    questions: { day: 0, personal: {}, shared: 0 },
    specials: { usedOnce: [] },
    hints: [],
    interrogations: {},
    fired: [],
    unlocked: [],
    mole: { planted: [], delayed: [], callUsed: false, disabled: false, log: [] },
    suspension: { used: false },
    board: { links: [], timeline: [], theories: [] },
    accusations: {},
    group: { attempts: 0, accepted: false },
    cost: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 0, capped: false, alerted: false },
    lastActionAt: input.now,
    seq: 0,
  };
  const notes = b.pub.meta.content_notes.trim();
  return { game: g, events: [{ type: 'group', key: 'content_warning', data: { contentNotes: notes || undefined } }] };
}

/** Игрок нажал «Понятно, вступаю» в личке. */
export function joinGame(g0: Game, b: CaseBundle, input: { userId: string; name: string; now: number }): Result {
  const g = clone(g0);
  if (g.status !== 'lobby') throw new GameError('already_started');
  if (g.players.some((p) => p.userId === input.userId)) throw new GameError('already_joined');
  const max = g.solo ? 1 : Math.max(...b.pub.meta.players);
  if (g.players.length >= max) throw new GameError('full');
  g.players.push({ userId: input.userId, name: input.name, seat: null, status: 'active', consentAt: input.now, lastSeenAt: input.now });
  touch(g, input.userId, input.now);
  return { game: g, events: [{ type: 'group', key: 'player_joined', data: { name: input.name, count: g.players.length } }] };
}

/** /begin: жребий ролей и крота, выдача дня 1. Начало дня 1 = now. */
export function beginGame(g0: Game, b: CaseBundle, input: { userId: string; now: number }): Result {
  const g = clone(g0);
  if (g.status !== 'lobby') throw new GameError('already_started');
  if (input.userId !== g.ownerId) throw new GameError('owner_only');
  const n = g.players.length;
  if (g.solo) {
    if (n !== 1) throw new GameError('bad_player_count', `игроков ${n}, одиночное дело ведёт один человек`);
    const p = g.players[0];
    p.seats = seatsFor(SOLO_LAYOUT, b.pub);
    p.seat = 'investigator';
    g.moleUserId = null;
  } else {
    if (!b.pub.meta.players.includes(n)) throw new GameError('bad_player_count', `игроков ${n}, сценарий рассчитан на ${b.pub.meta.players.join('/')}`);
    const seats = seatsFor(n, b.pub);
    const order = shuffle(g.players.map((p) => p.userId), rng(g.seed + ':roles'));
    order.forEach((uid, i) => {
      player(g, uid).seat = seats[i];
    });
    const r = rng(g.seed + ':mole');
    const hasMole = r() < b.pub.meta.mole_probability;
    g.moleUserId = hasMole ? order[Math.floor(r() * n)] : null;
  }
  g.status = 'running';
  g.startAt = input.now;
  g.day = 1;
  g.tokens = RULES.tokensPerDay;
  g.questions = { day: 1, personal: {}, shared: 0 };
  touch(g, input.userId, input.now);
  const events: GameEvent[] = [];
  for (const p of g.players) {
    events.push({ type: 'private', userId: p.userId, key: 'role', data: { seat: p.seat, seats: p.seats, solo: !!g.solo, moleProbability: b.pub.meta.mole_probability } });
  }
  if (g.moleUserId) {
    const mp = player(g, g.moleUserId);
    const mk = b.secret.mole_knows;
    events.push({
      type: 'private',
      userId: g.moleUserId,
      key: 'mole_briefing',
      data: {
        culprit: mk?.culprit ?? b.secret.solution.who,
        culpritName: b.index.characters.get(mk?.culprit ?? b.secret.solution.who)?.name,
        dangerousEvidence: mk?.dangerous_evidence,
        dangerousDay: mk?.dangerous_day,
        fakes: availableFakes(g, b, mp.seat!),
        delayTargets: b.pub.mole.delay_targets ?? [],
      },
    });
  }
  startDay(g, b, input.now, events);
  return { game: g, events };
}

/** /leave или «отпустить игрока»: материалы игрока раскрываются группе. */
export function leaveGame(g0: Game, b: CaseBundle, input: { userId: string; now: number }): Result {
  const g = clone(g0);
  const p = player(g, input.userId);
  const events: GameEvent[] = [];
  if (g.status === 'lobby') {
    g.players = g.players.filter((x) => x.userId !== input.userId);
    return { game: g, events: [{ type: 'group', key: 'player_left_lobby', data: { name: p.name } }] };
  }
  p.status = 'left';
  shareSeatWithGroup(g, b, p, input.now, events);
  events.unshift({ type: 'group', key: 'player_left', data: { name: p.name } });
  return { game: g, events };
}

/** Следователь отпускает игрока, которого нет больше двух игровых суток. */
export function releasePlayer(g0: Game, b: CaseBundle, input: { userId: string; targetUserId: string; now: number }): Result {
  const g = clone(g0);
  requireRunning(g);
  if (input.userId !== g.ownerId) requireInvestigator(g, input.userId, input.now);
  const t = activePlayer(g, input.targetUserId);
  if (input.now - t.lastSeenAt < 2 * g.dayMs) throw new GameError('player_not_missing');
  t.status = 'observer';
  const events: GameEvent[] = [{ type: 'group', key: 'player_released', data: { name: t.name } }];
  shareSeatWithGroup(g, b, t, input.now, events);
  touch(g, input.userId, input.now);
  return { game: g, events };
}

function shareSeatWithGroup(g: Game, b: CaseBundle, p: Player, now: number, events: GameEvent[]): void {
  if (!p.seat) return;
  const mine = g.deliveries.filter((d) => d.to === p.seat);
  for (const d of mine) pushDelivery(g, b, { ...d, to: 'group', via: 'archive' }, now, events, true);
  // отложенные материалы игрока тоже уходят группе
  for (const h of g.held.filter((x) => x.to === p.seat)) h.to = 'group';
}

// ───────────────────────── время и выдача ─────────────────────────

/** Сдвинуть партию к моменту now: выдать всё, что наступило. Вызывается cron-ом и перед каждым действием. */
export function tick(g0: Game, b: CaseBundle, now: number): Result {
  const g = clone(g0);
  const events: GameEvent[] = [];
  if (g.status !== 'running' && g.status !== 'accusation') return { game: g, events };
  const target = dayAt(g, now);
  while (g.day < target) {
    const prev = g.day;
    const hook = b.pub.daily.find((d) => d.day === prev)?.hook;
    if (hook) events.push({ type: 'group', key: 'hook', text: fillPlaceholders(hook, { N: g.report ? String(g.report.closed) : '—' }), data: { day: prev } });
    if (g.lastActionAt < dayStart(g, prev)) autoHint(g, b, prev, events);
    g.day = prev + 1;
    g.tokens = Math.min(RULES.tokensMax, g.tokens + RULES.tokensPerDay);
    g.questions = { day: g.day, personal: {}, shared: 0 };
    startDay(g, b, dayStart(g, g.day), events);
  }
  return { game: g, events };
}

function startDay(g: Game, b: CaseBundle, at: number, events: GameEvent[]): void {
  const d = g.day;
  const daily = b.pub.daily.find((x) => x.day === d);
  events.push({
    type: 'group',
    key: 'day_start',
    text: daily?.group_text,
    data: { day: d, days: g.days, tokens: g.tokens, voice: daily?.voice_intro },
  });
  // 1. отложенные (ложное отстранение)
  const due = g.held.filter((h) => h.releaseDay <= d);
  g.held = g.held.filter((h) => h.releaseDay > d);
  for (const h of due) {
    const { releaseDay, ...rest } = h;
    void releaseDay;
    pushDelivery(g, b, { ...rest, day: d }, at, events, true);
  }
  // 2. плановая выдача
  const n = layoutPlayers(g);
  const shifted = new Set(b.pub.mole.delay_shifts_release ? g.mole.delayed.map((x) => x.requestId) : []);
  for (const e of b.pub.evidence) {
    if (g.destroyed.includes(e.id)) continue;
    const shift = e.or_by_request && shifted.has(e.or_by_request) ? 1 : 0;
    for (const r of recipientsOf(e, n, b.pub)) {
      if (r.day === undefined) continue;
      if (Math.min(r.day + shift, g.days) !== d) continue;
      deliverEvidence(g, b, e, r, { via: 'plan' }, at, events);
    }
  }
  // 3. ответы на запросы
  for (const o of g.orders) if (o.status === 'pending' && o.dueDay <= d) fulfill(g, b, o, at, events);
  if (d === g.days) {
    g.status = 'accusation';
    events.push({ type: 'group', key: 'accusation_open', data: { day: d } });
  }
}

function alreadyHas(g: Game, item: string, to: Target, version?: Delivery['version']): boolean {
  // одиночное дело: все места у одного игрока, второй экземпляр нужен, только если раньше был отрывок
  if (g.solo) return g.deliveries.some((x) => x.item === item && (x.version === 'full' || version !== 'full'));
  return g.deliveries.some((x) => x.item === item && (x.to === 'group' || x.to === to));
}

function deliverEvidence(
  g: Game,
  b: CaseBundle,
  e: Evidence,
  r: Recipient,
  extra: { via: Delivery['via']; order?: Order },
  at: number,
  events: GameEvent[],
): void {
  if (alreadyHas(g, e.id, r.to, r.version)) return;
  const { variant, vars } = dynamicFor(g, b, e, extra.order);
  pushDelivery(
    g,
    b,
    {
      item: e.id,
      to: r.to,
      version: r.version,
      part: r.part,
      file: r.version === 'fragment' ? r.file : undefined,
      day: g.day,
      via: extra.via,
      requestId: extra.order?.requestId,
      orderId: extra.order?.id,
      option: r.option,
      variant,
      vars,
    },
    at,
    events,
  );
}

/**
 * Положить материал в папку места (или группе). Если игрок места отстранён по ошибке — отложить.
 * Если место ничьё (игрок вышел) — материал уходит группе. Если крот отстранён верно — копия следователю.
 */
function pushDelivery(
  g: Game,
  b: CaseBundle,
  d: Omit<Delivery, 'id' | 'at' | 'openedBy' | 'forwarded'> & Partial<Pick<Delivery, 'id' | 'at' | 'openedBy' | 'forwarded'>>,
  at: number,
  events: GameEvent[],
  force = false,
): Delivery | null {
  let to = d.to;
  if (to !== 'group') {
    const h = holder(g, to);
    if (!h) to = 'group';
    else if (h.holdUntilDay !== undefined && h.holdUntilDay >= g.day && d.via !== 'archive') {
      const { id, at: a, openedBy, forwarded, ...rest } = d;
      void id, a, openedBy, forwarded;
      g.held.push({ ...rest, releaseDay: h.holdUntilDay + 1 });
      return null;
    }
  }
  if (!force && alreadyHas(g, d.item, to, d.version)) return null;
  const del: Delivery = { ...d, id: nextId(g, 'D'), to, at, openedBy: [], forwarded: false };
  g.deliveries.push(del);
  if (!g.found.includes(d.item)) g.found.push(d.item);
  events.push({ type: 'delivery', delivery: del, userIds: recipientsUserIds(g, to) });
  // верно отстранённый крот: его новые материалы дублируются следователю
  if (to !== 'group' && g.mole.disabled && g.moleUserId && holder(g, to)?.userId === g.moleUserId && to !== 'investigator' && d.via !== 'copy') {
    const inv = holder(g, 'investigator');
    if (inv) {
      const copy: Delivery = { ...del, id: nextId(g, 'D'), to: 'investigator', via: 'copy' };
      g.deliveries.push(copy);
      events.push({ type: 'delivery', delivery: copy, userIds: [inv.userId] });
    }
  }
  void b;
  return del;
}

function recipientsUserIds(g: Game, to: Target): string[] {
  if (to === 'group') return activePlayers(g).map((p) => p.userId);
  const h = holder(g, to);
  return h ? [h.userId] : [];
}

/** Вариант динамического документа и подстановки {{...}}. */
function dynamicFor(g: Game, b: CaseBundle, e: Evidence, order?: Order): { variant?: string; vars: Record<string, string> } {
  const vars: Record<string, string> = {};
  const date = calendarDate(b.pub.meta.case_calendar?.day1, g.day);
  if (date) vars['дата_выдачи'] = date;
  vars['номер'] = String(numberFrom(`${g.seed}:${e.id}`, 1000, 9999));
  if (!e.dynamic) return { vars };
  const req = order ? b.index.requests.get(order.requestId) : undefined;
  if (req?.options && !Array.isArray(req.options)) {
    // сравнение с выбранными лицами (например, ДНК): вариант А — среди выбранных есть виновный
    const targets = order?.targets ?? [];
    const name = (id: string) => b.index.characters.get(id)?.name ?? id;
    const hit = targets.includes(b.secret.solution.who);
    vars['выбранные_лица'] = targets.map(name).join(', ');
    vars['остальные'] = targets.filter((t) => t !== b.secret.solution.who).map(name).join(', ') || '—';
    return { variant: hit ? 'А' : 'Б', vars };
  }
  // служебная проверка: А — крот был и действовал, Б — был, но ничего не сделал, В — крота не было
  const log = g.mole.log.filter((x) => x.action !== 'call');
  const variant = !g.moleUserId ? 'В' : log.length ? 'А' : 'Б';
  const days = [...new Set(log.map((x) => x.day))].sort((a, c) => a - c);
  vars['дни'] = days.join(', ');
  vars['дни_подброса'] = [...new Set(g.mole.planted.map((p) => p.day))].join(', ') || '—';
  vars['число_фальшивок'] = String(g.mole.planted.length);
  const del = g.mole.delayed[0];
  vars['день_задержки'] = del ? String(del.day) : '—';
  vars['название_экспертизы'] = del ? b.index.requests.get(del.requestId)?.title ?? del.requestId : '—';
  const audit = b.pub.mole.internal_audit_text;
  if (audit) vars['текст_проверки'] = fillPlaceholders(variant === 'А' ? audit.with_mole : audit.without_mole, vars);
  return { variant, vars };
}

// ───────────────────────── папка ─────────────────────────

export function openDelivery(g0: Game, input: { userId: string; deliveryId: string; now: number }): Result {
  const g = clone(g0);
  const d = g.deliveries.find((x) => x.id === input.deliveryId);
  if (!d) throw new GameError('no_delivery');
  if (!d.openedBy.includes(input.userId)) d.openedBy.push(input.userId);
  touch(g, input.userId, input.now);
  return { game: g, events: [] };
}

/** «Переслать оригинал в группу». */
export function forwardOriginal(g0: Game, input: { userId: string; deliveryId: string; now: number }): Result {
  const g = clone(g0);
  const p = activePlayer(g, input.userId);
  const d = g.deliveries.find((x) => x.id === input.deliveryId);
  if (!d) throw new GameError('no_delivery');
  if (!hasSeat(p, d.to) && !(d.to === 'investigator' && d.via === 'copy' && p.seat === 'investigator')) throw new GameError('not_your_material');
  d.forwarded = true;
  touch(g, input.userId, input.now);
  return { game: g, events: [{ type: 'group', key: 'forwarded', data: { deliveryId: d.id, item: d.item, by: p.name } }] };
}

/** «Копия из архива»: открыть группе материалы игрока, не открытые им больше суток. 1 жетон. */
export function archiveCopy(g0: Game, b: CaseBundle, input: { userId: string; targetUserId: string; now: number }): Result {
  const g = clone(g0);
  requireRunning(g);
  requireInvestigator(g, input.userId, input.now);
  const t = player(g, input.targetUserId);
  const stale = g.deliveries.filter((d) => d.to !== 'group' && hasSeat(t, d.to) && !d.openedBy.includes(t.userId) && input.now - d.at >= g.dayMs);
  if (!stale.length) throw new GameError('nothing_to_copy');
  if (g.tokens < 1) throw new GameError('no_tokens');
  g.tokens -= 1;
  const events: GameEvent[] = [];
  for (const d of stale) pushDelivery(g, b, { ...d, to: 'group', via: 'archive' }, input.now, events, true);
  touch(g, input.userId, input.now);
  return { game: g, events };
}

// ───────────────────────── запросы ─────────────────────────

function conditionMet(g: Game, req: CaseRequest): boolean {
  if (g.unlocked.includes(req.id)) return true;
  const c = req.available_if;
  if (c.min_day !== undefined && g.day < c.min_day) return false;
  if (c.found && !c.found.every((id) => g.found.includes(id))) return false;
  if (c.found_any && !c.found_any.some((id) => g.found.includes(id))) return false;
  if (c.confession && !g.fired.includes(c.confession)) return false;
  return true;
}

/** Меню запросов места: что можно заказать сейчас. */
export function availableRequests(g: Game, b: CaseBundle, seat: Seat): CaseRequest[] {
  const seats = seatsOf(g, b);
  return b.pub.requests.filter((r) => seatForRequest(r, seats) === seat && conditionMet(g, r));
}

function seatCovers(g: Game, b: CaseBundle, seat: Seat, role: 'forensic' | 'analyst' | 'forensic_med'): boolean {
  return rolesOfSeat(seat, seatsOf(g, b)).includes(role) && (role !== 'analyst' || seat === 'analyst');
}

export interface OrderInput {
  userId: string;
  requestId: string;
  now: number;
  /** выбор из options (лицо или машина) */
  option?: string;
  /** выбор нескольких лиц (options.choose_up_to) */
  targets?: string[];
  /** документ для проверки подлинности */
  docId?: string;
}

export function orderRequest(g0: Game, b: CaseBundle, input: OrderInput): Result {
  const g = clone(g0);
  requireRunning(g);
  const p = activePlayer(g, input.userId);
  const req = b.index.requests.get(input.requestId);
  if (!req) throw new GameError('no_request');
  const seats = seatsOf(g, b);
  const reqSeat = seatForRequest(req, seats);
  const actingInvestigator = reqSeat === 'investigator' && isInvestigator(g, p.userId, input.now);
  if (!reqSeat || (!hasSeat(p, reqSeat) && !actingInvestigator)) throw new GameError('not_your_request');
  if (!conditionMet(g, req)) throw new GameError('request_locked');
  const isAuth = req.gives === 'auth_verdict';
  // выбор
  if (Array.isArray(req.options)) {
    if (!input.option || !req.options.some((o) => o.target === input.option)) throw new GameError('bad_option');
  } else if (req.options) {
    const t = input.targets ?? [];
    if (!t.length || t.length > req.options.choose_up_to || !t.every((x) => (req.options as { targets: string[] }).targets.includes(x)) || new Set(t).size !== t.length)
      throw new GameError('bad_targets');
  }
  if (isAuth && (!input.docId || !g.found.includes(input.docId) || input.docId.startsWith('verdict:'))) throw new GameError('bad_document');
  // повтор
  const same = g.orders.filter((o) => o.requestId === req.id);
  if (isAuth ? same.some((o) => o.docId === input.docId) : Array.isArray(req.options) ? same.some((o) => o.option === input.option) : same.length > 0)
    throw new GameError('already_ordered');
  // цена
  let cost = req.cost ?? 1;
  let freeKind: 'once' | 'expertise' | 'doc' | null = null;
  if (req.special && !isAuth) {
    if (g.specials.usedOnce.includes(req.id)) throw new GameError('special_used');
    freeKind = 'once';
  } else if (req.kind === 'expertise' && seatsOfPlayer(p).some((s) => seatCovers(g, b, s, 'forensic')) && (g.specials.lastFreeExpertiseDay === undefined || g.day - g.specials.lastFreeExpertiseDay >= 2)) {
    freeKind = 'expertise';
  } else if (req.kind === 'document' && seatsOfPlayer(p).some((s) => seatCovers(g, b, s, 'analyst')) && g.specials.lastFreeDocDay !== g.day) {
    freeKind = 'doc';
  }
  if (freeKind) cost = 0;
  const needsSanction = !!req.needs_sanction && !isInvestigator(g, p.userId, input.now);
  if (!needsSanction && g.tokens < cost) throw new GameError('no_tokens');
  let dueDay = g.day + req.delay_days;
  if (req.earliest_result_day) dueDay = Math.max(dueDay, req.earliest_result_day);
  const order: Order = {
    id: nextId(g, 'O'),
    requestId: req.id,
    by: p.userId,
    seat: reqSeat,
    day: g.day,
    dueDay,
    status: needsSanction ? 'awaiting_sanction' : 'pending',
    option: input.option,
    targets: input.targets,
    docId: input.docId,
    cost,
    delayedByMole: false,
  };
  // задержка крота, сделанная раньше заказа, ложится на первый заказ этого запроса
  const pendingDelay = g.mole.delayed.find((x) => x.requestId === req.id && !x.consumed);
  if (pendingDelay) {
    pendingDelay.consumed = true;
    order.dueDay += 1;
    order.delayedByMole = true;
  }
  g.orders.push(order);
  const events: GameEvent[] = [];
  if (!needsSanction) {
    g.tokens -= cost;
    if (freeKind === 'once') g.specials.usedOnce.push(req.id);
    if (freeKind === 'expertise') g.specials.lastFreeExpertiseDay = g.day;
    if (freeKind === 'doc') g.specials.lastFreeDocDay = g.day;
    events.push({ type: 'group', key: 'request_ordered', data: { orderId: order.id, requestId: req.id, dueDay: order.dueDay, tokens: g.tokens, free: cost === 0 } });
    if (order.dueDay <= g.day) fulfill(g, b, order, input.now, events);
  } else {
    const inv = investigatorId(g, input.now);
    if (inv) events.push({ type: 'private', userId: inv, key: 'sanction_needed', data: { orderId: order.id, requestId: req.id, by: p.name } });
  }
  touch(g, input.userId, input.now);
  return { game: g, events };
}

/** Санкция следователя на обыск, заказанный другим игроком. */
export function sanction(g0: Game, b: CaseBundle, input: { userId: string; orderId: string; approve: boolean; now: number }): Result {
  const g = clone(g0);
  requireRunning(g);
  requireInvestigator(g, input.userId, input.now);
  const o = g.orders.find((x) => x.id === input.orderId && x.status === 'awaiting_sanction');
  if (!o) throw new GameError('no_order');
  const events: GameEvent[] = [];
  if (!input.approve) {
    g.orders = g.orders.filter((x) => x.id !== o.id);
    events.push({ type: 'group', key: 'sanction_denied', data: { requestId: o.requestId } });
  } else {
    if (g.tokens < o.cost) throw new GameError('no_tokens');
    g.tokens -= o.cost;
    o.status = 'pending';
    o.dueDay = Math.max(o.dueDay, g.day);
    events.push({ type: 'group', key: 'request_ordered', data: { orderId: o.id, requestId: o.requestId, dueDay: o.dueDay, tokens: g.tokens } });
    if (o.dueDay <= g.day) fulfill(g, b, o, input.now, events);
  }
  touch(g, input.userId, input.now);
  return { game: g, events };
}

function fulfill(g: Game, b: CaseBundle, o: Order, at: number, events: GameEvent[]): void {
  const req = b.index.requests.get(o.requestId)!;
  o.status = 'done';
  if (req.gives === 'auth_verdict') {
    const docId = o.docId!;
    const fake = b.index.fakes.get(docId);
    const ev = b.index.evidence.get(docId);
    const verdict = fake
      ? { text: fake.auth_verdict ?? 'Документ поддельный.', note: undefined, isFake: true }
      : { text: ev?.auth_verdict ?? req.default_result ?? 'Признаков подделки не выявлено.', note: ev?.auth_note, isFake: false };
    g.verdicts.push({ docId, ...verdict, byUserId: o.by, day: g.day });
    const vid = `verdict:${docId}`;
    if (!g.found.includes(vid)) g.found.push(vid);
    const h = holder(g, o.seat);
    const to = h ? [h.userId] : activePlayers(g).map((p) => p.userId);
    for (const u of to) events.push({ type: 'private', userId: u, key: 'verdict', text: verdict.text, data: { docId, note: verdict.note, orderId: o.id } });
    return;
  }
  const n = layoutPlayers(g);
  let ids = evidenceGivenBy(req);
  if (Array.isArray(req.options)) ids = req.options.filter((x) => x.target === o.option).map((x) => x.gives);
  for (const id of ids) {
    const e = b.index.evidence.get(id);
    if (!e) continue;
    if (g.destroyed.includes(id)) {
      events.push({ type: 'group', key: 'request_empty', data: { requestId: req.id, item: id } });
      continue;
    }
    const all = recipientsOf(e, n, b.pub);
    let rec = all.filter((r) => r.on_request === req.id && (!r.option || r.option === o.option));
    if (!rec.length) rec = all.filter((r) => r.day !== undefined).map((r) => ({ ...r }));
    if (!rec.length) rec = [{ to: o.seat, version: 'full' }];
    for (const r of rec) deliverEvidence(g, b, e, r, { via: 'request', order: o }, at, events);
  }
}

// ───────────────────────── допрос (без ИИ) ─────────────────────────

export function interrogation(g: Game, charId: string) {
  return (g.interrogations[charId] ??= { history: [], shown: [], topicCounts: {} });
}

function requireCharacter(g: Game, b: CaseBundle, charId: string) {
  const ch = b.index.characters.get(charId);
  if (!ch) throw new GameError('no_character');
  if (ch.from_day > g.day) throw new GameError('character_unavailable');
  return ch;
}

function useQuestion(g: Game, userId: string): void {
  if (g.questions.day !== g.day) g.questions = { day: g.day, personal: {}, shared: 0 };
  const used = g.questions.personal[userId] ?? 0;
  if (used < RULES.questionsPerPlayer) g.questions.personal[userId] = used + 1;
  else if (g.questions.shared < RULES.questionsShared) g.questions.shared += 1;
  else throw new GameError('no_questions');
}

export function questionsLeft(g: Game, userId: string): { personal: number; shared: number } {
  const same = g.questions.day === g.day;
  return {
    personal: RULES.questionsPerPlayer - (same ? g.questions.personal[userId] ?? 0 : 0),
    shared: RULES.questionsShared - (same ? g.questions.shared : 0),
  };
}

/** Списать вопрос перед обращением к ИИ. */
export function startQuestion(g0: Game, b: CaseBundle, input: { userId: string; charId: string; question: string; now: number }): Result {
  const g = clone(g0);
  requireRunning(g);
  activePlayer(g, input.userId);
  requireCharacter(g, b, input.charId);
  const q = input.question.trim();
  if (!q) throw new GameError('empty_question');
  if (q.length > RULES.maxQuestionChars) throw new GameError('question_too_long');
  useQuestion(g, input.userId);
  touch(g, input.userId, input.now);
  return { game: g, events: [] };
}

function triggerItems(t: Trigger): string[] {
  return [
    ...(t.shown ?? []),
    ...(t.shown_any ?? []),
    ...(t.shown_all ?? []),
    ...(t.shown_verdict ? [`verdict:${t.shown_verdict}`] : []),
    ...(t.any_of ?? []).flatMap(triggerItems),
  ];
}

export function triggerMet(t: Trigger, shown: ReadonlySet<string>, day: number): boolean {
  if (t.any_of?.length) return t.any_of.some((x) => triggerMet(x, shown, day));
  if (t.min_day !== undefined && day < t.min_day) return false;
  if (t.shown && !t.shown.every((x) => shown.has(x))) return false;
  if (t.shown_all && !t.shown_all.every((x) => shown.has(x))) return false;
  if (t.shown_any && !t.shown_any.some((x) => shown.has(x))) return false;
  if (t.shown_verdict && !shown.has(`verdict:${t.shown_verdict}`)) return false;
  return true;
}

export function splitMessages(text: string, parts: number | undefined): string[] {
  if (!parts || parts <= 1) return [text];
  const paras = text.split(/\n\s*\n/).filter((x) => x.trim());
  const units = paras.length >= parts ? paras : text.split(/(?<=[.!?…])\s+/);
  const out: string[] = [];
  const per = Math.ceil(units.length / parts);
  for (let i = 0; i < units.length; i += per) out.push(units.slice(i, i + per).join(paras.length >= parts ? '\n\n' : ' '));
  return out;
}

/**
 * «Предъявить»: тратит вопрос. Если сработало условие признания — сервер сам выдаёт его текст дословно.
 * Если нет — вызывающий код спрашивает ИИ (confession === null).
 */
export function presentItem(
  g0: Game,
  b: CaseBundle,
  input: { userId: string; charId: string; itemId: string; now: number },
): Result & { confession: { id: string; messages: string[] } | null } {
  const g = clone(g0);
  requireRunning(g);
  activePlayer(g, input.userId);
  const ch = requireCharacter(g, b, input.charId);
  if (!g.found.includes(input.itemId)) throw new GameError('item_not_found');
  useQuestion(g, input.userId);
  const it = interrogation(g, ch.id);
  if (!it.shown.includes(input.itemId)) it.shown.push(input.itemId);
  const shown = new Set(it.shown);
  const events: GameEvent[] = [];
  let confession: { id: string; messages: string[] } | null = null;
  for (const a of ch.confessions) {
    if (g.fired.includes(a.id)) continue;
    if (!triggerItems(a.trigger).includes(input.itemId)) continue;
    if (!triggerMet(a.trigger, shown, g.day)) continue;
    g.fired.push(a.id);
    for (const u of a.unlocks) if (!g.unlocked.includes(u)) g.unlocked.push(u);
    const messages = splitMessages(a.text, a.split_into_messages);
    confession = { id: a.id, messages };
    it.history.push({ q: `[предъявлено ${input.itemId}]`, a: a.text, by: input.userId, day: g.day, source: 'confession' });
    events.push({ type: 'confession', charId: ch.id, confessionId: a.id, messages });
    break;
  }
  touch(g, input.userId, input.now);
  return { game: g, events, confession };
}

export interface AnswerRecord {
  userId: string;
  charId: string;
  question: string;
  answer: string;
  source: AnswerSource;
  facts?: string[];
  topic?: string;
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };
  now: number;
}

export const PRICE = { inputPerM: 4, outputPerM: 20, cacheReadFactor: 0.1, cacheWriteFactor: 1.25 } as const;

export function usageUsd(u: NonNullable<AnswerRecord['usage']>): number {
  const inp = u.inputTokens + (u.cacheReadTokens ?? 0) * PRICE.cacheReadFactor + (u.cacheWriteTokens ?? 0) * PRICE.cacheWriteFactor;
  return (inp * PRICE.inputPerM + u.outputTokens * PRICE.outputPerM) / 1_000_000;
}

/** Записать ответ персонажа и расход токенов. */
export function recordAnswer(g0: Game, input: AnswerRecord): Result {
  const g = clone(g0);
  const it = interrogation(g, input.charId);
  const item: HistoryItem = { q: input.question, a: input.answer, by: input.userId, day: g.day, source: input.source, facts: input.facts };
  it.history.push(item);
  if (input.topic) it.topicCounts[input.topic] = (it.topicCounts[input.topic] ?? 0) + 1;
  const events: GameEvent[] = [];
  if (input.usage) addUsage(g, input.usage, events);
  touch(g, input.userId, input.now);
  return { game: g, events };
}

export function addUsage(g: Game, u: NonNullable<AnswerRecord['usage']>, events: GameEvent[]): void {
  g.cost.inputTokens += u.inputTokens;
  g.cost.outputTokens += u.outputTokens;
  g.cost.cacheReadTokens += u.cacheReadTokens ?? 0;
  g.cost.cacheWriteTokens += u.cacheWriteTokens ?? 0;
  g.cost.usd += usageUsd(u);
  if (g.cost.usd >= RULES.costCapUsd && !g.cost.capped) {
    g.cost.capped = true;
    if (!g.cost.alerted) {
      g.cost.alerted = true;
      events.push({ type: 'owner', key: 'cost_cap', data: { usd: Number(g.cost.usd.toFixed(3)), gameId: g.id } });
    }
  }
}

// ───────────────────────── подсказки ─────────────────────────

function hintLevel(g: Game, q: Question): number {
  return Math.max(0, ...g.hints.filter((h) => h.question === q).map((h) => h.level));
}

export function requestHint(g0: Game, b: CaseBundle, input: { userId: string; question: Question; now: number }): Result {
  const g = clone(g0);
  requireRunning(g);
  requireInvestigator(g, input.userId, input.now);
  if (g.hints.filter((h) => !h.auto).length >= RULES.hintsPaid) throw new GameError('no_hints');
  const level = hintLevel(g, input.question) + 1;
  const text = b.pub.hints[input.question][level - 1];
  if (!text) throw new GameError('hint_exhausted');
  g.hints.push({ question: input.question, level, auto: false, day: g.day });
  touch(g, input.userId, input.now);
  return { game: g, events: [{ type: 'group', key: 'hint', text, data: { question: input.question, level, left: RULES.hintsPaid - g.hints.filter((h) => !h.auto).length } }] };
}

function autoHint(g: Game, b: CaseBundle, day: number, events: GameEvent[]): void {
  const q = QUESTIONS.find((x) => hintLevel(g, x) === 0 && b.pub.hints[x][0]);
  if (!q) return;
  g.hints.push({ question: q, level: 1, auto: true, day });
  events.push({ type: 'group', key: 'auto_hint', text: b.pub.hints[q][0], data: { question: q } });
}

// ───────────────────────── доска ─────────────────────────

function boardRef(g: Game, b: CaseBundle, id: string): boolean {
  return g.found.includes(id) || b.index.characters.has(id);
}

export function addLink(g0: Game, b: CaseBundle, input: { userId: string; a: string; b: string; label: string; now: number }): Result {
  const g = clone(g0);
  requireRunning(g);
  activePlayer(g, input.userId);
  if (!boardRef(g, b, input.a) || !boardRef(g, b, input.b) || input.a === input.b) throw new GameError('bad_link');
  const label = input.label.trim().slice(0, RULES.maxLinkLabel);
  g.board.links = g.board.links.filter((l) => !samePair(l, input.a, input.b));
  g.board.links.push({ a: input.a, b: input.b, label, by: input.userId });
  touch(g, input.userId, input.now);
  return { game: g, events: [{ type: 'group', key: 'board_changed' }] };
}
function samePair(l: { a: string; b: string }, a: string, b: string): boolean {
  return (l.a === a && l.b === b) || (l.a === b && l.b === a);
}
export function removeLink(g0: Game, input: { userId: string; a: string; b: string; now: number }): Result {
  const g = clone(g0);
  activePlayer(g, input.userId);
  g.board.links = g.board.links.filter((l) => !samePair(l, input.a, input.b));
  touch(g, input.userId, input.now);
  return { game: g, events: [{ type: 'group', key: 'board_changed' }] };
}
export function addTimeMark(g0: Game, input: { userId: string; item: string; time: string; now: number }): Result {
  const g = clone(g0);
  activePlayer(g, input.userId);
  if (!g.found.includes(input.item)) throw new GameError('item_not_found');
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(input.time)) throw new GameError('bad_time');
  g.board.timeline = g.board.timeline.filter((t) => t.item !== input.item);
  g.board.timeline.push({ item: input.item, time: input.time, by: input.userId });
  touch(g, input.userId, input.now);
  return { game: g, events: [{ type: 'group', key: 'board_changed' }] };
}
export function addTheory(g0: Game, input: { userId: string; text: string; now: number }): Result {
  const g = clone(g0);
  activePlayer(g, input.userId);
  const text = input.text.trim().slice(0, RULES.maxQuestionChars);
  if (!text) throw new GameError('empty_theory');
  g.board.theories.push({ text, by: input.userId, at: input.now });
  g.board.theories = g.board.theories.slice(-RULES.theoriesKept);
  touch(g, input.userId, input.now);
  return { game: g, events: [{ type: 'group', key: 'theory', data: { text } }] };
}

// ───────────────────────── крот ─────────────────────────

export function availableFakes(g: Game, b: CaseBundle, seat: Seat): string[] {
  const roles = rolesOfSeat(seat, seatsOf(g, b));
  // общие фальшивки (looks_like_role: any) доступны любому месту, включая профайлера
  return b.pub.mole.fakes
    .filter((f) => f.looks_like_role === 'any' || (f.available_to ?? [f.looks_like_role]).some((r) => roles.includes(r)))
    .map((f) => f.id);
}

function requireMole(g: Game, userId: string): Player {
  const p = activePlayer(g, userId);
  if (g.moleUserId !== userId) throw new GameError('not_mole');
  return p;
}

/** Подбросить фальшивку (2 за игру, дни 3–6). */
export function molePlant(g0: Game, b: CaseBundle, input: { userId: string; fakeId: string; now: number }): Result {
  const g = clone(g0);
  if (g.status !== 'running') throw new GameError('not_running');
  const p = requireMole(g, input.userId);
  if (g.mole.disabled) throw new GameError('mole_disabled');
  if (g.day < RULES.plantFromDay || g.day > g.days - 1) throw new GameError('wrong_day');
  if (g.mole.planted.length >= RULES.plantsMax) throw new GameError('no_plants');
  if (g.mole.planted.some((x) => x.fakeId === input.fakeId)) throw new GameError('already_planted');
  if (!availableFakes(g, b, p.seat!).includes(input.fakeId)) throw new GameError('fake_not_available');
  const fake = b.index.fakes.get(input.fakeId)!;
  const toGroup = fake.looks_like_role === 'any' || !!fake.delivered_as;
  const events: GameEvent[] = [];
  const d = pushDelivery(g, b, { item: fake.id, to: toGroup ? 'group' : p.seat!, version: 'full', day: g.day, via: 'mole' }, input.now, events, true);
  // для игроков фальшивка выглядит как обычный материал
  for (const e of events) if (e.type === 'delivery') e.delivery = { ...e.delivery, via: 'plan' };
  g.mole.planted.push({ fakeId: fake.id, day: g.day, seat: p.seat!, deliveryId: d?.id ?? '' });
  g.mole.log.push({ day: g.day, action: 'plant', ref: fake.id });
  events.push({ type: 'private', userId: p.userId, key: 'mole_done', data: { action: 'plant', fakeId: fake.id, left: RULES.plantsMax - g.mole.planted.length } });
  touch(g, input.userId, input.now);
  return { game: g, events };
}

/** Затянуть экспертизу (1 за игру): заказанный ответ и плановая выдача сдвигаются на день. */
export function moleDelay(g0: Game, b: CaseBundle, input: { userId: string; requestId: string; now: number }): Result {
  const g = clone(g0);
  if (g.status !== 'running') throw new GameError('not_running');
  const p = requireMole(g, input.userId);
  if (g.mole.disabled) throw new GameError('mole_disabled');
  if (g.mole.delayed.length) throw new GameError('delay_used');
  if (!(b.pub.mole.delay_targets ?? []).includes(input.requestId)) throw new GameError('bad_delay_target');
  const pending = g.orders.filter((o) => o.requestId === input.requestId && o.status !== 'done');
  for (const o of pending) {
    o.dueDay += 1;
    o.delayedByMole = true;
  }
  g.mole.delayed.push({ requestId: input.requestId, day: g.day, consumed: pending.length > 0 });
  g.mole.log.push({ day: g.day, action: 'delay', ref: input.requestId });
  touch(g, input.userId, input.now);
  return { game: g, events: [{ type: 'private', userId: p.userId, key: 'mole_done', data: { action: 'delay', requestId: input.requestId } }] };
}

/** «Звонок заказчику»: последний ход верно отстранённого крота. */
export function moleCallBoss(g0: Game, b: CaseBundle, input: { userId: string; now: number }): Result {
  const g = clone(g0);
  requireRunning(g);
  const p = requireMole(g, input.userId);
  if (!g.mole.disabled) throw new GameError('mole_not_suspended');
  if (g.mole.callUsed) throw new GameError('call_used');
  const cb = b.pub.mole.call_to_boss;
  if (!cb) throw new GameError('no_call');
  g.mole.callUsed = true;
  const id = cb.effect.destroy;
  if (id && (!cb.effect.if_not_found || !g.found.includes(id)) && !g.destroyed.includes(id)) g.destroyed.push(id);
  g.mole.log.push({ day: g.day, action: 'call', ref: id ?? '' });
  touch(g, input.userId, input.now);
  return {
    game: g,
    events: [
      { type: 'group', key: 'call_to_boss', text: cb.text },
      { type: 'private', userId: p.userId, key: 'mole_done', data: { action: 'call' } },
    ],
  };
}

// ───────────────────────── отстранение ─────────────────────────

export function startSuspendVote(g0: Game, input: { userId: string; targetUserId: string; now: number }): Result {
  const g = clone(g0);
  if (g.status !== 'running') throw new GameError('not_running');
  activePlayer(g, input.userId);
  if (g.day < RULES.suspendFromDay) throw new GameError('too_early');
  if (g.suspension.used) throw new GameError('suspension_used');
  const t = activePlayer(g, input.targetUserId);
  g.suspension.used = true;
  g.suspension.vote = { targetUserId: t.userId, by: input.userId, day: g.day, yes: [], no: [] };
  touch(g, input.userId, input.now);
  return { game: g, events: [{ type: 'group', key: 'suspend_poll', data: { target: t.name, targetUserId: t.userId } }] };
}

export function castSuspendVote(g0: Game, b: CaseBundle, input: { userId: string; yes: boolean; now: number }): Result {
  const g = clone(g0);
  activePlayer(g, input.userId);
  const v = g.suspension.vote;
  if (!v) throw new GameError('no_vote');
  if (v.yes.includes(input.userId) || v.no.includes(input.userId)) throw new GameError('already_voted');
  (input.yes ? v.yes : v.no).push(input.userId);
  touch(g, input.userId, input.now);
  const events: GameEvent[] = [];
  if (v.yes.length + v.no.length >= activePlayers(g).length) closeSuspend(g, b, events);
  return { game: g, events };
}

/** Закрыть голосование досрочно (истекло время опроса). */
export function closeSuspendVote(g0: Game, b: CaseBundle, _input: { now: number }): Result {
  const g = clone(g0);
  const events: GameEvent[] = [];
  if (g.suspension.vote) closeSuspend(g, b, events);
  return { game: g, events };
}

function closeSuspend(g: Game, b: CaseBundle, events: GameEvent[]): void {
  const v = g.suspension.vote!;
  g.suspension.vote = undefined;
  const t = player(g, v.targetUserId);
  if (v.yes.length * 2 <= activePlayers(g).length) {
    events.push({ type: 'group', key: 'suspend_failed', data: { target: t.name, yes: v.yes.length, no: v.no.length } });
    return;
  }
  const correct = g.moleUserId === t.userId;
  g.suspension.result = { targetUserId: t.userId, correct, day: g.day };
  if (correct) {
    g.mole.disabled = true;
    events.push({ type: 'group', key: 'suspended', data: { target: t.name } });
    events.push({ type: 'private', userId: t.userId, key: 'mole_caught', data: { canCall: !!b.pub.mole.call_to_boss } });
  } else {
    t.holdUntilDay = g.day + 1;
    g.tokens = Math.max(0, g.tokens - RULES.falseSuspensionTokenLoss);
    events.push({ type: 'group', key: 'suspended', data: { target: t.name, tokens: g.tokens } });
  }
}

// ───────────────────────── рапорт, обвинение, финал ─────────────────────────

function validateAnswers(g: Game, b: CaseBundle, a: Answers): void {
  const o = b.pub.report_options;
  const ok =
    b.index.characters.has(a.who) &&
    o.methods.some((m) => m.id === a.how) &&
    (o.windows.length === 0 ? true : o.windows.some((w) => w.id === a.when)) &&
    o.motives.some((m) => m.id === a.why) &&
    (a.mole === 'none' || g.players.some((p) => p.userId === a.mole));
  if (!ok) throw new GameError('bad_answers');
}

/** Промежуточный рапорт (день 5): «закрыто N из 5», без указания каких. Одна попытка. */
export function submitReport(g0: Game, b: CaseBundle, input: { userId: string; answers: Answers; now: number }): Result {
  const g = clone(g0);
  if (g.status !== 'running') throw new GameError('not_running');
  requireInvestigator(g, input.userId, input.now);
  if (g.day < g.days - 2) throw new GameError('too_early');
  if (g.report) throw new GameError('report_used');
  validateAnswers(g, b, input.answers);
  const closed = Object.values(correctAnswers(g, b, input.answers)).filter(Boolean).length;
  g.report = { answers: input.answers, closed, day: g.day };
  touch(g, input.userId, input.now);
  return { game: g, events: [{ type: 'group', key: 'report_result', data: { closed, of: QUESTIONS.length } }] };
}

/** Личное обвинение (день 7): 5 ответов + ключевая улика для «кто» и «как». */
export function submitAccusation(g0: Game, b: CaseBundle, input: { userId: string; answers: Answers; key: { who?: string; how?: string }; now: number }): Result {
  const g = clone(g0);
  if (g.status !== 'accusation') throw new GameError('accusation_closed');
  activePlayer(g, input.userId);
  validateAnswers(g, b, input.answers);
  for (const k of [input.key.who, input.key.how]) if (k && !g.found.includes(k)) throw new GameError('item_not_found');
  g.accusations[input.userId] = { answers: input.answers, key: input.key, at: input.now };
  touch(g, input.userId, input.now);
  return { game: g, events: [{ type: 'private', userId: input.userId, key: 'accusation_saved' }] };
}

/** Официальное обвинение группы от следователя, затем опрос «Подписываемся?». */
export function submitGroupAccusation(g0: Game, b: CaseBundle, input: { userId: string; answers: Answers; key: { who?: string; how?: string }; now: number }): Result {
  const g = clone(g0);
  if (g.status !== 'accusation') throw new GameError('accusation_closed');
  requireInvestigator(g, input.userId, input.now);
  if (g.group.poll) throw new GameError('poll_open');
  if (g.group.attempts >= 2) throw new GameError('no_attempts');
  validateAnswers(g, b, input.answers);
  for (const k of [input.key.who, input.key.how]) if (k && !g.found.includes(k)) throw new GameError('item_not_found');
  g.group.accusation = { answers: input.answers, key: input.key, at: input.now };
  g.group.attempts += 1;
  const events: GameEvent[] = [];
  if (g.group.attempts >= 2 || g.solo) {
    // одиночное дело и вторая редакция идёт без голосования: переделать можно один раз
    finalize(g, b, events);
  } else {
    g.group.poll = { yes: [], no: [] };
    events.push({ type: 'group', key: 'sign_poll', data: { answers: input.answers } });
  }
  touch(g, input.userId, input.now);
  return { game: g, events };
}

export function castSignVote(g0: Game, b: CaseBundle, input: { userId: string; yes: boolean; now: number }): Result {
  const g = clone(g0);
  activePlayer(g, input.userId);
  const poll = g.group.poll;
  if (!poll) throw new GameError('no_vote');
  if (poll.yes.includes(input.userId) || poll.no.includes(input.userId)) throw new GameError('already_voted');
  (input.yes ? poll.yes : poll.no).push(input.userId);
  const events: GameEvent[] = [];
  if (poll.yes.length + poll.no.length >= activePlayers(g).length) closeSign(g, b, events);
  touch(g, input.userId, input.now);
  return { game: g, events };
}

export function closeSignVote(g0: Game, b: CaseBundle, _input: { now: number }): Result {
  const g = clone(g0);
  const events: GameEvent[] = [];
  if (g.group.poll) closeSign(g, b, events);
  return { game: g, events };
}

function closeSign(g: Game, b: CaseBundle, events: GameEvent[]): void {
  const poll = g.group.poll!;
  g.group.poll = undefined;
  if (poll.no.length * 2 > activePlayers(g).length && g.group.attempts < 2) {
    events.push({ type: 'group', key: 'sign_rejected', data: { yes: poll.yes.length, no: poll.no.length } });
    return;
  }
  finalize(g, b, events);
}

function finalize(g: Game, b: CaseBundle, events: GameEvent[]): void {
  g.group.accepted = true;
  g.status = 'closed';
  g.scores = computeScores(g, b);
  for (const r of renderReveal(g, b)) events.push(r);
}
