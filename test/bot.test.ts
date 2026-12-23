// Бот целиком на поддельных обновлениях Telegram: без сети, Redis в памяти, Claude поддельный.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Bot, type TgUpdate } from '../src/tg/bot.ts';
import type { TgApi } from '../src/tg/api.ts';
import { MemoryKv } from '../src/store/kv.ts';
import { RedisStore } from '../src/store/redis.ts';
import { uploadCase, clearCaseCache } from '../src/case/remote.ts';
import { webhookHandler, tickHandler } from '../server/http.ts';
import { SAMPLE_DIR, ROOT, fakeClient, reply, T0, DAY } from './helpers.ts';
import type { BoardAssets } from '../src/tg/board.ts';

interface Sent {
  method: string;
  params: Record<string, any>;
}

function fakeTg(): TgApi & { sent: Sent[]; pollSeq: number } {
  const sent: Sent[] = [];
  let msg = 100;
  const api = {
    sent,
    pollSeq: 0,
    async call(method: string, params: Record<string, unknown>) {
      sent.push({ method, params: params as Record<string, any> });
      if (method === 'sendPoll') return { message_id: ++msg, poll: { id: `poll${++api.pollSeq}` } };
      if (method === 'getMe') return { username: 'test_bot' };
      return { message_id: ++msg };
    },
    async upload(method: string, params: Record<string, unknown>, field: string, file: { data: Uint8Array }) {
      sent.push({ method, params: { ...(params as Record<string, any>), [field]: `<${file.data.length} bytes>` } });
      return { message_id: ++msg };
    },
  };
  return api as never;
}

const nm = (p: string) => readFileSync(join(ROOT, 'node_modules', p));
const assets: BoardAssets = {
  wasm: nm('@resvg/resvg-wasm/index_bg.wasm'),
  fonts: [
    { name: 'PTL', data: nm('@fontsource/pt-sans/files/pt-sans-latin-400-normal.woff'), weight: 400 },
    { name: 'PTC', data: nm('@fontsource/pt-sans/files/pt-sans-cyrillic-400-normal.woff'), weight: 400 },
    { name: 'PTL', data: nm('@fontsource/pt-sans/files/pt-sans-latin-700-normal.woff'), weight: 700 },
    { name: 'PTC', data: nm('@fontsource/pt-sans/files/pt-sans-cyrillic-700-normal.woff'), weight: 700 },
  ],
};

const GROUP = -1001;
const OWNER = 1;
const users = [1, 2, 3, 4].map((id) => ({ id, first_name: `Игрок${id}` }));

async function setup(opts: { ownerId?: string; board?: boolean; claude?: ReturnType<typeof fakeClient> } = {}) {
  clearCaseCache();
  const kv = new MemoryKv();
  await uploadCase(kv, SAMPLE_DIR, 'sample');
  const tg = fakeTg();
  let now = T0;
  const bot = new Bot({
    tg,
    kv,
    store: new RedisStore(kv),
    claude: opts.claude ?? fakeClient([reply('Я был в радиорубке, принимал сводку в 21:30.', ['F101'])]),
    now: () => now,
    ownerId: opts.ownerId,
    botUsername: 'test_bot',
    boardAssets: opts.board ? async () => assets : undefined,
    sleep: async () => undefined,
  });
  let uid = 1;
  const msg = (from: number, chat: number, text: string, extra: Record<string, unknown> = {}): TgUpdate => ({
    update_id: uid++,
    message: { message_id: uid, chat: { id: chat, type: chat < 0 ? 'supergroup' : 'private' }, from: users.find((u) => u.id === from) ?? { id: from, first_name: 'X' }, text, ...extra },
  });
  const cb = (from: number, chat: number, data: string): TgUpdate => ({
    update_id: uid++,
    callback_query: { id: `cb${uid}`, from: users.find((u) => u.id === from)!, data, message: { message_id: 1, chat: { id: chat, type: chat < 0 ? 'supergroup' : 'private' } } },
  });
  const texts = (chat: number) => tg.sent.filter((s) => s.method === 'sendMessage' && s.params.chat_id == chat).map((s) => String(s.params.text));
  const buttons = (chat: number) =>
    tg.sent
      .filter((s) => s.params.chat_id == chat && s.params.reply_markup)
      .flatMap((s) => (s.params.reply_markup.inline_keyboard as any[][]).flat())
      .map((b) => b.callback_data ?? b.url);
  return { kv, tg, bot, msg, cb, texts, buttons, setNow: (t: number) => (now = t), store: new RedisStore(kv) };
}

