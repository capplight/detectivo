import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  tick,
  orderRequest,
  sanction,
  presentItem,
  requestHint,
  startQuestion,
  molePlant,
  moleDelay,
  moleCallBoss,
  startSuspendVote,
  castSuspendVote,
  submitReport,
  submitAccusation,
  submitGroupAccusation,
  castSignVote,
  addLink,
  addTimeMark,
  addTheory,
  archiveCopy,
  releasePlayer,
  leaveGame,
  forwardOriginal,
  openDelivery,
  availableFakes,
  availableRequests,
  dayAt,
  questionsLeft,
  joinGame,
  beginGame,
  createGame,
} from '../src/game/engine.ts';
import { GameError, type Answers, type Game } from '../src/game/types.ts';
import { seatsFor } from '../src/case/layout.ts';
import { sample, startTable, goto, act, userOf, deliveredTo, at, DAY, T0, type Table } from './helpers.ts';

const b = sample();
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof GameError) return e.code;
    throw e;
  }
  return 'ok';
};
const right = (g: Game): Answers => ({ who: 'P2', how: 'M2', when: 'T2', why: 'W1', mole: g.moleUserId ?? 'none' });

/** Полная партия за 7 дней: заказы, допросы с предъявлением, рапорт, обвинение, раскрытие. */
function fullRun(n: number, mole: boolean): Table {
  const t = startTable(b, n, { mole });
  const g = () => t.game;
  const inv = userOf(g(), 'investigator');
  const forensicSeat = n === 4 ? 'expert' : 'forensic';
  const fz = userOf(g(), forensicSeat);
  const fmedSeat = n === 4 ? 'expert' : 'forensic_med';
  const op = userOf(g(), 'operative');

  // день 1: каждому месту что-то пришло
  for (const s of seatsFor(n, b.pub)) assert.ok(g().deliveries.some((d) => d.day === 1 && (d.to === s || d.to === 'group')), `день 1: ${s}`);
  assert.ok(deliveredTo(g(), 'E01').includes('group'));
  // у фрагмента свой файл
  assert.equal(g().deliveries.find((d) => d.item === 'E03' && d.to === 'investigator')?.file, 'docs/E03_fragment.md');
  assert.equal(g().deliveries.find((d) => d.item === 'E02' && d.to === 'investigator')?.file, undefined);

  // день 2: экспертиза следов (ответ завтра) и сравнение образцов (не раньше 5-го)
  goto(t, b, 2);
  act(t, orderRequest(g(), b, { userId: fz, requestId: 'R1', now: at(2, 5) }));
  act(t, orderRequest(g(), b, { userId: fz, requestId: 'R3', targets: ['P2', 'P3'], now: at(2, 6) }));
  assert.equal(g().orders.find((o) => o.requestId === 'R3')!.dueDay, 5);
  assert.ok(!g().found.includes('E07'));

  // день 3: E07 пришёл раньше плана по запросу; ссора открывает признание капитана
  goto(t, b, 3);
  assert.ok(g().found.includes('E07'));
  const p3 = act(t, presentItem(g(), b, { userId: op, charId: 'P3', itemId: 'E06', now: at(3, 5) }));
  assert.equal(p3.confession?.id, 'A3');
  assert.ok(g().unlocked.includes('R8') && g().unlocked.includes('F304'));
  act(t, orderRequest(g(), b, { userId: op, requestId: 'R8', now: at(3, 6) }));
  assert.ok(g().found.includes('E10'), 'E10 открыт признанием раньше плана');

  // день 4: E07 не дублируется, обыск по санкции следователя
  goto(t, b, 4);
  assert.equal(g().deliveries.filter((d) => d.item === 'E07' && d.via === 'plan').length, 0);
  act(t, orderRequest(g(), b, { userId: inv, requestId: 'R2', now: at(4, 5) }));
  assert.ok(g().found.includes('E11'));
  act(t, presentItem(g(), b, { userId: op, charId: 'P2', itemId: 'E08', now: at(4, 6) }));
  assert.ok(g().fired.includes('A2a'));

  // день 5: результат сравнения образцов — вариант А (виновный среди выбранных)
  goto(t, b, 5);
  const e12 = g().deliveries.find((d) => d.item === 'E12')!;
  assert.equal(e12.variant, 'А');
  assert.equal(e12.vars?.['дата_выдачи'], '15.09.2031');
  act(t, submitReport(g(), b, { userId: inv, answers: { ...right(g()), why: 'W3' }, now: at(5, 5) }));
  assert.equal(g().report!.closed, 4);
  const pres = act(t, presentItem(g(), b, { userId: inv, charId: 'P2', itemId: 'E12', now: at(5, 6) }));
  // E11 ещё не предъявлен — полного признания нет
  assert.equal(pres.confession, null);
  const pres2 = act(t, presentItem(g(), b, { userId: inv, charId: 'P2', itemId: 'E11', now: at(5, 7) }));
  assert.equal(pres2.confession?.id, 'A2');
  assert.equal(pres2.confession?.messages.length, 2);

  // день 6: крючок пятого дня с числом из рапорта
  const ev6 = goto(t, b, 6);
  assert.ok(ev6.some((e) => e.type === 'group' && e.key === 'hook' && e.text?.includes('Закрыто 4 из 5')));
  act(t, addLink(g(), b, { userId: op, a: 'E07', b: 'P2', label: 'следы её обуви', now: at(6, 2) }));
  act(t, addLink(g(), b, { userId: op, a: 'E11', b: 'E12', label: 'снотворное', now: at(6, 3) }));

  // день 7: обвинение
  const ev7 = goto(t, b, 7);
  assert.ok(ev7.some((e) => e.type === 'group' && e.key === 'accusation_open'));
  assert.equal(g().status, 'accusation');
  for (const u of t.users) act(t, submitAccusation(g(), b, { userId: u, answers: right(g()), key: { who: 'E12', how: 'E11' }, now: at(7, 5) }));
  act(t, submitGroupAccusation(g(), b, { userId: inv, answers: right(g()), key: { who: 'E12', how: 'E11' }, now: at(7, 6) }));
  for (const u of t.users) act(t, castSignVote(g(), b, { userId: u, yes: true, now: at(7, 7) }));
  assert.equal(g().status, 'closed');
  void fmedSeat;
  return t;
}

