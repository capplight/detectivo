import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { loadCase, parseCase, type CaseBundle } from '../src/case/load.ts';
import { createGame, joinGame, beginGame, tick } from '../src/game/engine.ts';
import type { Game, GameEvent } from '../src/game/types.ts';
import type { ClaudeClient } from '../src/interrogate/run.ts';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SAMPLE_DIR = join(ROOT, 'fixtures', 'sample-case');
export const T0 = Date.UTC(2031, 8, 11, 14, 0, 0);
export const DAY = 30 * 60 * 1000; // ускоренный режим: день = 30 минут

export function sample(): CaseBundle {
  return loadCase(SAMPLE_DIR);
}

/** Сырые YAML сэмпла для порчи в тестах. */
export function sampleRaw(): { caseRaw: any; solRaw: any } {
  return {
    caseRaw: parse(readFileSync(join(SAMPLE_DIR, 'case.yaml'), 'utf8')),
    solRaw: parse(readFileSync(join(SAMPLE_DIR, 'solution.yaml'), 'utf8')),
  };
}
export function sampleFrom(caseRaw: unknown, solRaw: unknown): CaseBundle {
  return parseCase(caseRaw, solRaw, SAMPLE_DIR);
}

export const at = (day: number, minutes = 1) => T0 + (day - 1) * DAY + minutes * 60 * 1000;

export interface Table {
  game: Game;
  events: GameEvent[];
  users: string[];
}

/** Партия на n игроков, начатая в T0. mole: true/false — подобрать сид, где крот есть/нет. */
export function startTable(b: CaseBundle, n: number, opts: { mole?: boolean; seed?: string } = {}): Table {
  for (let i = 0; i < 500; i++) {
    const seed = opts.seed ?? `seed-${n}-${i}`;
    const users = Array.from({ length: n }, (_, k) => `u${k + 1}`);
    let { game, events } = createGame(b, { id: 'g1', chatId: 'chat1', ownerId: 'u1', seed, now: T0 - 60_000, dayMs: DAY });
    for (const u of users) {
      const r = joinGame(game, b, { userId: u, name: `Игрок ${u}`, now: T0 - 30_000 });
      game = r.game;
      events = events.concat(r.events);
    }
    const r = beginGame(game, b, { userId: 'u1', now: T0 });
    if (opts.mole === undefined || opts.seed || (r.game.moleUserId !== null) === opts.mole) {
      return { game: r.game, events: events.concat(r.events), users };
    }
  }
  throw new Error('не нашёлся сид');
}

/** Перейти к дню day (tick в начале дня). */
export function goto(t: Table, b: CaseBundle, day: number, minutes = 1): GameEvent[] {
  const r = tick(t.game, b, at(day, minutes));
  t.game = r.game;
  t.events.push(...r.events);
  return r.events;
}

/** Применить действие и накопить события. */
export function act<R extends { game: Game; events: GameEvent[] }>(t: Table, r: R): R {
  t.game = r.game;
  t.events.push(...r.events);
  return r;
}

export function userOf(g: Game, seat: string): string {
  const p = g.players.find((x) => x.seat === seat);
  if (!p) throw new Error(`нет места ${seat}`);
  return p.userId;
}

export function deliveredTo(g: Game, item: string): string[] {
  return g.deliveries.filter((d) => d.item === item).map((d) => d.to);
}

/** Поддельный клиент Claude: отдаёт ответы по очереди и запоминает запросы. */
export function fakeClient(responses: Array<object | Error | ((params: any) => object)>): ClaudeClient & { calls: any[] } {
  const calls: any[] = [];
  const client = {
    calls,
    beta: {
      messages: {
        parse: async (params: any) => {
          calls.push(params);
          const next = responses.length > 1 ? responses.shift()! : responses[0];
          if (next instanceof Error) throw next;
          return typeof next === 'function' ? next(params) : next;
        },
      },
    },
  };
  return client as unknown as ClaudeClient & { calls: any[] };
}

export function reply(answer: string, facts: string[] = [], extra: Partial<{ lies: string[]; dont_know: boolean; nervous: string; stop_reason: string; input: number; output: number }> = {}) {
  return {
    stop_reason: extra.stop_reason ?? 'end_turn',
    parsed_output: extra.stop_reason && extra.stop_reason !== 'end_turn' ? null : { answer, facts, lies: extra.lies ?? [], dont_know: extra.dont_know ?? false, nervous: extra.nervous ?? '' },
    usage: { input_tokens: extra.input ?? 3900, output_tokens: extra.output ?? 250, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  };
}
