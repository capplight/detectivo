// Допрос: правила (без ИИ) -> промпт -> Claude -> проверка кодом -> повтор -> готовая отговорка.
// Признания выдаёт сервер дословно (engine.presentItem), ИИ их не пишет.
import type Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import * as z from 'zod/v4';
import type { CaseBundle } from '../case/load.ts';
import type { PublicCase, Character } from '../case/schema.ts';
import { mentionsAny } from '../case/morph.ts';
import type { Game, GameEvent, AnswerSource } from '../game/types.ts';
import { GameError } from '../game/types.ts';
import { startQuestion, presentItem, recordAnswer, interrogation, RULES as GAME_RULES } from '../game/engine.ts';
import { buildPrompt, vocabularyFor, MAX_ANSWER_CHARS, type BuiltPrompt } from './prompt.ts';

export const MODEL = 'claude-opus-5-5';

export const AnswerSchema = z.object({
  answer: z.string(),
  facts: z.array(z.string()),
  lies: z.array(z.string()),
  dont_know: z.boolean(),
  nervous: z.string(),
});
export type ModelAnswer = z.infer<typeof AnswerSchema>;

/** Клиент Claude внедряется снаружи: в тестах — подделка без сети. */
export interface ClaudeClient {
  beta: { messages: { parse: Anthropic['beta']['messages']['parse'] } };
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ValidationResult {
  ok: boolean;
  problems: string[];
}

/** Проверка ответа кодом: ссылки на факты, словарь (по основе слова), длина. */
export function validateAnswer(pub: PublicCase, prompt: BuiltPrompt, a: ModelAnswer): ValidationResult {
  const problems: string[] = [];
  const text = a.answer.trim();
  if (!text) problems.push('пустой ответ');
  if (text.length > MAX_ANSWER_CHARS) problems.push('длинный ответ');
  for (const f of a.facts) if (!prompt.allowedFacts.includes(f)) problems.push(`чужой факт ${f}`);
  for (const l of a.lies) if (!prompt.allowedLies.includes(l)) problems.push(`чужая ложь ${l}`);
  const u = vocabularyFor(pub, prompt).unknownIn(text);
  for (const n of u.names) problems.push(`имя вне словаря: ${n}`);
  for (const d of u.dates) problems.push(`дата вне словаря: ${d}`);
  for (const t of u.times) problems.push(`время вне словаря: ${t}`);
  return { ok: problems.length === 0, problems };
}

/** Тема из списка запретных, если вопрос её касается. */
export function avoidTopic(ch: Character, question: string): { topic: string; reply: string } | null {
  for (const a of ch.avoid) {
    const keys = a.topic.split(/[,;/]|\sили\s/).map((x) => x.trim()).filter(Boolean);
    if (mentionsAny(question, keys)) return a;
  }
  return null;
}

/** Готовая отговорка: ответ на запретную тему, иначе «я всё сказал». */
export function fallbackReply(ch: Character, question: string): string {
  return avoidTopic(ch, question)?.reply ?? ch.stonewall;
}

export interface CallResult {
  answer: ModelAnswer | null;
  usage: Usage;
  stopReason: string | null;
}

/** Один вызов Claude со структурированным ответом. */
export async function callClaude(client: ClaudeClient, prompt: BuiltPrompt, opts: { model?: string; maxTokens?: number } = {}): Promise<CallResult> {
  const res = await client.beta.messages.parse({
    model: opts.model ?? MODEL,
    max_tokens: opts.maxTokens ?? 4000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: betaZodOutputFormat(AnswerSchema) },
    system: prompt.system,
    messages: [{ role: 'user', content: prompt.user }],
  });
  const u = res.usage;
  const usage: Usage = {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
  };
  // refusal / max_tokens: ответа нет, это провал попытки
  if (res.stop_reason !== 'end_turn') return { answer: null, usage, stopReason: res.stop_reason ?? null };
  const parsed = res.parsed_output;
  return { answer: parsed ?? null, usage, stopReason: res.stop_reason };
}

export interface InterrogateInput {
  client: ClaudeClient;
  bundle: CaseBundle;
  game: Game;
  userId: string;
  charId: string;
  /** обычный вопрос */
  question?: string;
  /** «Предъявить»: id улики, фальшивки или verdict:<id> */
  presentItemId?: string;
  now: number;
  model?: string;
}

export interface InterrogateOutput {
  game: Game;
  events: GameEvent[];
  reply: {
    source: AnswerSource;
    /** сообщения персонажа (признание может быть в двух сообщениях) */
    messages: string[];
    facts: string[];
    nervous?: string;
    attempts: number;
    problems: string[];
  };
}