for (const n of [4, 5, 6]) {
  test(`полный прогон 7 дней на ${n} игроков`, () => {
    const t = fullRun(n, false);
    const g = t.game;
    // каждый день 1–5 каждое место получило материал (на 6-й плановый E10 уже пришёл раньше по признанию)
    for (const s of seatsFor(n, b.pub))
      for (let d = 1; d <= 5; d++) assert.ok(g.deliveries.some((x) => x.day === d && (x.to === s || x.to === 'group')), `${s} день ${d}`);
    // нет повторов одной улики одному месту
    const keys = g.deliveries.filter((d) => d.via !== 'archive' && d.via !== 'copy').map((d) => `${d.item}|${d.to}`);
    assert.equal(new Set(keys).size, keys.length);
    // очки: 5 верных ответов, 2 ключевые улики, 2 нити
    assert.equal(g.scores!.group.answers, 100);
    assert.equal(g.scores!.group.key, 20);
    assert.equal(g.scores!.group.links, 6);
    assert.equal(g.scores!.group.total, 126);
    assert.equal(g.scores!.rank, 'Дело раскрыто образцово');
    for (const u of t.users) assert.equal(g.scores!.personal[u].answers, 25);
    const reveal = t.events.filter((e) => e.type === 'reveal');
    assert.equal(reveal.length, 6);
    assert.ok(reveal.some((e) => e.type === 'reveal' && e.text.includes('Крота не было')));
    assert.ok(reveal.some((e) => e.type === 'reveal' && e.text.includes('Группа: 126')));
  });
}

test('жребий с сидом повторяем, крот выпадает примерно с вероятностью из meta', () => {
  const a = startTable(b, 5, { seed: 'same' });
  const c = startTable(b, 5, { seed: 'same' });
  assert.deepEqual(a.game.players.map((p) => p.seat), c.game.players.map((p) => p.seat));
  assert.equal(a.game.moleUserId, c.game.moleUserId);
  let moles = 0;
  for (let i = 0; i < 400; i++) if (startTable(b, 5, { seed: `s${i}` }).game.moleUserId) moles++;
  assert.ok(moles > 280 && moles < 360, `кротов ${moles} из 400`);
  // крот получает знания крота, остальные — нет
  const t = startTable(b, 5, { mole: true });
  const brief = t.events.filter((e) => e.type === 'private' && e.key === 'mole_briefing');
  assert.equal(brief.length, 1);
  assert.equal(brief[0].type === 'private' && brief[0].userId, t.game.moleUserId);
});

