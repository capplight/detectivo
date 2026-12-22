import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt } from '../src/interrogate/prompt.ts';
import { interrogate, validateAnswer, MODEL } from '../src/interrogate/run.ts';
import { usageUsd, RULES } from '../src/game/engine.ts';
import { sample, startTable, goto, at, fakeClient, reply, act, type Table } from './helpers.ts';
import type { CaseBundle } from '../src/case/load.ts';

const b = sample();

function secretStrings(bundle: CaseBundle): string[] {
  const s = bundle.secret;
  return [
    ...s.timeline_truth.map((x) => x.event),
    ...s.reveal.map((x) => x.text).filter((x) => !x.includes('{{')),
    ...s.false_versions.map((x) => x.text),
    s.mole_knows?.dangerous_early ?? '',
    ...bundle.pub.characters.flatMap((c) => c.confessions.map((a) => a.text)),
  ].filter((x) => x.length > 20);
}

test('промпт допроса не содержит разгадки и признаний ни в один день', () => {
  const allFacts = new Set(b.pub.characters.flatMap((c) => c.knows.map((f) => f.id)));
  for (const c of b.pub.characters) {
    for (let day = 1; day <= 7; day++) {
      for (const unlocked of [new Set<string>(), allFacts]) {
        const p = buildPrompt(b.pub, c.id, { day, unlockedFacts: unlocked, firedConfessions: new Set(), allConditional: true });
        for (const s of secretStrings(b)) assert.ok(!p.fullText.includes(s), `${c.id} день ${day}: утечка`);
        for (const w of ['solution', 'true_links', 'culprit', 'истина', 'mole']) assert.ok(!p.fullText.toLowerCase().includes(w));
        for (const id of ['V1', 'V2', 'M2', 'W1', 'T2']) assert.ok(!new RegExp(`\\b${id}\\b`).test(p.fullText), id);
      }
    }
  }
});

test('промпт: факты по дню, закрытые факты, ложь до признания, условные темы', () => {
  const ctx = { unlockedFacts: new Set<string>(), firedConfessions: new Set<string>() };
  const d1 = buildPrompt(b.pub, 'P1', { ...ctx, day: 1, question: 'Где вы были ночью?' });
  assert.deepEqual(d1.allowedFacts, ['F101', 'F102']);
  assert.deepEqual(d1.allowedLies, ['L101']);
  const d3 = buildPrompt(b.pub, 'P1', { ...ctx, day: 3, question: 'Из-за чего была ссора?' });
  assert.deepEqual(d3.allowedFacts, ['F101', 'F102', 'F103']);
  const after = buildPrompt(b.pub, 'P1', { day: 4, unlockedFacts: new Set(['F104']), firedConfessions: new Set(['A1']), question: 'Что видели?' });
  assert.deepEqual(after.allowedFacts, ['F101', 'F102', 'F104']);
  assert.deepEqual(after.allowedLies, []);
  // кэшируемая часть одинакова для разных дней
  assert.equal(d1.system[0].text, d3.system[0].text);
  assert.deepEqual(d1.system[0].cache_control, { type: 'ephemeral' });
});

function table(): Table {
  return startTable(b, 5, { mole: true });
}

