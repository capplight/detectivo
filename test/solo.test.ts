import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGame, joinGame, beginGame, orderRequest, availableRequests, seatsOfPlayer, tick, SOLO_LAYOUT } from '../src/game/engine.ts';
import { GameError } from '../src/game/types.ts';
import { seatsFor } from '../src/case/layout.ts';
import { sample, at, DAY, T0 } from './helpers.ts';

const b = sample();
const code = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    if (e instanceof GameError) return e.code;
    throw e;
  }
  return 'ok';
};

function solo() {
  let g = createGame(b, { id: 's1', chatId: 'chat1', ownerId: 'u1', seed: 'solo', now: T0 - 60_000, dayMs: DAY, solo: true }).game;
  g = joinGame(g, b, { userId: 'u1', name: 'Один', now: T0 - 30_000 }).game;
  return g;
}

test('одиночное дело: второй игрок не войдёт, роли все у одного, крота нет', () => {
  const g = solo();
  assert.equal(code(() => joinGame(g, b, { userId: 'u2', name: 'Второй', now: T0 - 20_000 })), 'full');
  const r = beginGame(g, b, { userId: 'u1', now: T0 });
  const p = r.game.players[0];
  assert.equal(r.game.moleUserId, null);
  assert.equal(p.seat, 'investigator');
  assert.deepEqual(seatsOfPlayer(p), seatsFor(SOLO_LAYOUT, b.pub));
  assert.ok(r.events.some((e) => e.type === 'private' && e.key === 'role' && e.data?.solo === true));
  assert.ok(!r.events.some((e) => e.type === 'private' && e.key === 'mole_briefing'));
});

test('одиночное дело: все материалы приходят одному игроку и без повторов', () => {
  let g = beginGame(solo(), b, { userId: 'u1', now: T0 }).game;
  const r = tick(g, b, at(4));
  g = r.game;
  for (const e of r.events) if (e.type === 'delivery') assert.deepEqual(e.userIds, ['u1']);
  const full = g.deliveries.filter((d) => d.version === 'full').map((d) => d.item);
  assert.equal(new Set(full).size, full.length, 'полная версия улики пришла дважды');
  for (const d of g.deliveries) if (d.version === 'fragment') assert.ok(!full.includes(d.item) || g.deliveries.indexOf(d) < g.deliveries.findIndex((x) => x.item === d.item && x.version === 'full'));
});

test('одиночное дело: игрок заказывает запросы любой роли', () => {
  let g = beginGame(solo(), b, { userId: 'u1', now: T0 }).game;
  g = tick(g, b, at(3)).game;
  const p = g.players[0];
  const all = seatsOfPlayer(p).flatMap((s) => availableRequests(g, b, s));
  const other = all.find((r) => r.role !== 'investigator' && !r.options && r.gives !== 'auth_verdict');
  assert.ok(other, 'в сэмпле должен быть запрос другой роли без выбора');
  assert.equal(code(() => orderRequest(g, b, { userId: 'u1', requestId: other!.id, now: at(3, 5) })), 'ok');
});