test('сбор: число игроков, повторное вступление, только создатель начинает', () => {
  let { game } = createGame(b, { id: 'g', chatId: 'c', ownerId: 'u1', seed: 's', now: T0 });
  for (const u of ['u1', 'u2', 'u3']) game = joinGame(game, b, { userId: u, name: u, now: T0 }).game;
  assert.equal(code(() => joinGame(game, b, { userId: 'u1', name: 'x', now: T0 })), 'already_joined');
  assert.equal(code(() => beginGame(game, b, { userId: 'u1', now: T0 })), 'bad_player_count');
  game = joinGame(game, b, { userId: 'u4', name: 'u4', now: T0 }).game;
  assert.equal(code(() => beginGame(game, b, { userId: 'u2', now: T0 })), 'owner_only');
  game = beginGame(game, b, { userId: 'u1', now: T0 }).game;
  assert.equal(code(() => joinGame(game, b, { userId: 'u9', name: 'x', now: T0 })), 'already_started');
});

test('ускоренный режим: день = 30 минут, жетоны копятся до 5', () => {
  const t = startTable(b, 5, { mole: false });
  assert.equal(dayAt(t.game, T0 + DAY - 1), 1);
  assert.equal(dayAt(t.game, T0 + DAY), 2);
  assert.equal(dayAt(t.game, T0 + 100 * DAY), 7);
  assert.equal(t.game.tokens, 3);
  goto(t, b, 3); // пропуск двух дней одним тиком
  assert.equal(t.game.day, 3);
  assert.equal(t.game.tokens, 5);
});

test('крот: подбрасывает 2 фальшивки в дни 3–6, проверка подлинности раскрывает одну', () => {
  const t = startTable(b, 5, { mole: true });
  const mole = t.game.moleUserId!;
  const seat = t.game.players.find((p) => p.userId === mole)!.seat!;
  const fakes = availableFakes(t.game, b, seat);
  assert.ok(fakes.length >= 2);
  assert.equal(code(() => molePlant(t.game, b, { userId: mole, fakeId: fakes[0], now: at(1, 5) })), 'wrong_day');
  const other = t.users.find((u) => u !== mole)!;
  assert.equal(code(() => molePlant(t.game, b, { userId: other, fakeId: fakes[0], now: at(1, 5) })), 'not_mole');
  goto(t, b, 3);
  const r = act(t, molePlant(t.game, b, { userId: mole, fakeId: fakes[0], now: at(3, 5) }));
  // игроки видят фальшивку как обычный материал
  const del = r.events.find((e) => e.type === 'delivery');
  assert.ok(del && del.type === 'delivery' && del.delivery.via === 'plan');
  assert.ok(t.game.found.includes(fakes[0]));
  act(t, molePlant(t.game, b, { userId: mole, fakeId: fakes[1], now: at(3, 6) }));
  assert.equal(code(() => molePlant(t.game, b, { userId: mole, fakeId: fakes[2] ?? fakes[0], now: at(3, 7) })), 'no_plants');
  // криминалист проверяет первую фальшивку (бесплатно раз в 2 дня), ответ завтра
  const fz = userOf(t.game, 'forensic');
  act(t, orderRequest(t.game, b, { userId: fz, requestId: 'R5', docId: fakes[0], now: at(3, 8) }));
  assert.equal(t.game.tokens, 5 - 0);
  goto(t, b, 4);
  const v = t.game.verdicts.find((x) => x.docId === fakes[0])!;
  assert.equal(v.isFake, true);
  assert.ok(t.events.some((e) => e.type === 'private' && e.key === 'verdict' && e.userId === fz));
  // финал: криминалисту +10, кроту +10 за нераскрытую вторую фальшивку
  goto(t, b, 7);
  const inv = investigatorOf(t);
  const wrong: Answers = { who: 'P1', how: 'M1', when: 'T1', why: 'W2', mole: 'none' };
  act(t, submitGroupAccusation(t.game, b, { userId: inv, answers: wrong, key: {}, now: at(7, 5) }));
  for (const u of t.users) act(t, castSignVote(t.game, b, { userId: u, yes: true, now: at(7, 6) }));
  const s = t.game.scores!;
  assert.equal(s.personal[fz].fakesDetected, fz === mole ? 10 : 10);
  assert.equal(s.personal[mole].mole, 40 + 30 + 10);
  const reveal = t.events.filter((e) => e.type === 'reveal').map((e) => (e.type === 'reveal' ? e.text : '')).join('\n');
  assert.match(reveal, /Крот был среди вас/);
  assert.match(reveal, /День 3: подброшен материал/);
});

function investigatorOf(t: Table): string {
  return userOf(t.game, 'investigator');
}