/** Открыть дело, впустить 4 игроков, начать. */
async function startGame(s: Awaited<ReturnType<typeof setup>>) {
  await s.bot.handle(s.msg(OWNER, GROUP, '/newcase'));
  const join = s.buttons(GROUP).find((x) => x?.startsWith('https://t.me/test_bot?start='))!;
  const gameId = join.split('=')[1];
  for (const u of users) {
    await s.bot.handle(s.msg(u.id, u.id, `/start ${gameId}`));
    await s.bot.handle(s.cb(u.id, u.id, `j:${gameId}`));
  }
  await s.bot.handle(s.msg(OWNER, GROUP, '/begin'));
  return gameId;
}

test('открытие дела: предупреждение о теме, вступление через личку, раздача ролей', async () => {
  const s = await setup();
  const gameId = await startGame(s);
  const g = (await s.store.get(gameId))!.game;
  assert.equal(g.status, 'running');
  assert.match(s.texts(GROUP)[0], /Это игра о расследовании убийства/);
  // в личке: предупреждение до вступления и роль после
  for (const u of users) {
    const t = s.texts(u.id);
    assert.match(t[0], /Натуралистичных подробностей нет/);
    assert.ok(t.some((x) => x.startsWith('Ваша роль:')));
  }
  // материалы только в личку: в группе нет текста документов, только уведомление
  assert.ok(!s.texts(GROUP).some((x) => x.includes('Дежурному.')));
  assert.ok(s.texts(GROUP).some((x) => x.startsWith('День 1 из 7.')));
  assert.ok(s.texts(1).some((x) => x.startsWith('Поступил материал: E01')));
});

test('папка: документ без служебной шапки, фрагмент из своего файла, переслать оригинал', async () => {
  const s = await setup();
  const gameId = await startGame(s);
  const g = (await s.store.get(gameId))!.game;
  const inv = g.players.find((p) => p.seat === 'investigator')!;
  const id = Number(inv.userId);
  const e01 = g.deliveries.find((d) => d.item === 'E01')!;
  await s.bot.handle(s.cb(id, id, `o:${e01.id}`));
  const doc = s.texts(id).at(-1)!;
  assert.match(doc, /Аркадия Крылова/);
  assert.match(doc, /11\.09\.2031/); // {{дата_выдачи}}
  assert.ok(!doc.includes('**Выдача:**') && !doc.includes('Выдача:'));
  const frag = g.deliveries.find((d) => d.item === 'E03' && d.to === 'investigator')!;
  await s.bot.handle(s.cb(id, id, `o:${frag.id}`));
  assert.match(s.texts(id).at(-1)!, /Фрагмент: вывод[\s\S]*смерть наступила вечером/);
  await s.bot.handle(s.cb(id, id, `f:${frag.id}`));
  assert.match(s.texts(GROUP).at(-1)!, /^Оригинал от Игрок/);
});

test('допрос: карточка, вопрос ответом на неё, ответ персонажа; предъявление', async () => {
  const s = await setup();
  await startGame(s);
  await s.bot.handle(s.msg(2, GROUP, '/ask'));
  assert.ok(s.buttons(GROUP).includes('a:P1'));
  await s.bot.handle(s.cb(2, GROUP, 'a:P1'));
  const card = s.tg.sent.filter((x) => x.method === 'sendMessage' && x.params.chat_id == GROUP).at(-1)!;
  assert.match(String(card.params.text), /^Допрос: Пётр Лунёв/);
  const cardId = 100 + s.tg.sent.indexOf(card) + 1; // message_id из подделки
  void cardId;
  const askKey = [...s.kv.data.keys()].find((k) => k.startsWith(`ask:${GROUP}:`))!;
  const msgId = Number(askKey.split(':')[2]);
  await s.bot.handle(s.msg(2, GROUP, 'Где вы были вечером?', { reply_to_message: { message_id: msgId, from: { id: 999, username: 'test_bot' } } }));
  assert.equal(s.texts(GROUP).at(-1), 'Пётр Лунёв: Я был в радиорубке, принимал сводку в 21:30.');
  // предъявление: признания нет — отвечает ИИ
  await s.bot.handle(s.cb(3, GROUP, 'p:P1'));
  assert.ok(s.buttons(GROUP).includes('pi:P1:E01'));
  await s.bot.handle(s.cb(3, GROUP, 'pi:P1:E01'));
  assert.match(s.texts(GROUP).at(-1)!, /^Пётр Лунёв: /);
});

