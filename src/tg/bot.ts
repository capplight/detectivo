// Логика бота: обновление Telegram -> функции ядра -> сообщения. Всё внешнее (Telegram, Redis, Claude,
// время, доска) передаётся через deps, поэтому тесты идут без сети.
import type { CaseBundle } from '../case/load.ts';
import { QUESTIONS, type Question } from '../case/schema.ts';
import { documentBody, pickVariant, fillPlaceholders } from '../case/docs.ts';
import { loadCaseFromKv, docText, CK } from '../case/remote.ts';
import * as E from '../game/engine.ts';
import { GameError, type Game, type GameEvent, type Result, type Delivery, type Answers } from '../game/types.ts';
import { interrogate, type ClaudeClient } from '../interrogate/run.ts';
import { update as updateStore, VersionConflictError } from '../store/store.ts';
import type { RedisStore } from '../store/redis.ts';
import type { Kv } from '../store/kv.ts';
import { chunks, plainText, type TgApi, type Keyboard } from './api.ts';
import { renderBoard, type BoardAssets } from './board.ts';
import { WARNING, SEAT_NAME, SEAT_ABOUT, QUESTION_NAME, RULES_TEXT, errorText } from './texts.ts';

export interface BotDeps {
  tg: TgApi;
  store: RedisStore;
  kv: Kv;
  claude: ClaudeClient | null;
  now: () => number;
  /** Telegram id владельца (OWNER_ID); без него /gm выключены */
  ownerId?: string;
  botUsername: string;
  /** сценарий по умолчанию для /newcase */
  defaultCaseId?: string;
  boardAssets?: () => Promise<BoardAssets>;
  sleep: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

// ───────────── типы обновлений (только нужные поля) ─────────────
interface TgUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}
interface TgMessage {
  message_id: number;
  chat: { id: number; type: string };
  from?: TgUser;
  text?: string;
  reply_to_message?: { message_id: number; from?: TgUser };
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; from: TgUser; data?: string; message?: { message_id: number; chat: { id: number; type: string } } };
  poll_answer?: { poll_id: string; user?: TgUser; option_ids: number[] };
}

const K = {
  user: (u: string) => `u:${u}`,
  ask: (chat: string, msg: number) => `ask:${chat}:${msg}`,
  poll: (id: string) => `poll:${id}`,
  meta: (g: string) => `bm:${g}`,
  form: (u: string) => `form:${u}`,
  sel: (u: string) => `sel:${u}`,
};
const WEEK = 8 * 24 * 3600;
const BOARD_EVERY_MS = 2 * 60 * 1000;

interface BotMeta {
  boardMsgId?: number;
  boardAt?: number;
  boardDirty?: boolean;
  polls: { id: string; kind: 'suspend' | 'sign'; openedAt: number; msgId: number }[];
}

interface Form {
  kind: 'personal' | 'group' | 'report';
  step: number;
  answers: Partial<Answers>;
  key: { who?: string; how?: string };
}

/** Без ключа ИИ допрос отвечает готовыми отговорками персонажей. */
const NO_CLAUDE: ClaudeClient = {
  beta: { messages: { parse: (() => Promise.reject(new Error('нет ключа ИИ'))) as unknown as ClaudeClient['beta']['messages']['parse'] } },
};