test('крот затягивает экспертизу: заказ и плановая выдача сдвигаются на день', () => {
  const t = startTable(b, 6, { mole: true });
  const mole = t.game.moleUserId!;
  goto(t, b, 2);
  const fz = userOf(t.game, 'forensic');
  act(t, orderRequest(t.game, b, { userId: fz, requestId: 'R3', targets: ['P1'], now: at(2, 5) }));
  act(t, moleDelay(t.game, b, { userId: mole, requestId: 'R3', now: at(2, 6) }));
  assert.equal(t.game.orders.find((o) => o.requestId === 'R3')!.dueDay, 6);
  assert.equal(code(() => moleDelay(t.game, b, { userId: mole, requestId: 'R7', now: at(2, 7) })), 'delay_used');
  goto(t, b, 5);
  assert.ok(!t.game.found.includes('E12'));
  goto(t, b, 6);
  const e12 = t.game.deliveries.find((d) => d.item === 'E12')!;
  assert.equal(e12.variant, 'Б'); // виновного среди выбранных нет
  assert.equal(e12.vars?.['выбранные_лица'], 'Пётр Лунёв');

  // плановая выдача: задержка R7 сдвигает E08 с 4-го на 5-й день
  const t2 = startTable(b, 5, { mole: true });
  goto(t2, b, 3);
  act(t2, moleDelay(t2.game, b, { userId: t2.game.moleUserId!, requestId: 'R7', now: at(3, 5) }));
  goto(t2, b, 4);
  assert.ok(!t2.game.found.includes('E08'));
  goto(t2, b, 5);
  assert.ok(t2.game.found.includes('E08'));
  // служебная проверка видит вмешательство и день
  act(t2, orderRequest(t2.game, b, { userId: investigatorOf(t2), requestId: 'R4', now: at(5, 5) }));
  const e13 = t2.game.deliveries.filter((d) => d.item === 'E13');
  assert.deepEqual(e13.map((d) => d.to).sort(), ['group', 'investigator']);
  assert.equal(e13[0].variant, 'А');
  assert.equal(e13[0].vars?.['дни'], '3');
  assert.equal(e13[0].vars?.['текст_проверки'], 'Установлено вмешательство в дни: 3.');
});

test('служебная проверка без крота: вариант В, стоит 2 жетона', () => {
  const t = startTable(b, 5, { mole: false });
  goto(t, b, 5);
  const before = t.game.tokens;
  act(t, orderRequest(t.game, b, { userId: investigatorOf(t), requestId: 'R4', now: at(5, 5) }));
  assert.equal(t.game.tokens, before - 2);
  assert.equal(t.game.deliveries.find((d) => d.item === 'E13')!.variant, 'В');
});

test('отстранение верное: крот теряет способности, материалы дублируются следователю, звонок заказчику', () => {
  const t = startTable(b, 5, { mole: true });
  const mole = t.game.moleUserId!;
  const voter = t.users.find((u) => u !== mole)!;
  goto(t, b, 3);
  assert.equal(code(() => startSuspendVote(t.game, { userId: voter, targetUserId: mole, now: at(3, 5) })), 'too_early');
  goto(t, b, 4);
  act(t, startSuspendVote(t.game, { userId: voter, targetUserId: mole, now: at(4, 5) }));
  for (const u of t.users) act(t, castSuspendVote(t.game, b, { userId: u, yes: true, now: at(4, 6) }));
  assert.equal(t.game.suspension.result?.correct, true);
  assert.equal(t.game.mole.disabled, true);
  const seat = t.game.players.find((p) => p.userId === mole)!.seat!;
  assert.equal(code(() => molePlant(t.game, b, { userId: mole, fakeId: availableFakes(t.game, b, seat)[0], now: at(4, 7) })), 'mole_disabled');
  assert.equal(code(() => startSuspendVote(t.game, { userId: voter, targetUserId: mole, now: at(4, 8) })), 'suspension_used');
  // звонок заказчику уничтожает ещё не найденный E11
  act(t, moleCallBoss(t.game, b, { userId: mole, now: at(4, 9) }));
  assert.ok(t.game.destroyed.includes('E11'));
  assert.equal(code(() => moleCallBoss(t.game, b, { userId: mole, now: at(4, 10) })), 'call_used');
  // E06 уже найден, R2 доступен, но обыск пустой
  const r = act(t, orderRequest(t.game, b, { userId: investigatorOf(t), requestId: 'R2', now: at(4, 11) }));
  assert.ok(r.events.some((e) => e.type === 'group' && e.key === 'request_empty'));
  assert.ok(!t.game.found.includes('E11'));
  // новые материалы крота (если он не следователь) получает и следователь
  goto(t, b, 6);
  if (seat !== 'investigator') {
    const mine = t.game.deliveries.filter((d) => d.to === seat && d.day >= 5);
    for (const d of mine) assert.ok(t.game.deliveries.some((x) => x.via === 'copy' && x.item === d.item), d.item);
  }
});