test('запрос с выбором лиц и смена дня по времени: ответ приходит в личку', async () => {
  const s = await setup();
  const gameId = await startGame(s);
  s.setNow(T0 + DAY * 24 * 48 + 1000); // обычный режим: день = сутки; второй день
  let g = (await s.store.get(gameId))!.game;
  const ex = g.players.find((p) => p.seat === 'expert')!;
  const id = Number(ex.userId);
  s.setNow(T0 + 24 * 3600_000 + 1000);
  await s.bot.handle(s.msg(id, id, '/request'));
  assert.ok(s.buttons(id).includes('r:R3'));
  await s.bot.handle(s.cb(id, id, 'r:R3'));
  await s.bot.handle(s.cb(id, id, 'rt:R3:P2'));
  await s.bot.handle(s.cb(id, id, 'rd:R3'));
  g = (await s.store.get(gameId))!.game;
  assert.equal(g.day, 2);
  assert.deepEqual(g.orders.find((o) => o.requestId === 'R3')?.targets, ['P2']);
  assert.ok(s.texts(GROUP).some((x) => x.startsWith('Запрос принят: Сравнение образцов')));
  // cron двигает время без входящих сообщений
  s.setNow(T0 + 4 * 24 * 3600_000 + 1000);
  const n = await s.bot.tickAll();
  assert.equal(n, 1);
  g = (await s.store.get(gameId))!.game;
  assert.equal(g.day, 5);
  assert.ok(s.texts(id).some((x) => x.startsWith('Поступил материал: E12')));
});

test('отстранение: опрос в группе, ответы через poll_answer, закрытие по времени', async () => {
  const s = await setup();
  const gameId = await startGame(s);
  s.setNow(T0 + 3 * 24 * 3600_000 + 1000); // день 4
  await s.bot.handle(s.msg(1, GROUP, '/suspend'));
  await s.bot.handle(s.cb(1, GROUP, 's:2'));
  const poll = s.tg.sent.find((x) => x.method === 'sendPoll')!;
  assert.equal(poll.params.is_anonymous, false);
  assert.match(poll.params.question, /Отстранить Игрок2/);
  await s.bot.handle({ update_id: 900, poll_answer: { poll_id: 'poll1', user: users[0], option_ids: [1] } });
  // остальные не голосуют — опрос закрывается по времени (2 часа)
  s.setNow(T0 + 3 * 24 * 3600_000 + 3 * 3600_000);
  await s.bot.tickAll();
  assert.ok(s.tg.sent.some((x) => x.method === 'stopPoll'));
  assert.ok(s.texts(GROUP).some((x) => x.startsWith('Отстранение не поддержано')));
  const g = (await s.store.get(gameId))!.game;
  assert.equal(g.suspension.used, true);
});

test('рапорт и обвинение через форму в личке, раскрытие по частям', async () => {
  const s = await setup({ claude: fakeClient([reply('Да.')]) });
  const gameId = await startGame(s);
  let g = (await s.store.get(gameId))!.game;
  const inv = Number(g.players.find((p) => p.seat === 'investigator')!.userId);
  s.setNow(T0 + 6 * 24 * 3600_000 + 1000); // день 7
  const fill = async (u: number, kind: string, mole: string) => {
    await s.bot.handle(s.msg(u, u, '/accuse'));
    await s.bot.handle(s.cb(u, u, `fs:${kind}`));
    for (const [step, v] of [['who', 'P2'], ['how', 'M2'], ['when', 'T2'], ['why', 'W1'], ['mole', mole], ['kwho', '-'], ['khow', '-']])
      await s.bot.handle(s.cb(u, u, `fa:${step}:${v}`));
  };
  g = (await s.store.get(gameId))!.game;
  const mole = g.moleUserId ?? 'none';
  await fill(inv, 'group', mole);
  const poll = s.tg.sent.filter((x) => x.method === 'sendPoll').at(-1)!;
  assert.match(poll.params.question, /Подписываемся/);
  assert.ok(s.texts(GROUP).some((x) => x.startsWith('Следователь подал обвинение группы')));
  for (const u of users) await s.bot.handle({ update_id: 1000 + u.id, poll_answer: { poll_id: 'poll1', user: u, option_ids: [0] } });
  g = (await s.store.get(gameId))!.game;
  assert.equal(g.status, 'closed');
  const group = s.texts(GROUP);
  assert.ok(group.some((x) => x.startsWith('Начальника станции отравила')));
  assert.ok(group.some((x) => x.includes('Группа: 100')));
  // партия закрыта — чат свободен для нового дела
  assert.equal(await s.store.findByChat(String(GROUP)), null);
});