export async function interrogate(input: InterrogateInput): Promise<InterrogateOutput> {
  const { bundle: b, client } = input;
  let g = input.game;
  const events: GameEvent[] = [];
  const ch = b.index.characters.get(input.charId);
  if (!ch) throw new GameError('no_character');
  const question = (input.question ?? '').trim();
  let presented: { id: string; title: string; text?: string } | undefined;

  // 1. Правила: списать вопрос; предъявление может сразу дать признание
  if (input.presentItemId) {
    const r = presentItem(g, b, { userId: input.userId, charId: input.charId, itemId: input.presentItemId, now: input.now });
    g = r.game;
    events.push(...r.events);
    if (r.confession) {
      return { game: g, events, reply: { source: 'confession', messages: r.confession.messages, facts: [], attempts: 0, problems: [] } };
    }
    presented = describeItem(b, input.presentItemId);
  } else {
    const r = startQuestion(g, b, { userId: input.userId, charId: input.charId, question, now: input.now });
    g = r.game;
  }
  const qText = question || `[предъявлено ${input.presentItemId}]`;

  // 2. Повтор одной запретной темы -> «я всё сказал» без ИИ
  const topic = avoidTopic(ch, question || presented?.title || '');
  const it = interrogation(g, ch.id);
  if (topic && (it.topicCounts[topic.topic] ?? 0) + 1 >= ch.stonewall_after) {
    return finish(g, events, input, qText, ch.stonewall, 'stonewall', [], 0, [], topic.topic);
  }

  // 3. Потолок цены: только готовые ответы
  if (g.cost.capped || g.cost.usd >= GAME_RULES.costCapUsd) {
    return finish(g, events, input, qText, fallbackReply(ch, question), 'cap', [], 0, [], topic?.topic);
  }

  // 4. ИИ: промпт только из публичной части сценария
  const prompt = buildPrompt(b.pub, ch.id, {
    day: g.day,
    unlockedFacts: new Set(g.unlocked),
    firedConfessions: new Set(g.fired),
    question: question || undefined,
    presented,
    history: it.history.map((h) => ({ q: h.q, a: h.a })),
  });
  const problems: string[] = [];
  const total: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let attempts = 0;
  for (; attempts < 2; ) {
    attempts++;
    let res: CallResult;
    try {
      res = await callClaude(client, prompt, { model: input.model });
    } catch (e) {
      problems.push(`ошибка API: ${(e as Error).name}`);
      continue;
    }
    total.inputTokens += res.usage.inputTokens;
    total.outputTokens += res.usage.outputTokens;
    total.cacheReadTokens += res.usage.cacheReadTokens;
    total.cacheWriteTokens += res.usage.cacheWriteTokens;
    if (!res.answer) {
      problems.push(`stop_reason ${res.stopReason}`);
      continue;
    }
    const v = validateAnswer(b.pub, prompt, res.answer);
    if (v.ok) {
      return finish(g, events, input, qText, res.answer.answer.trim(), 'ai', res.answer.facts, attempts, problems, topic?.topic, total, res.answer.nervous);
    }
    problems.push(...v.problems);
  }
  return finish(g, events, input, qText, fallbackReply(ch, question), 'fallback', [], attempts, problems, topic?.topic, total);
}

function describeItem(b: CaseBundle, id: string): { id: string; title: string; text?: string } {
  if (id.startsWith('verdict:')) {
    const doc = id.slice('verdict:'.length);
    const t = b.index.evidence.get(doc)?.title ?? b.index.fakes.get(doc)?.title ?? doc;
    return { id, title: `заключение о подлинности документа «${t}»` };
  }
  const e = b.index.evidence.get(id);
  if (e) return { id, title: e.title, text: e.text };
  const f = b.index.fakes.get(id);
  return { id, title: f?.title ?? 'документ', text: f?.text };
}

function finish(
  g0: Game,
  events: GameEvent[],
  input: InterrogateInput,
  question: string,
  answer: string,
  source: AnswerSource,
  facts: string[],
  attempts: number,
  problems: string[],
  topic?: string,
  usage?: Usage,
  nervous?: string,
): InterrogateOutput {
  const r = recordAnswer(g0, { userId: input.userId, charId: input.charId, question, answer, source, facts, topic, usage, now: input.now });
  events.push(...r.events);
  // поле nervous видит только психолог-профайлер, если он есть в партии
  const profiler = r.game.players.find((p) => (p.seat === 'profiler' || !!p.seats?.includes('profiler')) && p.status === 'active');
  if (profiler && nervous) events.push({ type: 'private', userId: profiler.userId, key: 'nervous', data: { charId: input.charId, note: nervous } });
  return { game: r.game, events, reply: { source, messages: [answer], facts, nervous: nervous || undefined, attempts, problems } };
}