test('отстранение ошибочное: материалы игрока на день позже, −2 жетона, −15 очков', () => {
  const t = startTable(b, 6, { mole: false });
  const target = userOf(t.game, 'analyst');
  goto(t, b, 3);
  act(t, orderRequest(t.game, b, { userId: target, requestId: 'R6', option: 'P1', now: at(3, 5) })); // ответ на 5-й день
  goto(t, b, 4);
  const tokens = t.game.tokens;
  act(t, startSuspendVote(t.game, { userId: 'u1', targetUserId: target, now: at(4, 5) }));
  for (const u of t.users) act(t, castSuspendVote(t.game, b, { userId: u, yes: u !== target, now: at(4, 6) }));
  assert.equal(t.game.suspension.result?.correct, false);
  assert.equal(t.game.tokens, tokens - 2);
  goto(t, b, 5);
  // день 5: ответ на запрос аналитика отложен до 6-го, следователь свой фрагмент получил
  assert.ok(!t.game.deliveries.some((d) => d.to === 'analyst' && d.day === 5));
  assert.ok(t.game.held.some((h) => h.to === 'analyst' && h.item === 'E14' && h.releaseDay === 6));
  assert.ok(t.game.deliveries.some((d) => d.to === 'investigator' && d.item === 'E14' && d.day === 5));
  goto(t, b, 6);
  assert.ok(t.game.deliveries.some((d) => d.to === 'analyst' && d.item === 'E14' && d.day === 6));
  assert.equal(t.game.held.length, 0);
  goto(t, b, 7);
  act(t, submitGroupAccusation(t.game, b, { userId: investigatorOf(t), answers: right(t.game), key: {}, now: at(7, 5) }));
  for (const u of t.users) act(t, castSignVote(t.game, b, { userId: u, yes: true, now: at(7, 6) }));
  assert.equal(t.game.scores!.group.falseSuspension, -15);
});

test('голосование об отстранении без большинства ничего не делает', () => {
  const t = startTable(b, 4, { mole: true });
  goto(t, b, 4);
  act(t, startSuspendVote(t.game, { userId: 'u1', targetUserId: 'u2', now: at(4, 5) }));
  for (const u of t.users) act(t, castSuspendVote(t.game, b, { userId: u, yes: u === 'u1' || u === 'u3', now: at(4, 6) }));
  assert.equal(t.game.suspension.result, undefined);
  assert.ok(t.events.some((e) => e.type === 'group' && e.key === 'suspend_failed'));
});

test('запросы: условия, задержки, выбор лица, повтор, жетоны, особые действия', () => {
  const t = startTable(b, 6, { mole: false });
  const an = userOf(t.game, 'analyst');
  const fm = userOf(t.game, 'forensic_med');
  const op = userOf(t.game, 'operative');
  assert.equal(code(() => orderRequest(t.game, b, { userId: an, requestId: 'R6', option: 'P1', now: at(1, 5) })), 'request_locked');
  assert.equal(code(() => orderRequest(t.game, b, { userId: op, requestId: 'R6', option: 'P1', now: at(1, 5) })), 'not_your_request');
  goto(t, b, 3);
  assert.ok(availableRequests(t.game, b, 'analyst').some((r) => r.id === 'R6'));
  assert.equal(code(() => orderRequest(t.game, b, { userId: an, requestId: 'R6', option: 'P3', now: at(3, 5) })), 'bad_option');
  const tokens = t.game.tokens;
  act(t, orderRequest(t.game, b, { userId: an, requestId: 'R6', option: 'P2', now: at(3, 5) })); // бесплатный документ аналитика
  assert.equal(t.game.tokens, tokens);
  act(t, orderRequest(t.game, b, { userId: an, requestId: 'R6', option: 'P1', now: at(3, 6) })); // второй за день — платный
  assert.equal(t.game.tokens, tokens - 1);
  assert.equal(code(() => orderRequest(t.game, b, { userId: an, requestId: 'R6', option: 'P1', now: at(3, 7) })), 'already_ordered');
  act(t, orderRequest(t.game, b, { userId: fm, requestId: 'R7', now: at(3, 8) })); // особое действие: бесплатно, один раз
  assert.equal(t.game.tokens, tokens - 1);
  goto(t, b, 4);
  assert.ok(t.game.found.includes('E08'));
  assert.ok(!t.game.found.includes('E15'));
  goto(t, b, 5);
  // детализация по выбору: полная аналитику, фрагмент следователю
  assert.deepEqual(deliveredTo(t.game, 'E15').sort(), ['analyst', 'investigator']);
  assert.equal(t.game.deliveries.find((d) => d.item === 'E15' && d.to === 'investigator')!.version, 'fragment');
  assert.match(t.game.deliveries.find((d) => d.item === 'E15')!.vars?.['номер'] ?? '', /^\d{4}$/);
  // жетоны кончаются
  t.game.tokens = 0;
  assert.equal(code(() => orderRequest(t.game, b, { userId: userOf(t.game, 'investigator'), requestId: 'R4', now: at(5, 5) })), 'no_tokens');
});