test('/whoami и /gm: без OWNER_ID выключены, с ним — только для владельца', async () => {
  const s = await setup();
  await s.bot.handle(s.msg(7, 7, '/whoami'));
  assert.equal(s.texts(7).at(-1), 'Ваш Telegram id: 7');
  await s.bot.handle(s.msg(1, 1, '/gm state'));
  assert.match(s.texts(1).at(-1)!, /выключены: не задан OWNER_ID/);
  const s2 = await setup({ ownerId: '1' });
  const gameId = await startGame(s2);
  await s2.bot.handle(s2.msg(2, GROUP, '/gm next'));
  assert.equal((await s2.store.get(gameId))!.game.day, 1);
  await s2.bot.handle(s2.msg(1, GROUP, '/gm next'));
  await s2.bot.handle(s2.msg(1, GROUP, '/tokens'));
  assert.equal((await s2.store.get(gameId))!.game.day, 2);
  await s2.bot.handle(s2.msg(1, GROUP, '/gm fast 30'));
  assert.equal((await s2.store.get(gameId))!.game.dayMs, 30 * 60_000);
  await s2.bot.handle(s2.msg(1, GROUP, '/gm end'));
  assert.equal(await s2.store.get(gameId), null);
  // ускоренный режим при открытии — только владелец
  await s2.bot.handle(s2.msg(2, GROUP, '/newcase fast 30'));
  assert.match(s2.texts(GROUP).at(-1)!, /только владелец/);
});

test('доска: PNG отправляется и закрепляется, потом перерисовывается на месте', async () => {
  const s = await setup({ board: true });
  await startGame(s);
  const photo = s.tg.sent.find((x) => x.method === 'sendPhoto')!;
  assert.match(photo.params.photo, /^<\d+ bytes>$/);
  assert.ok(s.tg.sent.some((x) => x.method === 'pinChatMessage'));
  s.setNow(T0 + 10 * 60_000);
  await s.bot.handle(s.msg(2, GROUP, '/link E01 P1 сообщил радист'));
  assert.ok(s.tg.sent.some((x) => x.method === 'editMessageMedia'));
});

test('ошибки ядра превращаются в понятные сообщения', async () => {
  const s = await setup();
  await startGame(s);
  await s.bot.handle(s.msg(2, GROUP, '/link E99 P1 нет такого'));
  assert.equal(s.texts(GROUP).at(-1), 'Нить можно протянуть только между найденными материалами и лицами.');
  await s.bot.handle(s.msg(2, GROUP, '/newcase'));
  assert.equal(s.texts(GROUP).at(-1), 'В этом чате уже есть открытое дело.');
});

// ───────────── HTTP ─────────────
function fakeReq(method: string, headers: Record<string, string>, body: string): IncomingMessage {
  const r = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage;
  Object.assign(r, { method, headers });
  return r;
}
function fakeRes(): ServerResponse & { status?: number; body?: string } {
  const res: any = { headers: {}, setHeader(k: string, v: string) { this.headers[k] = v; }, end(b?: string) { this.body = b; this.status = this.statusCode; } };
  return res;
}

test('вебхук: без секрета 401, с секретом 200 и обработка в фоне', async () => {
  const handled: unknown[] = [];
  const bg: Promise<unknown>[] = [];
  const h = webhookHandler({ secret: 's3cret', handle: async (u) => void handled.push(u), waitUntil: (p) => void bg.push(p) });
  const r1 = fakeRes();
  await h(fakeReq('POST', {}, '{}'), r1);
  assert.equal(r1.status, 401);
  const r2 = fakeRes();
  await h(fakeReq('POST', { 'x-telegram-bot-api-secret-token': 'wrong' }, '{}'), r2);
  assert.equal(r2.status, 401);
  const r3 = fakeRes();
  await h(fakeReq('POST', { 'x-telegram-bot-api-secret-token': 's3cret' }, '{"update_id":5}'), r3);
  assert.equal(r3.status, 200);
  await Promise.all(bg);
  assert.deepEqual(handled, [{ update_id: 5 }]);
  const r4 = fakeRes();
  await h(fakeReq('GET', {}, ''), r4);
  assert.equal(r4.status, 405);
  const noSecret = webhookHandler({ secret: undefined, handle: async () => undefined });
  const r5 = fakeRes();
  await noSecret(fakeReq('POST', { 'x-telegram-bot-api-secret-token': '' }, '{}'), r5);
  assert.equal(r5.status, 401);
});

test('tick: только с Bearer CRON_SECRET', async () => {
  const h = tickHandler({ secret: 'c', run: async () => 3 });
  const r1 = fakeRes();
  await h(fakeReq('POST', {}, ''), r1);
  assert.equal(r1.status, 401);
  const r2 = fakeRes();
  await h(fakeReq('POST', { authorization: 'Bearer c' }, ''), r2);
  assert.equal(r2.status, 200);
  assert.equal(r2.body, 'games 3');
});
