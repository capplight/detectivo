// Хранилище партий в Redis: запись через сравнение версии, индекс «чат → партия», множество активных.
import type { Game } from '../game/types.ts';
import { VersionConflictError, type GameStore, type StoredGame } from './store.ts';
import type { Kv } from './kv.ts';

const K = {
  game: (id: string) => `g:${id}`,
  rev: (id: string) => `g:${id}:rev`,
  chat: (chatId: string) => `chat:${chatId}`,
  active: 'games:active',
};

export class RedisStore implements GameStore {
  readonly kv: Kv;
  constructor(kv: Kv) {
    this.kv = kv;
  }
  async get(id: string): Promise<StoredGame | null> {
    const [json, rev] = await Promise.all([this.kv.get(K.game(id)), this.kv.get(K.rev(id))]);
    if (!json) return null;
    return { game: JSON.parse(json) as Game, rev: Number(rev ?? 0) };
  }
  async put(game: Game, expectedRev: number | null): Promise<StoredGame> {
    const next = (expectedRev ?? 0) + 1;
    const ok = await this.kv.cas(K.game(game.id), K.rev(game.id), expectedRev === null ? '' : String(expectedRev), JSON.stringify(game), String(next));
    if (!ok) throw new VersionConflictError(game.id);
    if (game.status === 'closed') {
      await this.kv.srem(K.active, game.id);
      const cur = await this.kv.get(K.chat(game.chatId));
      if (cur === game.id) await this.kv.del(K.chat(game.chatId));
    } else {
      await this.kv.sadd(K.active, game.id);
      await this.kv.set(K.chat(game.chatId), game.id);
    }
    return { game, rev: next };
  }
  async findByChat(chatId: string): Promise<string | null> {
    return this.kv.get(K.chat(chatId));
  }
  async listActive(): Promise<string[]> {
    return this.kv.smembers(K.active);
  }
  /** Полностью удалить партию (для служебных и проверочных партий). */
  async remove(id: string): Promise<void> {
    const cur = await this.get(id);
    await this.kv.srem(K.active, id);
    if (cur) {
      const c = await this.kv.get(K.chat(cur.game.chatId));
      if (c === id) await this.kv.del(K.chat(cur.game.chatId));
    }
    await this.kv.del(K.game(id), K.rev(id));
  }
}