test('при 5 игроках запросы аналитика делает следователь, документы — по раскладке', () => {
  const t = startTable(b, 5, { mole: false });
  goto(t, b, 2);
  assert.deepEqual(deliveredTo(t.game, 'E05').sort(), ['investigator', 'operative']);
  goto(t, b, 3);
  act(t, orderRequest(t.game, b, { userId: userOf(t.game, 'investigator'), requestId: 'R6', option: 'P1', now: at(3, 5) }));
  goto(t, b, 5);
  assert.deepEqual(deliveredTo(t.game, 'E14').sort(), ['investigator', 'operative']);
});

test('санкция: обыск, заказанный не следователем, ждёт санкции', () => {
  const raw = structuredClone(b);
  raw.index.requests.get('R2')!.role = 'operative';
  const t = startTable(raw, 5, { mole: false });
  goto(t, raw, 4);
  const inv0 = userOf(t.game, 'investigator');
  act(t, openDelivery(t.game, { userId: inv0, deliveryId: t.game.deliveries[0].id, now: at(4, 2) }));
  const op = userOf(t.game, 'operative');
  const r = act(t, orderRequest(t.game, raw, { userId: op, requestId: 'R2', now: at(4, 5) }));
  const o = t.game.orders.find((x) => x.requestId === 'R2')!;
  assert.equal(o.status, 'awaiting_sanction');
  assert.ok(r.events.some((e) => e.type === 'private' && e.key === 'sanction_needed'));
  assert.equal(code(() => sanction(t.game, raw, { userId: op, orderId: o.id, approve: true, now: at(4, 6) })), 'investigator_only');
  act(t, sanction(t.game, raw, { userId: userOf(t.game, 'investigator'), orderId: o.id, approve: true, now: at(4, 7) }));
  assert.ok(t.game.found.includes('E11'));
});

test('вопросы на допросе: 2 на игрока + 4 общих в день', () => {
  const t = startTable(b, 4, { mole: false });
  const ask = (u: string, m: number) => act(t, startQuestion(t.game, b, { userId: u, charId: 'P1', question: 'Где вы были?', now: at(1, m) }));
  ask('u1', 1);
  ask('u1', 2);
  assert.deepEqual(questionsLeft(t.game, 'u1'), { personal: 0, shared: 4 });
  for (let i = 0; i < 4; i++) ask('u1', 3 + i);
  assert.equal(code(() => ask('u1', 9)), 'no_questions');
  ask('u2', 10);
  assert.equal(code(() => ask('u2', 11) && ask('u2', 12)), 'no_questions');
  assert.equal(code(() => startQuestion(t.game, b, { userId: 'u3', charId: 'P3', question: 'Кто вы?', now: at(1, 12) })), 'character_unavailable');
  assert.equal(code(() => startQuestion(t.game, b, { userId: 'u3', charId: 'P1', question: 'x'.repeat(301), now: at(1, 12) })), 'question_too_long');
  goto(t, b, 2);
  ask('u1', 1);
  assert.deepEqual(questionsLeft(t.game, 'u1'), { personal: 1, shared: 4 });
});

