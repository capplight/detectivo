// Состояние партии. Только данные (JSON), чтобы его можно было хранить в Redis/файле как есть.
import type { Seat, Target } from '../case/layout.ts';
import type { Question } from '../case/schema.ts';

export type { Seat, Target, Question };

export type GameStatus = 'lobby' | 'running' | 'accusation' | 'closed';
export type PlayerStatus = 'active' | 'observer' | 'left';

export interface Player {
  userId: string;
  name: string;
  seat: Seat | null;
  /** одиночный режим: все места партии у одного игрока (seat — следователь) */
  seats?: Seat[];
  status: PlayerStatus;
  /** когда нажал «Понятно, вступаю» */
  consentAt: number;
  lastSeenAt: number;
  /** ложное отстранение: материалы, выданные по этот день включительно, придут на следующий день */
  holdUntilDay?: number;
}

export interface Delivery {
  id: string;
  /** E.. — улика, X.. — фальшивка крота */
  item: string;
  to: Target;
  version: 'full' | 'fragment';
  part?: string;
  /** файл фрагмента; для полной версии берётся evidence.file */
  file?: string;
  day: number;
  at: number;
  via: 'plan' | 'request' | 'mole' | 'archive' | 'copy';
  requestId?: string;
  orderId?: string;
  option?: string;
  /** вариант динамического документа (А/Б/В) и подстановки {{...}} */
  variant?: string;
  vars?: Record<string, string>;
  openedBy: string[];
  forwarded: boolean;
}

export interface HeldDelivery extends Omit<Delivery, 'id' | 'at' | 'openedBy' | 'forwarded'> {
  releaseDay: number;
}

export type OrderStatus = 'awaiting_sanction' | 'pending' | 'done';

export interface Order {
  id: string;
  requestId: string;
  by: string;
  seat: Seat;
  day: number;
  dueDay: number;
  status: OrderStatus;
  option?: string;
  targets?: string[];
  /** для проверки подлинности: какой документ проверяем */
  docId?: string;
  cost: number;
  delayedByMole: boolean;
}

export interface Verdict {
  docId: string;
  text: string;
  note?: string;
  isFake: boolean;
  byUserId: string;
  day: number;
}

export interface HistoryItem {
  q: string;
  a: string;
  by: string;
  day: number;
  source: AnswerSource;
  facts?: string[];
}

export type AnswerSource = 'ai' | 'fallback' | 'confession' | 'stonewall' | 'cap';

export interface Interrogation {
  history: HistoryItem[];
  /** что предъявляли этому персонажу (id улик, фальшивок, verdict:<id>) */
  shown: string[];
  /** сколько раз спрашивали на каждую запретную тему */
  topicCounts: Record<string, number>;
}

export interface Answers {
  who: string;
  how: string;
  when: string;
  why: string;
  /** userId крота или 'none' */
  mole: string;
}

export interface Accusation {
  answers: Answers;
  key: { who?: string; how?: string };
  at: number;
}

export interface MoleLogEntry {
  day: number;
  action: 'plant' | 'delay' | 'call';
  ref: string;
}

export interface Scores {
  group: { total: number; answers: number; key: number; links: number; hints: number; falseSuspension: number; correct: Record<Question, boolean> };
  personal: Record<string, { total: number; answers: number; fakesDetected: number; mole: number }>;
  rank: string;
  best: string | null;
}

export interface Game {
  v: 1;
  id: string;
  chatId: string;
  ownerId: string;
  caseId: string;
  caseVersion: number;
  seed: string;
  status: GameStatus;
  createdAt: number;
  startAt?: number;
  /** длина игрового дня: сутки или N минут в ускоренном режиме */
  dayMs: number;
  day: number;
  days: number;
  players: Player[];
  moleUserId: string | null;
  /** одиночный режим: один игрок, все роли, без крота */
  solo?: boolean;
  deliveries: Delivery[];
  held: HeldDelivery[];
  /** найденные группой материалы: id улик, фальшивок и verdict:<id> */
  found: string[];
  destroyed: string[];
  orders: Order[];
  verdicts: Verdict[];
  tokens: number;
  questions: { day: number; personal: Record<string, number>; shared: number };
  specials: { usedOnce: string[]; lastFreeExpertiseDay?: number; lastFreeDocDay?: number };
  hints: { question: Question; level: number; auto: boolean; day: number }[];
  interrogations: Record<string, Interrogation>;
  fired: string[];
  unlocked: string[];
  mole: {
    planted: { fakeId: string; day: number; seat: Seat; deliveryId: string }[];
    delayed: { requestId: string; day: number; consumed: boolean }[];
    callUsed: boolean;
    disabled: boolean;
    log: MoleLogEntry[];
  };
  suspension: {
    used: boolean;
    vote?: { targetUserId: string; by: string; day: number; yes: string[]; no: string[] };
    result?: { targetUserId: string; correct: boolean; day: number };
  };
  board: {
    links: { a: string; b: string; label: string; by: string }[];
    timeline: { item: string; time: string; by: string }[];
    theories: { text: string; by: string; at: number }[];
  };
  report?: { answers: Answers; closed: number; day: number };
  accusations: Record<string, Accusation>;
  group: { accusation?: Accusation; attempts: number; poll?: { yes: string[]; no: string[] }; accepted: boolean };
  cost: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; usd: number; capped: boolean; alerted: boolean };
  lastActionAt: number;
  scores?: Scores;
  seq: number;
}

/** Что нужно отправить в Telegram. Тексты по ключам рисует слой бота. */
export type GameEvent =
  | { type: 'group'; key: string; text?: string; data?: Record<string, unknown> }
  | { type: 'private'; userId: string; key: string; text?: string; data?: Record<string, unknown> }
  | { type: 'delivery'; delivery: Delivery; userIds: string[] }
  | { type: 'confession'; charId: string; confessionId: string; messages: string[] }
  | { type: 'reveal'; part: number; text: string; image?: string; pauseSec: number }
  | { type: 'owner'; key: string; data?: Record<string, unknown> };

export interface Result {
  game: Game;
  events: GameEvent[];
}

export class GameError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = 'GameError';
    this.code = code;
  }
}