const nameOf = (u: TgUser) => [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || `id${u.id}`;
const btn = (text: string, data: string) => ({ text: text.slice(0, 60), callback_data: data });
const rows = <T>(arr: T[], n: number): T[][] => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

export class Bot {
  readonly d: BotDeps;
  constructor(deps: BotDeps) {
    this.d = deps;
  }

  // ───────────── отправка ─────────────
  async send(chatId: string | number, text: string, keyboard?: Keyboard): Promise<number | undefined> {
    let last: number | undefined;
    const parts = chunks(text);
    for (let i = 0; i < parts.length; i++) {
      const markup = i === parts.length - 1 && keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {};
      try {
        const m = await this.d.tg.call<{ message_id: number }>('sendMessage', { chat_id: chatId, text: parts[i], ...markup });
        last = m?.message_id;
      } catch (e) {
        this.d.log?.(`sendMessage ${chatId}: ${(e as Error).message}`);
      }
    }
    return last;
  }

  isOwner(userId: number | string): boolean {
    return !!this.d.ownerId && String(userId) === this.d.ownerId;
  }

  async meta(gameId: string): Promise<BotMeta> {
    const raw = await this.d.kv.get(K.meta(gameId));
    return raw ? (JSON.parse(raw) as BotMeta) : { polls: [] };
  }
  async saveMeta(gameId: string, m: BotMeta): Promise<void> {
    await this.d.kv.set(K.meta(gameId), JSON.stringify(m), { ex: 40 * 24 * 3600 });
  }

  async bundle(g: Game): Promise<CaseBundle> {
    const b = await loadCaseFromKv(this.d.kv, g.caseId, this.d.now());
    if (!b) throw new GameError('no_case');
    return b;
  }

  /** Применить действие к партии: сначала сдвинуть время, затем действие; сохранить; разослать события. */
  async act<X = unknown>(gameId: string, fn: (g: Game, b: CaseBundle) => (Result & X) | Promise<Result & X>): Promise<(Result & X) | null> {
    let b: CaseBundle | null = null;
    const now = this.d.now();
    const res = await updateStore(this.d.store, gameId, async (g) => {
      b ??= await this.bundle(g);
      const t = E.tick(g, b, now);
      const r = await fn(t.game, b);
      return { ...r, events: [...t.events, ...r.events] };
    });
    if (b) await this.emit(res.game, b, res.events);
    return res;
  }

  // ───────────── вход ─────────────
  async handle(u: TgUpdate): Promise<void> {
    this.d.log?.(`update ${u.update_id}: ${u.message ? `message ${u.message.chat.type} ${u.message.text?.split(' ')[0] ?? '-'}` : u.callback_query ? 'callback' : u.poll_answer ? 'poll' : 'other'}`);
    try {
      if (u.message?.text) await this.onMessage(u.message);
      else if (u.callback_query) await this.onCallback(u.callback_query);
      else if (u.poll_answer) await this.onPoll(u.poll_answer);
    } catch (e) {
      const chat = u.message?.chat.id ?? u.callback_query?.message?.chat.id ?? u.callback_query?.from.id;
      if (e instanceof GameError) {
        if (chat) await this.send(chat, e.code === 'no_case' ? 'Сценарий не загружен на сервер.' : errorText(e.code));
      } else if (e instanceof VersionConflictError) {
        if (chat) await this.send(chat, 'Слишком много действий одновременно. Повторите.');
      } else {
        this.d.log?.(`ошибка: ${(e as Error).stack ?? e}`);
        if (chat) await this.send(chat, 'Внутренняя ошибка. Действие не выполнено.');
      }
    } finally {
      if (u.callback_query) await this.d.tg.call('answerCallbackQuery', { callback_query_id: u.callback_query.id }).catch(() => undefined);
    }
  }

  async gameOfUser(userId: number | string): Promise<string | null> {
    return this.d.kv.get(K.user(String(userId)));
  }

  async onMessage(m: TgMessage): Promise<void> {
    const text = m.text!.trim();
    const from = m.from;
    if (!from) return;
    const priv = m.chat.type === 'private';
    const [cmdRaw, ...rest] = text.split(/\s+/);
    const cmd = cmdRaw.startsWith('/') ? cmdRaw.slice(1).split('@')[0].toLowerCase() : '';
    const arg = rest.join(' ');
    if (cmdRaw.includes('@') && !cmdRaw.toLowerCase().endsWith('@' + this.d.botUsername.toLowerCase())) return;

    if (cmd === 'whoami') return void (await this.send(m.chat.id, `Ваш Telegram id: ${from.id}`));
    if (cmd === 'rules' || cmd === 'help') return void (await this.send(m.chat.id, RULES_TEXT));
    if (cmd === 'gm') return this.gm(m, arg);

    if (priv) {
      switch (cmd) {
        case 'start':
          return this.start(from, arg);
        case 'folder':
          return this.folder(from);
        case 'request':
          return this.requestMenu(from);
        case 'hint':
          return this.hintMenu(from);
        case 'accuse':
          return this.accuseMenu(from);
        case 'mole':
          return this.moleMenu(from);
        case 'leave':
          return this.leave(from);
        case 'archive':
          return this.archiveMenu(from);
        default:
          return;
      }
    }
    // группа
    const chatId = String(m.chat.id);
    if (!cmd) {
      if (m.reply_to_message && m.reply_to_message.from?.username?.toLowerCase() === this.d.botUsername.toLowerCase()) {
        const charId = await this.d.kv.get(K.ask(chatId, m.reply_to_message.message_id));
        if (charId) return this.question(chatId, from, charId, text, undefined);
      }
      return;
    }
    if (cmd === 'newcase') return this.newCase(m, arg);
    const gameId = await this.d.store.findByChat(chatId);
    if (!gameId) return void (await this.send(chatId, 'В этом чате нет открытого дела. Начать: /newcase'));
    const uid = String(from.id);
    const now = this.d.now();
    switch (cmd) {
      case 'begin':
        await this.act(gameId, (g, b) => E.beginGame(g, b, { userId: uid, now }));
        return;
      case 'board':
        return this.refreshBoard(gameId, true);
      case 'ask':
        return this.askMenu(gameId, chatId);
      case 'link': {
        const [a, bb, ...label] = rest;
        await this.act(gameId, (g, b) => E.addLink(g, b, { userId: uid, a: (a ?? '').toUpperCase(), b: (bb ?? '').toUpperCase(), label: label.join(' '), now }));
        return void (await this.send(chatId, `Нить ${a} — ${bb} протянута.`));
      }
      case 'unlink': {
        const [a, bb] = rest;
        await this.act(gameId, (g) => E.removeLink(g, { userId: uid, a: (a ?? '').toUpperCase(), b: (bb ?? '').toUpperCase(), now }));
        return void (await this.send(chatId, `Нить ${a} — ${bb} убрана.`));
      }
      case 'time': {
        const [item, time] = rest;
        await this.act(gameId, (g) => E.addTimeMark(g, { userId: uid, item: (item ?? '').toUpperCase(), time: time ?? '', now }));
        return void (await this.send(chatId, `${item} поставлен на ленту: ${time}.`));
      }
      case 'theory':
        await this.act(gameId, (g) => E.addTheory(g, { userId: uid, text: arg, now }));
        return;
      case 'tokens':
        return this.status(gameId, chatId, uid);
      case 'suspend':
        return this.suspendMenu(gameId, chatId);
      default:
        return;
    }
  }

  // ───────────── сбор и вступление ─────────────
  async newCase(m: TgMessage, arg: string): Promise<void> {
    const chatId = String(m.chat.id);
    const existing = await this.d.store.findByChat(chatId);
    if (existing) return void (await this.send(chatId, 'В этом чате уже есть открытое дело.'));
    const words = arg.split(/\s+/).filter(Boolean);
    const solo = words.some((w) => w.toLowerCase() === 'solo');
    const [first, second] = words.filter((w) => w.toLowerCase() !== 'solo');
    let dayMs: number | undefined;
    let caseId = this.d.defaultCaseId;
    if (first === 'fast') {
      if (!this.isOwner(m.from!.id)) return void (await this.send(chatId, 'Ускоренный режим включает только владелец бота.'));
      dayMs = Math.max(5, Math.min(24 * 60, Number(second) || 30)) * 60_000;
    } else if (first) caseId = first;
    if (!caseId) {
      const list = await this.d.kv.smembers(CK.list);
      caseId = list[0];
    }
    if (!caseId || !(await this.d.kv.get(CK.pub(caseId)))) return void (await this.send(chatId, 'Сценарий не загружен на сервер.'));
    const b = (await loadCaseFromKv(this.d.kv, caseId, this.d.now()))!;
    const now = this.d.now();
    const id = `g${now.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
    const r = E.createGame(b, { id, chatId, ownerId: String(m.from!.id), seed: `${id}:${Math.random()}`, now, dayMs, solo });
    // caseId партии — ключ сценария в Redis (не meta.id), по нему бот загружает дело
    r.game.caseId = caseId;
    await this.d.store.put(r.game, null);
    const notes = b.pub.meta.content_notes.trim();
    const text = [
      `Открыто дело «${b.pub.meta.title}».`,
      '',
      WARNING,
      notes ? `В деле: ${notes}` : '',
      '',
      solo
        ? 'Одиночное дело: вы получите материалы всех ролей, крота нет. Вступите кнопкой ниже, затем напишите здесь /begin.'
        : 'Вступить — кнопкой ниже: бот откроет личку. Когда соберётся 4–6 человек, открывший дело пишет /begin.',
      dayMs ? `Ускоренный режим: игровой день = ${dayMs / 60_000} минут.` : '',
    ]
      .filter((x) => x !== '')
      .join('\n');
    await this.send(chatId, text, [[{ text: 'Вступить', url: `https://t.me/${this.d.botUsername}?start=${id}` }]]);
  }

  async start(from: TgUser, payload: string): Promise<void> {
    if (!payload) {
      return void (await this.send(
        from.id,
        'Это бот игры «Детективная доска»: 4–6 человек неделю расследуют выдуманное дело в групповом чате. Добавьте бота в группу и наберите там /newcase. Правила: /rules.',
      ));
    }
    const got = await this.d.store.get(payload);
    if (!got) return void (await this.send(from.id, 'Дело не найдено.'));
    if (got.game.status !== 'lobby') return void (await this.send(from.id, 'Партия уже идёт, вступить нельзя.'));
    const b = await this.bundle(got.game);
    const notes = b.pub.meta.content_notes.trim();
    await this.send(from.id, [WARNING, notes ? `В деле: ${notes}` : '', '', 'Выйти можно в любой момент: /leave.'].filter(Boolean).join('\n'), [[btn('Понятно, вступаю', `j:${payload}`)]]);
  }

  async join(from: TgUser, gameId: string): Promise<void> {
    const uid = String(from.id);
    const r = await this.act(gameId, (g, b) => E.joinGame(g, b, { userId: uid, name: nameOf(from), now: this.d.now() }));
    if (!r) return;
    await this.d.kv.set(K.user(uid), gameId, { ex: 40 * 24 * 3600 });
    await this.send(from.id, 'Вы в партии. Роль придёт сюда, когда дело начнётся.');
  }

  async leave(from: TgUser): Promise<void> {
    const gameId = await this.gameOfUser(from.id);
    if (!gameId) return void (await this.send(from.id, 'Вы не в партии.'));
    await this.act(gameId, (g, b) => E.leaveGame(g, b, { userId: String(from.id), now: this.d.now() }));
    await this.d.kv.del(K.user(String(from.id)));
    await this.send(from.id, 'Вы вышли из партии. Ваши материалы переданы группе.');
  }

  // ───────────── папка и документы ─────────────
  async myGame(from: TgUser): Promise<{ g: Game; b: CaseBundle; gameId: string } | null> {
    const gameId = await this.gameOfUser(from.id);
    if (!gameId) {
      await this.send(from.id, 'Вы не в партии.');
      return null;
    }
    // сначала сдвинуть время, чтобы меню видело сегодняшний день
    const r = await this.act(gameId, (g) => ({ game: g, events: [] }));
    if (!r) return null;
    return { g: r.game, b: await this.bundle(r.game), gameId };
  }

  async folder(from: TgUser): Promise<void> {
    const x = await this.myGame(from);
    if (!x) return;
    const p = x.g.players.find((q) => q.userId === String(from.id));
    const mine = x.g.deliveries.filter((d) => d.to === 'group' || (!!p && E.hasSeat(p, d.to))).slice(-40);
    if (!mine.length) return void (await this.send(from.id, 'Папка пуста.'));
    const kb = rows(
      mine.map((d) => btn(`${d.item} · д${d.day}${d.version === 'fragment' ? ' · фрагм.' : ''} · ${this.itemTitle(x.b, d.item)}`, `o:${d.id}`)),
      1,
    );
    await this.send(from.id, 'Ваша папка. Нажмите, чтобы открыть материал.', kb);
  }

  itemTitle(b: CaseBundle, id: string): string {
    if (id.startsWith('verdict:')) return `проверка подлинности ${id.slice(8)}`;
    return b.index.evidence.get(id)?.title ?? b.index.fakes.get(id)?.title ?? 'документ';
  }

  /** Текст материала для игрока: служебная шапка убрана, выбран вариант, подставлены поля. */
  renderDelivery(b: CaseBundle, d: Delivery): string {
    const ev = b.index.evidence.get(d.item);
    const fake = b.index.fakes.get(d.item);
    const title = ev?.title ?? fake?.title ?? 'Документ';
    const head = `${d.item}. ${title}` + (d.version === 'fragment' ? `\nФрагмент${d.part ? `: ${d.part}` : ''}` : '');
    const file = d.version === 'fragment' ? d.file : ev?.file ?? fake?.file;
    let body: string;
    const raw = docText(b, file);
    if (raw) {
      let t = documentBody(raw);
      if (d.variant) t = pickVariant(t, d.variant);
      body = plainText(fillPlaceholders(t, d.vars ?? {}));
    } else if (d.version === 'fragment') {
      body = `Краткое содержание: ${ev?.text ?? fake?.text ?? ''}\n(Полный документ — у роли, которой он адресован.)`;
    } else body = ev?.text ?? fake?.text ?? '';
    return `${head}\n\n${body}`;
  }

  async openDoc(from: TgUser, did: string, forward: boolean): Promise<void> {
    const gameId = await this.gameOfUser(from.id);
    if (!gameId) return;
    const uid = String(from.id);
    const r = await this.act(gameId, (g) => (forward ? E.forwardOriginal(g, { userId: uid, deliveryId: did, now: this.d.now() }) : E.openDelivery(g, { userId: uid, deliveryId: did, now: this.d.now() })));
    if (!r) return;
    const g = r.game;
    const d = g.deliveries.find((x) => x.id === did)!;
    const p = g.players.find((q) => q.userId === uid);
    const own = !!p && d.to !== 'group' && E.hasSeat(p, d.to);
    if (!forward && d.to !== 'group' && !own) return;
    const b = await this.bundle(g);
    const text = this.renderDelivery(b, d);
    if (forward) await this.send(g.chatId, `Оригинал от ${p?.name ?? 'игрока'}:\n\n${text}`);
    else await this.send(from.id, text, own ? [[btn('Переслать оригинал в группу', `f:${d.id}`)]] : undefined);
  }

  // ───────────── запросы ─────────────
  async requestMenu(from: TgUser): Promise<void> {
    const x = await this.myGame(from);
    if (!x) return;
    const p = x.g.players.find((q) => q.userId === String(from.id));
    if (!p?.seat) return void (await this.send(from.id, 'У вас нет роли.'));
    const list = E.seatsOfPlayer(p).flatMap((s) => E.availableRequests(x.g, x.b, s));
    if (!E.hasSeat(p, 'investigator') && E.isInvestigator(x.g, p.userId, this.d.now())) list.push(...E.availableRequests(x.g, x.b, 'investigator'));
    if (!list.length) return void (await this.send(from.id, `Доступных запросов нет. Жетонов: ${x.g.tokens}.`));
    await this.send(
      from.id,
      `Запросы вашей роли. Жетонов у группы: ${x.g.tokens}.`,
      list.map((r) => [btn(`${r.title}${r.cost ? ` (${r.cost} жет.)` : ''}`, `r:${r.id}`)]),
    );
  }

  async requestPick(from: TgUser, reqId: string): Promise<void> {
    const x = await this.myGame(from);
    if (!x) return;
    const req = x.b.index.requests.get(reqId);
    if (!req) return;
    if (req.gives === 'auth_verdict') {
      const docs = x.g.found.filter((id) => !id.startsWith('verdict:'));
      return void (await this.send(from.id, 'Какой документ проверить?', rows(docs.map((id) => btn(`${id} ${this.itemTitle(x.b, id)}`, `ra:${reqId}:${id}`)), 1)));
    }
    if (Array.isArray(req.options)) {
      return void (await this.send(from.id, 'Выберите:', req.options.map((o, i) => [btn(x.b.index.characters.get(o.target)?.name ?? o.target, `ro:${reqId}:${i}`)])));
    }
    if (req.options) {
      await this.d.kv.set(K.sel(String(from.id)), JSON.stringify({ reqId, targets: [] }), { ex: 3600 });
      return this.targetsMenu(from, x.b, reqId, []);
    }
    return this.order(from, { requestId: reqId });
  }

  async targetsMenu(from: TgUser, b: CaseBundle, reqId: string, chosen: string[]): Promise<void> {
    const req = b.index.requests.get(reqId)!;
    const opt = req.options as { choose_up_to: number; targets: string[] };
    const kb = opt.targets.map((t) => [btn(`${chosen.includes(t) ? '[x] ' : ''}${b.index.characters.get(t)?.name ?? t}`, `rt:${reqId}:${t}`)]);
    kb.push([btn('Готово', `rd:${reqId}`)]);
    await this.send(from.id, `Выберите до ${opt.choose_up_to} лиц. Выбрано: ${chosen.length}.`, kb);
  }

  async order(from: TgUser, input: Omit<E.OrderInput, 'userId' | 'now'>): Promise<void> {
    const gameId = await this.gameOfUser(from.id);
    if (!gameId) return;
    await this.act(gameId, (g, b) => E.orderRequest(g, b, { ...input, userId: String(from.id), now: this.d.now() }));
  }

  // ───────────── допрос ─────────────
  async askMenu(gameId: string, chatId: string): Promise<void> {
    const r = await this.act(gameId, (g) => ({ game: g, events: [] }));
    if (!r) return;
    const b = await this.bundle(r.game);
    const list = b.pub.characters.filter((c) => c.from_day <= r.game.day);
    await this.send(chatId, 'Кого допросить?', rows(list.map((c) => btn(c.name, `a:${c.id}`)), 2));
  }

  async askCard(chatId: string, gameId: string, charId: string): Promise<void> {
    const got = await this.d.store.get(gameId);
    if (!got) return;
    const b = await this.bundle(got.game);
    const c = b.index.characters.get(charId);
    if (!c || c.from_day > got.game.day) return void (await this.send(chatId, errorText('character_unavailable')));
    const id = await this.send(chatId, `Допрос: ${c.name}, ${c.public_role}.\nЗадайте вопрос ответом на это сообщение (до 300 символов) или предъявите материал.`, [[btn('Предъявить материал', `p:${charId}`)]]);
    if (id) await this.d.kv.set(K.ask(chatId, id), charId, { ex: WEEK });
  }

  async presentMenu(chatId: string, gameId: string, charId: string): Promise<void> {
    const got = await this.d.store.get(gameId);
    if (!got) return;
    const b = await this.bundle(got.game);
    const items = got.game.found.slice(-60);
    if (!items.length) return void (await this.send(chatId, 'Предъявить пока нечего.'));
    await this.send(chatId, 'Что предъявить?', rows(items.map((id) => btn(`${id} ${this.itemTitle(b, id)}`.slice(0, 40), `pi:${charId}:${id}`)), 2));
  }

  async question(chatId: string, from: TgUser, charId: string, question: string | undefined, itemId: string | undefined): Promise<void> {
    const gameId = await this.d.store.findByChat(chatId);
    if (!gameId) return;
    let reply: Awaited<ReturnType<typeof interrogate>>['reply'] | null = null;
    let charName = charId;
    await this.act(gameId, async (g, b) => {
      charName = b.index.characters.get(charId)?.name ?? charId;
      const out = await interrogate({
        client: this.d.claude ?? NO_CLAUDE,
        bundle: b,
        game: g,
        userId: String(from.id),
        charId,
        question,
        presentItemId: itemId,
        now: this.d.now(),
      });
      reply = out.reply;
      return { game: out.game, events: out.events.filter((e) => e.type !== 'confession') };
    });
    const rep = reply as Awaited<ReturnType<typeof interrogate>>['reply'] | null;
    if (!rep) return;
    for (let i = 0; i < rep.messages.length; i++) {
      if (i) await this.d.sleep(2000);
      await this.send(chatId, `${charName}: ${rep.messages[i]}`);
    }
  }

  // ───────────── подсказки, отстранение, архив ─────────────
  async hintMenu(from: TgUser): Promise<void> {
    await this.send(from.id, 'Подсказка по какому вопросу? Каждая подсказка стоит очков группе.', rows(QUESTIONS.map((q) => btn(QUESTION_NAME[q], `h:${q}`)), 3));
  }

  async suspendMenu(gameId: string, chatId: string): Promise<void> {
    const got = await this.d.store.get(gameId);
    if (!got) return;
    const ps = got.game.players.filter((p) => p.status === 'active');
    await this.send(chatId, 'Кого предложить к отстранению? Голосование одно на всю игру.', rows(ps.map((p) => btn(p.name, `s:${p.userId}`)), 2));
  }

  async archiveMenu(from: TgUser): Promise<void> {
    const x = await this.myGame(from);
    if (!x) return;
    const ps = x.g.players.filter((p) => p.status === 'active' && p.userId !== String(from.id));
    await this.send(from.id, 'Чьи неоткрытые материалы открыть группе? Стоит 1 жетон.', rows(ps.map((p) => btn(p.name, `ar:${p.userId}`)), 2));
  }

  // ───────────── крот ─────────────
  async moleMenu(from: TgUser): Promise<void> {
    const x = await this.myGame(from);
    if (!x) return;
    if (x.g.moleUserId !== String(from.id)) return void (await this.send(from.id, 'Недоступно.'));
    const p = x.g.players.find((q) => q.userId === String(from.id))!;
    const kb: Keyboard = [];
    if (!x.g.mole.disabled) {
      for (const f of E.availableFakes(x.g, x.b, p.seat!)) {
        if (x.g.mole.planted.some((q) => q.fakeId === f)) continue;
        const fake = x.b.index.fakes.get(f)!;
        kb.push([btn(`Подбросить ${f}: ${fake.title ?? fake.text}`, `mp:${f}`)]);
      }
      if (!x.g.mole.delayed.length) for (const r of x.b.pub.mole.delay_targets ?? []) kb.push([btn(`Затянуть: ${x.b.index.requests.get(r)?.title ?? r}`, `md:${r}`)]);
    } else if (!x.g.mole.callUsed && x.b.pub.mole.call_to_boss) kb.push([btn('Звонок заказчику', 'mc')]);
    await this.send(from.id, `Подброшено ${x.g.mole.planted.length} из 2. Подбрасывать можно в дни 3–6.`, kb.length ? kb : undefined);
  }

  // ───────────── рапорт и обвинение ─────────────
  async accuseMenu(from: TgUser): Promise<void> {
    const x = await this.myGame(from);
    if (!x) return;
    const inv = E.isInvestigator(x.g, String(from.id), this.d.now());
    const kb: Keyboard = [];
    if (x.g.status === 'accusation') {
      kb.push([btn('Личное обвинение', 'fs:personal')]);
      if (inv) kb.push([btn('Обвинение группы (от следователя)', 'fs:group')]);
    } else if (inv && x.g.day >= x.g.days - 2 && !x.g.report) kb.push([btn('Промежуточный рапорт', 'fs:report')]);
    if (!kb.length) return void (await this.send(from.id, errorText('accusation_closed')));
    await this.send(from.id, 'Выберите форму.', kb);
  }

  static readonly FORM_STEPS = ['who', 'how', 'when', 'why', 'mole', 'kwho', 'khow'] as const;

  async formStep(from: TgUser, form: Form): Promise<void> {
    const x = await this.myGame(from);
    if (!x) return;
    const o = x.b.pub.report_options;
    let steps = [...Bot.FORM_STEPS] as string[];
    if (form.kind === 'report') steps = steps.slice(0, 5);
    if (!o.windows.length) steps = steps.filter((s) => s !== 'when');
    if (form.step >= steps.length) return this.formSubmit(from, form);
    const step = steps[form.step];
    await this.d.kv.set(K.form(String(from.id)), JSON.stringify(form), { ex: 3600 * 6 });
    const evid = x.g.found.filter((id) => !id.startsWith('verdict:'));
    const opts: [string, string][] =
      step === 'who'
        ? x.b.pub.characters.map((c) => [c.id, c.name])
        : step === 'how'
          ? o.methods.map((m) => [m.id, m.text])
          : step === 'when'
            ? o.windows.map((m) => [m.id, m.text])
            : step === 'why'
              ? o.motives.map((m) => [m.id, m.text])
              : step === 'mole'
                ? [...x.g.players.map((p) => [p.userId, p.name] as [string, string]), ['none', 'Крота не было']]
                : [['-', 'Не указывать'], ...evid.map((id) => [id, `${id} ${this.itemTitle(x.b, id)}`] as [string, string])];
    const title: Record<string, string> = { who: 'Кто убил?', how: 'Как?', when: 'Когда?', why: 'Почему?', mole: 'Кто крот?', kwho: 'Ключевая улика для «кто»', khow: 'Ключевая улика для «как»' };
    await this.send(from.id, title[step], opts.map(([v, t]) => [btn(t, `fa:${step}:${v}`)]));
  }

  async formAnswer(from: TgUser, step: string, value: string): Promise<void> {
    const raw = await this.d.kv.get(K.form(String(from.id)));
    if (!raw) return;
    const form = JSON.parse(raw) as Form;
    if (step === 'kwho') form.key.who = value === '-' ? undefined : value;
    else if (step === 'khow') form.key.how = value === '-' ? undefined : value;
    else (form.answers as Record<string, string>)[step] = value;
    form.step += 1;
    await this.formStep(from, form);
  }

  async formSubmit(from: TgUser, form: Form): Promise<void> {
    const gameId = await this.gameOfUser(from.id);
    if (!gameId) return;
    await this.d.kv.del(K.form(String(from.id)));
    const uid = String(from.id);
    const now = this.d.now();
    const answers = { when: '', ...form.answers } as Answers;
    if (form.kind === 'report') await this.act(gameId, (g, b) => E.submitReport(g, b, { userId: uid, answers, now }));
    else if (form.kind === 'personal') await this.act(gameId, (g, b) => E.submitAccusation(g, b, { userId: uid, answers, key: form.key, now }));
    else await this.act(gameId, (g, b) => E.submitGroupAccusation(g, b, { userId: uid, answers, key: form.key, now }));
  }

  // ───────────── кнопки и опросы ─────────────
  async onCallback(q: NonNullable<TgUpdate['callback_query']>): Promise<void> {
    const data = q.data ?? '';
    const [kind, a = '', b2 = ''] = data.split(':');
    const from = q.from;
    const uid = String(from.id);
    const chatId = String(q.message?.chat.id ?? from.id);
    const now = this.d.now();
    const groupGame = () => this.d.store.findByChat(chatId);
    const userGame = () => this.gameOfUser(from.id);
    switch (kind) {
      case 'j':
        return this.join(from, a);
      case 'o':
        return this.openDoc(from, a, false);
      case 'f':
        return this.openDoc(from, a, true);
      case 'r':
        return this.requestPick(from, a);
      case 'ra':
        return this.order(from, { requestId: a, docId: b2 });
      case 'ro': {
        const x = await this.myGame(from);
        const req = x?.b.index.requests.get(a);
        if (!x || !req || !Array.isArray(req.options)) return;
        return this.order(from, { requestId: a, option: req.options[Number(b2)]?.target });
      }
      case 'rt': {
        const raw = await this.d.kv.get(K.sel(uid));
        const sel = raw ? (JSON.parse(raw) as { reqId: string; targets: string[] }) : { reqId: a, targets: [] };
        sel.targets = sel.targets.includes(b2) ? sel.targets.filter((t) => t !== b2) : [...sel.targets, b2];
        await this.d.kv.set(K.sel(uid), JSON.stringify(sel), { ex: 3600 });
        const x = await this.myGame(from);
        if (x) await this.targetsMenu(from, x.b, a, sel.targets);
        return;
      }
      case 'rd': {
        const raw = await this.d.kv.get(K.sel(uid));
        const sel = raw ? (JSON.parse(raw) as { targets: string[] }) : { targets: [] };
        await this.d.kv.del(K.sel(uid));
        return this.order(from, { requestId: a, targets: sel.targets });
      }
      case 'sn': {
        const id = await userGame();
        if (id) await this.act(id, (g, b) => E.sanction(g, b, { userId: uid, orderId: a, approve: b2 === '1', now }));
        return;
      }
      case 'h': {
        const id = await userGame();
        if (id) await this.act(id, (g, b) => E.requestHint(g, b, { userId: uid, question: a as Question, now }));
        return;
      }
      case 'a': {
        const id = await groupGame();
        if (id) await this.askCard(chatId, id, a);
        return;
      }
      case 'p': {
        const id = await groupGame();
        if (id) await this.presentMenu(chatId, id, a);
        return;
      }
      case 'pi':
        return this.question(chatId, from, a, undefined, b2);
      case 's': {
        const id = await groupGame();
        if (id) await this.act(id, (g) => E.startSuspendVote(g, { userId: uid, targetUserId: a, now }));
        return;
      }
      case 'ar': {
        const id = await userGame();
        if (id) await this.act(id, (g, b) => E.archiveCopy(g, b, { userId: uid, targetUserId: a, now }));
        return;
      }
      case 'mp': {
        const id = await userGame();
        if (id) await this.act(id, (g, b) => E.molePlant(g, b, { userId: uid, fakeId: a, now }));
        return;
      }
      case 'md': {
        const id = await userGame();
        if (id) await this.act(id, (g, b) => E.moleDelay(g, b, { userId: uid, requestId: a, now }));
        return;
      }
      case 'mc': {
        const id = await userGame();
        if (id) await this.act(id, (g, b) => E.moleCallBoss(g, b, { userId: uid, now }));
        return;
      }
      case 'fs':
        return this.formStep(from, { kind: a as Form['kind'], step: 0, answers: {}, key: {} });
      case 'fa':
        return this.formAnswer(from, a, b2);
      default:
        return;
    }
  }

  async onPoll(p: NonNullable<TgUpdate['poll_answer']>): Promise<void> {
    if (!p.user) return;
    const raw = await this.d.kv.get(K.poll(p.poll_id));
    if (!raw || !p.option_ids.length) return;
    const info = JSON.parse(raw) as { gameId: string; kind: 'suspend' | 'sign' };
    const yes = p.option_ids[0] === 0;
    const uid = String(p.user.id);
    const now = this.d.now();
    if (info.kind === 'suspend') await this.act(info.gameId, (g, b) => E.castSuspendVote(g, b, { userId: uid, yes, now }));
    else await this.act(info.gameId, (g, b) => E.castSignVote(g, b, { userId: uid, yes, now }));
  }

  async openPoll(g: Game, kind: 'suspend' | 'sign', question: string): Promise<void> {
    try {
      const m = await this.d.tg.call<{ message_id: number; poll: { id: string } }>('sendPoll', {
        chat_id: g.chatId,
        question: question.slice(0, 300),
        options: [{ text: 'Да' }, { text: 'Нет' }],
        is_anonymous: false,
      });
      await this.d.kv.set(K.poll(m.poll.id), JSON.stringify({ gameId: g.id, kind }), { ex: WEEK });
      const meta = await this.meta(g.id);
      meta.polls.push({ id: m.poll.id, kind, openedAt: this.d.now(), msgId: m.message_id });
      await this.saveMeta(g.id, meta);
    } catch (e) {
      this.d.log?.(`sendPoll: ${(e as Error).message}`);
    }
  }

  /** Сколько длится опрос: 2 часа, в ускоренном режиме — половина игрового дня. */
  pollMs(g: Game): number {
    return Math.min(2 * 3600_000, g.dayMs / 2);
  }

  // ───────────── время ─────────────
  /** Для cron: сдвинуть все активные партии, закрыть просроченные опросы, перерисовать доску. */
  async tickAll(): Promise<number> {
    const ids = await this.d.store.listActive();
    for (const id of ids) {
      try {
        await this.tickGame(id);
      } catch (e) {
        this.d.log?.(`tick ${id}: ${(e as Error).message}`);
      }
    }
    return ids.length;
  }

  async tickGame(gameId: string): Promise<void> {
    const r = await this.act(gameId, (g) => ({ game: g, events: [] }));
    if (!r) return;
    const meta = await this.meta(gameId);
    const now = this.d.now();
    const due = meta.polls.filter((p) => now - p.openedAt >= this.pollMs(r.game));
    if (due.length) {
      meta.polls = meta.polls.filter((p) => !due.includes(p));
      await this.saveMeta(gameId, meta);
      for (const p of due) {
        await this.d.tg.call('stopPoll', { chat_id: r.game.chatId, message_id: p.msgId }).catch(() => undefined);
        await this.act(gameId, (g, b) => (p.kind === 'suspend' ? E.closeSuspendVote(g, b, { now }) : E.closeSignVote(g, b, { now })));
      }
    }
    if (meta.boardDirty) await this.refreshBoard(gameId, false);
  }

  // ───────────── доска ─────────────
  async refreshBoard(gameId: string, newPost: boolean): Promise<void> {
    const got = await this.d.store.get(gameId);
    if (!got || got.game.status === 'lobby' || !this.d.boardAssets) return;
    const meta = await this.meta(gameId);
    const now = this.d.now();
    if (!newPost && meta.boardAt && now - meta.boardAt < BOARD_EVERY_MS) {
      meta.boardDirty = true;
      return this.saveMeta(gameId, meta);
    }
    try {
      const b = await this.bundle(got.game);
      const png = await renderBoard(got.game, b, await this.d.boardAssets());
      const file = { name: 'board.png', data: png, type: 'image/png' };
      const caption = `Доска. День ${got.game.day} из ${got.game.days}.`;
      if (newPost || !meta.boardMsgId) {
        const m = await this.d.tg.upload<{ message_id: number }>('sendPhoto', { chat_id: got.game.chatId, caption }, 'photo', file);
        meta.boardMsgId = m.message_id;
        await this.d.tg.call('pinChatMessage', { chat_id: got.game.chatId, message_id: m.message_id, disable_notification: true }).catch(() => undefined);
      } else {
        await this.d.tg.upload('editMessageMedia', { chat_id: got.game.chatId, message_id: meta.boardMsgId, media: { type: 'photo', media: 'attach://board', caption } }, 'board', file);
      }
      meta.boardAt = now;
      meta.boardDirty = false;
    } catch (e) {
      this.d.log?.(`доска: ${(e as Error).message}`);
      meta.boardDirty = true;
    }
    await this.saveMeta(gameId, meta);
  }

  // ───────────── события ядра -> сообщения ─────────────
  async emit(g: Game, b: CaseBundle, events: GameEvent[]): Promise<void> {
    const groupItems: string[] = [];
    let board: 'none' | 'edit' | 'post' = 'none';
    const name = (uid: unknown) => g.players.find((p) => p.userId === uid)?.name ?? '';
    for (const e of events) {
      if (e.type === 'delivery') {
        const d = e.delivery;
        const label = `${d.item} «${this.itemTitle(b, d.item)}»${d.version === 'fragment' ? ' (фрагмент)' : ''}`;
        if (d.to === 'group') groupItems.push(label);
        for (const u of e.userIds) await this.send(u, `Поступил материал: ${label}.`, [[btn('Открыть', `o:${d.id}`)]]);
        continue;
      }
      if (e.type === 'reveal') {
        await this.d.sleep(e.pauseSec * 1000);
        await this.send(g.chatId, e.text);
        continue;
      }
      if (e.type === 'confession') {
        const c = b.index.characters.get(e.charId)?.name ?? e.charId;
        for (const m of e.messages) await this.send(g.chatId, `${c}: ${m}`);
        continue;
      }
      if (e.type === 'owner') {
        if (this.d.ownerId) await this.send(this.d.ownerId, `Партия ${g.id}: расход ИИ достиг потолка, допросы переведены на готовые ответы.`);
        continue;
      }
      if (e.type === 'private') {
        const t = this.privateText(g, b, e);
        if (t) await this.send(e.userId, t.text, t.kb);
        continue;
      }
      // группа
      const data = e.data ?? {};
      switch (e.key) {
        case 'content_warning':
          break; // текст отправляет /newcase
        case 'player_joined':
          await this.send(g.chatId, `Вступил: ${data.name}. Участников: ${data.count}.`);
          break;
        case 'day_start':
          await this.send(g.chatId, [`День ${data.day} из ${data.days}.`, e.text ?? '', `Жетонов запросов: ${data.tokens}.`].filter(Boolean).join('\n\n'));
          board = 'post';
          break;
        case 'hook':
          await this.send(g.chatId, e.text ?? '');
          break;
        case 'accusation_open':
          await this.send(g.chatId, 'Новых материалов не будет. Открыта форма обвинения: /accuse в личке бота. Следователь подаёт обвинение группы, группа голосует.');
          break;
        case 'request_ordered': {
          const req = b.index.requests.get(String(data.requestId));
          const when = Number(data.dueDay) <= g.day ? 'ответ сегодня' : `ответ на ${data.dueDay}-й день`;
          await this.send(g.chatId, `Запрос принят: ${req?.title ?? data.requestId}. ${when}. Жетонов: ${data.tokens}.`);
          break;
        }
        case 'sanction_denied':
          await this.send(g.chatId, 'Следователь отказал в санкции.');
          break;
        case 'request_empty':
          await this.send(g.chatId, `По запросу «${b.index.requests.get(String(data.requestId))?.title ?? ''}» материалов не получено: объект утрачен.`);
          break;
        case 'forwarded':
          break; // текст оригинала отправляется в openDoc
        case 'hint':
          await this.send(g.chatId, `Звонок начальству (${QUESTION_NAME[data.question as Question]}): ${e.text}`);
          break;
        case 'auto_hint':
          await this.send(g.chatId, `За сутки в деле не было движения. Указание руководства: ${e.text}`);
          break;
        case 'board_changed':
          if (board === 'none') board = 'edit';
          break;
        case 'theory':
          await this.send(g.chatId, `Версия закреплена на доске: ${data.text}`);
          board = board === 'none' ? 'edit' : board;
          break;
        case 'call_to_boss':
          await this.send(g.chatId, e.text ?? '');
          break;
        case 'suspend_poll':
          await this.openPoll(g, 'suspend', `Отстранить ${data.target} от расследования?`);
          break;
        case 'suspend_failed':
          await this.send(g.chatId, `Отстранение не поддержано: за ${data.yes}, против ${data.no}.`);
          break;
        case 'suspended':
          await this.send(g.chatId, `${data.target} отстранён решением группы.${data.tokens !== undefined ? ` Жетонов: ${data.tokens}.` : ''}`);
          break;
        case 'report_result':
          await this.send(g.chatId, `Промежуточный рапорт принят. Закрыто ${data.closed} из ${data.of} вопросов.`);
          break;
        case 'sign_poll': {
          const a = data.answers as Answers;
          const o = b.pub.report_options;
          const txt = [
            'Следователь подал обвинение группы:',
            `Кто: ${b.index.characters.get(a.who)?.name ?? a.who}`,
            `Как: ${o.methods.find((m) => m.id === a.how)?.text ?? a.how}`,
            o.windows.length ? `Когда: ${o.windows.find((m) => m.id === a.when)?.text ?? a.when}` : '',
            `Почему: ${o.motives.find((m) => m.id === a.why)?.text ?? a.why}`,
            `Крот: ${a.mole === 'none' ? 'не было' : name(a.mole)}`,
          ].filter(Boolean);
          await this.send(g.chatId, txt.join('\n'));
          await this.openPoll(g, 'sign', 'Подписываемся под обвинением?');
          break;
        }
        case 'sign_rejected':
          await this.send(g.chatId, 'Группа не подписала обвинение. Следователь подаёт его заново (/accuse), второй раз без голосования.');
          break;
        case 'player_left':
        case 'player_released':
          await this.send(g.chatId, `${data.name} выбыл из партии. Его материалы переданы группе.`);
          break;
        case 'player_left_lobby':
          await this.send(g.chatId, `${data.name} передумал вступать.`);
          break;
        default:
          break;
      }
    }
    if (groupItems.length) await this.send(g.chatId, `Общие материалы разосланы всем в личку: ${groupItems.join('; ')}.`);
    if (g.status === 'closed') {
      for (const p of g.players) await this.d.kv.del(K.user(p.userId));
    }
    if (board !== 'none') await this.refreshBoard(g.id, board === 'post');
  }

  privateText(g: Game, b: CaseBundle, e: Extract<GameEvent, { type: 'private' }>): { text: string; kb?: Keyboard } | null {
    const data = e.data ?? {};
    switch (e.key) {
      case 'role': {
        const seat = data.seat as keyof typeof SEAT_NAME;
        if (data.solo) {
          const all = (data.seats as (keyof typeof SEAT_NAME)[]) ?? [seat];
          return {
            text: [
              'Вы ведёте дело один и держите все роли:',
              ...all.map((s) => `• ${SEAT_NAME[s]}: ${SEAT_ABOUT[s]}`),
              'Крота нет: все материалы подлинные, но свидетели могут лгать.',
              'Материалы приходят сюда. Папка: /folder. Запросы всех ролей: /request. Правила: /rules.',
            ].join('\n'),
          };
        }
        return {
          text: [
            `Ваша роль: ${SEAT_NAME[seat]}.`,
            SEAT_ABOUT[seat],
            `Крот среди группы есть с вероятностью ${Math.round(Number(data.moleProbability) * 100)}%.`,
            'Материалы приходят сюда. Папка: /folder. Запросы: /request. Правила: /rules.',
          ].join('\n'),
        };
      }
      case 'mole_briefing':
        return {
          text: [
            'Вы — крот. Вас купили люди, связанные с убийцей. Внешне вы обычный участник группы.',
            `Настоящий виновный: ${data.culpritName}.`,
            data.dangerousEvidence ? `Опаснее всего для него материал ${data.dangerousEvidence}${data.dangerousDay ? ` (может прийти на ${data.dangerousDay}-й день)` : ''}.` : '',
            'Цель: группа обвиняет не того или не находит вас. Действия: /mole (подбросить фальшивку — 2 раза в дни 3–6, затянуть экспертизу — 1 раз). Врать при пересказе можно без ограничений.',
          ]
            .filter(Boolean)
            .join('\n'),
        };
      case 'sanction_needed':
        return { text: `${data.by} просит санкцию: ${b.index.requests.get(String(data.requestId))?.title}.`, kb: [[btn('Дать санкцию', `sn:${data.orderId}:1`), btn('Отказать', `sn:${data.orderId}:0`)]] };
      case 'verdict':
        return { text: `Проверка подлинности: ${data.docId} «${this.itemTitle(b, String(data.docId))}».\n${e.text}${data.note ? `\n${data.note}` : ''}` };
      case 'mole_done':
        return { text: 'Сделано.' };
      case 'mole_caught':
        return { text: `Группа отстранила вас. Способности крота потеряны.${data.canCall ? ' Остался последний ход: /mole — звонок заказчику.' : ''}` };
      case 'accusation_saved':
        return { text: 'Личное обвинение сохранено. До подписания обвинения группы его можно переписать.' };
      case 'nervous':
        return { text: `Наблюдение: ${b.index.characters.get(String(data.charId))?.name ?? ''} — ${data.note}` };
      default:
        return null;
    }
  }

  async status(gameId: string, chatId: string, uid: string): Promise<void> {
    const r = await this.act(gameId, (g) => ({ game: g, events: [] }));
    if (!r) return;
    const g = r.game;
    const left = E.questionsLeft(g, uid);
    await this.send(
      chatId,
      `День ${g.day} из ${g.days}. Жетонов запросов: ${g.tokens}. Ваших вопросов: ${left.personal}, общих: ${left.shared}. Подсказок осталось: ${E.RULES.hintsPaid - g.hints.filter((h) => !h.auto).length}.`,
    );
  }

  // ───────────── служебные /gm ─────────────
  async gm(m: TgMessage, arg: string): Promise<void> {
    const chatId = m.chat.id;
    if (!this.d.ownerId) return void (await this.send(chatId, 'Служебные команды выключены: не задан OWNER_ID.'));
    if (!this.isOwner(m.from!.id)) return;
    const [sub, val] = arg.split(/\s+/);
    if (sub === 'cases') return void (await this.send(chatId, `Сценарии: ${(await this.d.kv.smembers(CK.list)).join(', ') || 'нет'}`));
    const gameId = m.chat.type === 'private' ? await this.gameOfUser(m.from!.id) : await this.d.store.findByChat(String(chatId));
    if (!gameId) return void (await this.send(chatId, 'Партия не найдена.'));
    const now = this.d.now();
    switch (sub) {
      case 'state': {
        const got = await this.d.store.get(gameId);
        const g = got!.game;
        return void (await this.send(
          chatId,
          `Партия ${g.id}: ${g.status}, день ${g.day}/${g.days}, день = ${Math.round(g.dayMs / 60000)} мин, игроков ${g.players.length}, жетонов ${g.tokens}, расход ИИ $${g.cost.usd.toFixed(3)}.`,
        ));
      }
      case 'next':
        await this.act(gameId, (g) => ({ game: { ...g, startAt: (g.startAt ?? now) - g.dayMs }, events: [] }));
        return void (await this.send(chatId, 'Время сдвинуто на день вперёд.'));
      case 'fast': {
        const min = Math.max(5, Math.min(1440, Number(val) || 30));
        await this.act(gameId, (g) => {
          const dayMs = min * 60_000;
          const startAt = g.startAt === undefined ? undefined : now - (Math.max(1, g.day) - 1) * dayMs - 1000;
          return { game: { ...g, dayMs, startAt }, events: [] };
        });
        return void (await this.send(chatId, `Игровой день = ${min} минут.`));
      }
      case 'tokens': {
        const n = Math.max(0, Math.min(5, Number(val) || 0));
        await this.act(gameId, (g) => ({ game: { ...g, tokens: n }, events: [] }));
        return void (await this.send(chatId, `Жетонов: ${n}.`));
      }
      case 'end': {
        const got = await this.d.store.get(gameId);
        if (got) for (const p of got.game.players) await this.d.kv.del(K.user(p.userId));
        await this.d.store.remove(gameId);
        await this.d.kv.del(K.meta(gameId));
        return void (await this.send(chatId, 'Партия закрыта и удалена.'));
      }
      default:
        return void (await this.send(chatId, '/gm state | next | fast <мин> | tokens <n> | end | cases'));
    }
  }
}