test('предъявление: только найденное, признание не раньше дня и только на свою улику', () => {
  const t = startTable(b, 5, { mole: false });
  assert.equal(code(() => presentItem(t.game, b, { userId: 'u1', charId: 'P1', itemId: 'E07', now: at(1, 2) })), 'item_not_found');
  goto(t, b, 3);
  act(t, orderRequest(t.game, b, { userId: userOf(t.game, 'forensic'), requestId: 'R1', now: at(3, 1) }));
  goto(t, b, 4);
  // E07 найден на 4-й день; признание A1 требует день 4
  const r = act(t, presentItem(t.game, b, { userId: 'u2', charId: 'P1', itemId: 'E07', now: at(4, 2) }));
  assert.equal(r.confession?.id, 'A1');
  assert.deepEqual(r.confession?.messages, [b.index.characters.get('P1')!.confessions[0].text]);
  const again = act(t, presentItem(t.game, b, { userId: 'u3', charId: 'P1', itemId: 'E07', now: at(4, 3) }));
  assert.equal(again.confession, null);
});

test('подсказки: 3 платных, каждая конкретнее; автоподсказка после дня без действий', () => {
  const t = startTable(b, 5, { mole: false });
  const inv = investigatorOf(t);
  const other = t.users.find((u) => u !== inv)!;
  assert.equal(code(() => requestHint(t.game, b, { userId: other, question: 'who', now: at(1, 2) })), 'investigator_only');
  const h1 = act(t, requestHint(t.game, b, { userId: inv, question: 'who', now: at(1, 2) }));
  const h2 = act(t, requestHint(t.game, b, { userId: inv, question: 'who', now: at(1, 3) }));
  assert.equal(h1.events[0].type === 'group' && h1.events[0].text, b.pub.hints.who[0]);
  assert.equal(h2.events[0].type === 'group' && h2.events[0].text, b.pub.hints.who[1]);
  act(t, requestHint(t.game, b, { userId: inv, question: 'how', now: at(1, 4) }));
  assert.equal(code(() => requestHint(t.game, b, { userId: inv, question: 'why', now: at(1, 5) })), 'no_hints');
  // день 2 прошёл без действий -> на 3-й день автоподсказка 1-го уровня по нетронутому вопросу
  goto(t, b, 2);
  const ev = goto(t, b, 3);
  const auto = ev.find((e) => e.type === 'group' && e.key === 'auto_hint');
  assert.ok(auto && auto.type === 'group' && auto.text === b.pub.hints.when[0]);
  goto(t, b, 7);
  act(t, submitGroupAccusation(t.game, b, { userId: inv, answers: right(t.game), key: {}, now: at(7, 5) }));
  for (const u of t.users) act(t, castSignVote(t.game, b, { userId: u, yes: true, now: at(7, 6) }));
  assert.equal(t.game.scores!.group.hints, -30);
});

test('рапорт: только с 5-го дня, одна попытка; обвинение: не раньше 7-го', () => {
  const t = startTable(b, 4, { mole: true });
  const inv = investigatorOf(t);
  goto(t, b, 4);
  assert.equal(code(() => submitReport(t.game, b, { userId: inv, answers: right(t.game), now: at(4, 2) })), 'too_early');
  assert.equal(code(() => submitAccusation(t.game, b, { userId: inv, answers: right(t.game), key: {}, now: at(4, 2) })), 'accusation_closed');
  goto(t, b, 5);
  act(t, submitReport(t.game, b, { userId: inv, answers: right(t.game), now: at(5, 2) }));
  assert.equal(t.game.report!.closed, 5);
  assert.ok(t.events.some((e) => e.type === 'group' && e.key === 'report_result' && e.data?.closed === 5));
  assert.equal(code(() => submitReport(t.game, b, { userId: inv, answers: right(t.game), now: at(5, 3) })), 'report_used');
  assert.equal(code(() => submitReport(t.game, b, { userId: inv, answers: { ...right(t.game), how: 'M9' }, now: at(5, 3) })), 'report_used');
});

test('группа не подписала обвинение: следователь переделывает один раз', () => {
  const t = startTable(b, 4, { mole: false });
  goto(t, b, 7);
  const inv = investigatorOf(t);
  act(t, submitGroupAccusation(t.game, b, { userId: inv, answers: { ...right(t.game), who: 'P1' }, key: {}, now: at(7, 2) }));
  for (const u of t.users) act(t, castSignVote(t.game, b, { userId: u, yes: u === inv, now: at(7, 3) }));
  assert.equal(t.game.status, 'accusation');
  assert.ok(t.events.some((e) => e.type === 'group' && e.key === 'sign_rejected'));
  act(t, submitGroupAccusation(t.game, b, { userId: inv, answers: right(t.game), key: {}, now: at(7, 4) }));
  assert.equal(t.game.status, 'closed');
  assert.equal(t.game.scores!.group.answers, 100);
});