test('вызов Claude: модель, бета-заголовок, fallbacks, effort, формат; ответ ИИ записывается', async () => {
  const t = table();
  const client = fakeClient([reply('Я был в радиорубке, принимал сводку в 21:30.', ['F101'], { lies: ['L101'], nervous: 'тема: ссора' })]);
  const out = await interrogate({ client, bundle: b, game: t.game, userId: 'u1', charId: 'P1', question: 'Где вы были вечером?', now: at(1, 5) });
  assert.equal(out.reply.source, 'ai');
  assert.deepEqual(out.reply.facts, ['F101']);
  const p = client.calls[0];
  assert.equal(p.model, MODEL);
  assert.equal(p.model, 'claude-opus-5-5');
  assert.deepEqual(p.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(p.fallbacks, 'default');
  assert.equal(p.output_config.effort, 'low');
  assert.equal(p.output_config.format.type, 'json_schema');
  assert.equal(p.thinking, undefined);
  // в запросе к API нет разгадки
  const wire = JSON.stringify(p);
  for (const s of secretStrings(b)) assert.ok(!wire.includes(s));
  // история и расход
  const it = out.game.interrogations.P1;
  assert.equal(it.history.length, 1);
  assert.equal(it.history[0].source, 'ai');
  assert.equal(out.game.cost.inputTokens, 3900);
  assert.ok(Math.abs(out.game.cost.usd - (3900 * 4 + 250 * 20) / 1e6) < 1e-9);
  assert.equal(out.game.questions.personal.u1, 1);
});

test('чужой факт или имя вне словаря: одна повторная попытка', async () => {
  const t = table();
  const client = fakeClient([reply('Это сделал Василий Пупкин.', ['F999']), reply('Аркадий Крылову я сводку отдал в 21:30.', ['F101'])]);
  const out = await interrogate({ client, bundle: b, game: t.game, userId: 'u1', charId: 'P1', question: 'Кто это сделал?', now: at(1, 5) });
  assert.equal(out.reply.source, 'ai');
  assert.equal(out.reply.attempts, 2);
  assert.ok(out.reply.problems.some((x) => x.includes('F999')));
  assert.ok(out.reply.problems.some((x) => x.includes('Василий')));
  assert.equal(client.calls.length, 2);
  // обе попытки оплачены
  assert.equal(out.game.cost.inputTokens, 7800);
});

test('две плохие попытки: готовая отговорка персонажа', async () => {
  const t = table();
  const bad = reply('Это было 12.09 в 23:59 у Петрова.', []);
  const client = fakeClient([bad]);
  const out = await interrogate({ client, bundle: b, game: t.game, userId: 'u1', charId: 'P1', question: 'А деньги станции?', now: at(1, 5) });
  assert.equal(out.reply.source, 'fallback');
  assert.equal(out.reply.messages[0], b.index.characters.get('P1')!.avoid[0].reply);
  const out2 = await interrogate({ client, bundle: b, game: out.game, userId: 'u1', charId: 'P1', question: 'Что видели?', now: at(1, 6) });
  assert.equal(out2.reply.messages[0], 'Я всё сказал.');
});

test('отказ модели (refusal) и ошибка API тоже ведут к повтору и отговорке', async () => {
  const t = table();
  const client = fakeClient([reply('', [], { stop_reason: 'refusal' }), new Error('network')]);
  const out = await interrogate({ client, bundle: b, game: t.game, userId: 'u1', charId: 'P2', question: 'Что вы делали?', now: at(1, 5) });
  assert.equal(out.reply.source, 'fallback');
  assert.ok(out.reply.problems.includes('stop_reason refusal'));
  assert.equal(client.calls.length, 2);
});

test('валидатор: длина, ложь, даты и падежи', () => {
  const p = buildPrompt(b.pub, 'P2', { day: 2, unlockedFacts: new Set(), firedConfessions: new Set(), question: 'Где катер?' });
  const ok = validateAnswer(b.pub, p, { answer: 'Катер Буревестник стоял у причала до утра 11.09.2031, Олегу Седых было не до нас.', facts: ['F203'], lies: [], dont_know: false, nervous: '' });
  assert.deepEqual(ok.problems, []);
  const long = validateAnswer(b.pub, p, { answer: 'а'.repeat(601), facts: [], lies: ['L999'], dont_know: false, nervous: '' });
  assert.ok(long.problems.includes('длинный ответ'));
  assert.ok(long.problems.includes('чужая ложь L999'));
});

test('предъявление улики: признание выдаёт сервер дословно, ИИ не вызывается', async () => {
  const t = table();
  goto(t, b, 3);
  const client = fakeClient([reply('не должен вызываться')]);
  const out = await interrogate({ client, bundle: b, game: t.game, userId: 'u2', charId: 'P3', presentItemId: 'E06', now: at(3, 5) });
  assert.equal(out.reply.source, 'confession');
  assert.deepEqual(out.reply.messages, [b.index.characters.get('P3')!.confessions[0].text]);
  assert.equal(client.calls.length, 0);
  assert.ok(out.game.fired.includes('A3'));
  // если условие не сработало — отвечает ИИ, предъявленный материал есть в промпте
  const client2 = fakeClient([reply('Это просто бумага.', [])]);
  const out2 = await interrogate({ client: client2, bundle: b, game: out.game, userId: 'u2', charId: 'P1', presentItemId: 'E02', now: at(3, 6) });
  assert.equal(out2.reply.source, 'ai');
  assert.match(client2.calls[0].messages[0].content, /Протокол осмотра радиорубки/);
});

test('длинное признание делится на два сообщения', async () => {
  const t = table();
  goto(t, b, 6);
  t.game.found.push('E10');
  const out = await interrogate({ client: fakeClient([reply('x')]), bundle: b, game: t.game, userId: 'u1', charId: 'P2', presentItemId: 'E10', now: at(6, 5) });
  assert.equal(out.reply.source, 'confession');
  assert.equal(out.reply.messages.length, 2);
});

test('повтор запретной темы: на третий раз «я всё сказал» без ИИ', async () => {
  let t = table();
  const client = fakeClient([reply('Нормальный ответ.', [])]);
  let g = t.game;
  const sources: string[] = [];
  for (let i = 0; i < 3; i++) {
    const out = await interrogate({ client, bundle: b, game: g, userId: `u${i + 1}`, charId: 'P1', question: 'Куда делись деньги станции?', now: at(1, 5 + i) });
    g = out.game;
    sources.push(out.reply.source);
  }
  assert.deepEqual(sources, ['ai', 'ai', 'stonewall']);
  assert.equal(client.calls.length, 2);
  void t;
});

test('потолок цены $2.5: уведомление владельцу, дальше только готовые ответы', async () => {
  const t = table();
  // один вопрос стоит (500000*4 + 10000*20)/1e6 = $2.2
  const client = fakeClient([reply('Я был в радиорубке.', [], { input: 500_000, output: 10_000 })]);
  let g = t.game;
  const o1 = await interrogate({ client, bundle: b, game: g, userId: 'u1', charId: 'P1', question: 'Где вы были?', now: at(1, 5) });
  assert.equal(o1.game.cost.capped, false);
  const o2 = await interrogate({ client, bundle: b, game: o1.game, userId: 'u1', charId: 'P1', question: 'А потом?', now: at(1, 6) });
  assert.equal(o2.game.cost.capped, true);
  assert.ok(o2.events.some((e) => e.type === 'owner' && e.key === 'cost_cap'));
  const o3 = await interrogate({ client, bundle: b, game: o2.game, userId: 'u2', charId: 'P1', question: 'Ещё вопрос?', now: at(1, 7) });
  assert.equal(o3.reply.source, 'cap');
  assert.equal(client.calls.length, 2);
  assert.ok(!o3.events.some((e) => e.type === 'owner'));
  g = o3.game;
  assert.ok(g.cost.usd >= RULES.costCapUsd);
});

test('цена: $4 / $20 за миллион, кэш дешевле', () => {
  assert.equal(usageUsd({ inputTokens: 1_000_000, outputTokens: 0 }), 4);
  assert.equal(usageUsd({ inputTokens: 0, outputTokens: 1_000_000 }), 20);
  assert.ok(Math.abs(usageUsd({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 }) - 0.4) < 1e-9);
});

test('квота вопросов действует и на допрос через ИИ', async () => {
  const t = table();
  const client = fakeClient([reply('Да.', [])]);
  let g = t.game;
  for (let i = 0; i < 6; i++) g = (await interrogate({ client, bundle: b, game: g, userId: 'u1', charId: 'P2', question: `Вопрос ${i}?`, now: at(1, 5 + i) })).game;
  await assert.rejects(interrogate({ client, bundle: b, game: g, userId: 'u1', charId: 'P2', question: 'Ещё?', now: at(1, 20) }), /no_questions/);
  void act;
});