test('доска: нити, лента времени, версии', () => {
  const t = startTable(b, 4, { mole: false });
  assert.equal(code(() => addLink(t.game, b, { userId: 'u1', a: 'E07', b: 'P1', label: 'x', now: at(1, 2) })), 'bad_link');
  act(t, addLink(t.game, b, { userId: 'u1', a: 'E02', b: 'P1', label: 'очень длинная подпись, которая не влезает в сорок символов', now: at(1, 2) }));
  assert.equal(t.game.board.links[0].label.length, 40);
  act(t, addLink(t.game, b, { userId: 'u2', a: 'P1', b: 'E02', label: 'заново', now: at(1, 3) }));
  assert.equal(t.game.board.links.length, 1);
  act(t, addTimeMark(t.game, { userId: 'u1', item: 'E02', time: '22:40', now: at(1, 4) }));
  assert.equal(code(() => addTimeMark(t.game, { userId: 'u1', item: 'E02', time: '25:00', now: at(1, 4) })), 'bad_time');
  for (let i = 0; i < 5; i++) act(t, addTheory(t.game, { userId: 'u1', text: `версия ${i}`, now: at(1, 5 + i) }));
  assert.deepEqual(t.game.board.theories.map((x) => x.text), ['версия 2', 'версия 3', 'версия 4']);
});

test('пропавший игрок: копия из архива, права следователя, отпустить, выйти', () => {
  const t = startTable(b, 5, { mole: false });
  const inv = investigatorOf(t);
  const op = userOf(t.game, 'operative');
  const others = t.users.filter((u) => u !== inv && u !== op);
  // оперативник не открывал свой материал дня 2 больше суток
  goto(t, b, 2);
  assert.equal(code(() => archiveCopy(t.game, b, { userId: inv, targetUserId: op, now: at(2, 2) })), 'nothing_to_copy');
  goto(t, b, 3, 10);
  for (const u of others) act(t, openDelivery(t.game, { userId: u, deliveryId: t.game.deliveries[0].id, now: at(3, 10) }));
  act(t, archiveCopy(t.game, b, { userId: inv, targetUserId: op, now: at(3, 11) }));
  assert.ok(t.game.deliveries.some((d) => d.via === 'archive' && d.to === 'group'));
  // следователь пропал на сутки: права переходит к последнему заходившему
  goto(t, b, 4, 14);
  assert.equal(code(() => requestHint(t.game, b, { userId: others[0], question: 'who', now: at(4, 5) })), 'investigator_only');
  act(t, openDelivery(t.game, { userId: others[0], deliveryId: t.game.deliveries[0].id, now: at(4, 14) }));
  const r = act(t, requestHint(t.game, b, { userId: others[0], question: 'who', now: at(4, 15) }));
  assert.equal(r.events[0].type, 'group');
  // переслать оригинал можно только свой материал
  const own = t.game.deliveries.find((d) => d.to === 'operative')!;
  assert.equal(code(() => forwardOriginal(t.game, { userId: others[0], deliveryId: own.id, now: at(4, 11) })), 'not_your_material');
  act(t, forwardOriginal(t.game, { userId: op, deliveryId: own.id, now: at(4, 11) }));
  assert.equal(t.game.deliveries.find((d) => d.id === own.id)!.forwarded, true);
  // следователя нет больше двух суток — его отпускают, материалы раскрываются группе
  goto(t, b, 5, 15);
  act(t, releasePlayer(t.game, b, { userId: 'u1' === inv ? others[0] : 'u1', targetUserId: inv, now: at(5, 15) }));
  assert.equal(t.game.players.find((p) => p.userId === inv)!.status, 'observer');
  goto(t, b, 6);
  assert.ok(!t.game.deliveries.some((d) => d.to === 'investigator' && d.day === 6));
  // выход через /leave
  act(t, leaveGame(t.game, b, { userId: op, now: at(6, 5) }));
  assert.equal(t.game.players.find((p) => p.userId === op)!.status, 'left');
  assert.ok(t.game.deliveries.filter((d) => d.via === 'archive').length > 1);
});

test('tick не меняет входное состояние и идемпотентен', () => {
  const t = startTable(b, 5, { mole: true });
  const before = JSON.stringify(t.game);
  const r1 = tick(t.game, b, at(3));
  assert.equal(JSON.stringify(t.game), before);
  const r2 = tick(r1.game, b, at(3, 20));
  assert.equal(r2.events.length, 0);
  assert.equal(JSON.stringify(r2.game), JSON.stringify(r1.game));
});
