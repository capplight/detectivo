// Хранилище состояния партий. Интерфейс общий; Redis подключится позже отдельной реализацией.
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Game } from '../game/types.ts';

export class VersionConflictError extends Error {
  constructor(id: string) {
    super(`Партия ${id} изменилась параллельно, повторите действие`);
    this.name = 'VersionConflictError';
  }
}

export interface StoredGame {
  game: Game;
  /** версия записи для оптимистичной блокировки (webhook-и могут прийти одновременно) */
  rev: number;
}

export interface GameStore {
  get(id: string): Promise<StoredGame | null>;
  /** Сохранить; если expectedRev не совпал с текущей версией — VersionConflictError. */
  put(game: Game, expectedRev: number | null): Promise<StoredGame>;
  /** id партии, привязанной к чату (одна активная партия на группу). */
  findByChat(chatId: string): Promise<string | null>;
  /** Активные партии — для cron-а выдачи. */
  listActive(): Promise<string[]>;
}

/** Прочитать, применить чистую функцию и сохранить с проверкой версии (до 3 попыток). */
export async function update<T extends { game: Game }>(store: GameStore, id: string, fn: (g: Game) => T | Promise<T>): Promise<T> {
  for (let i = 0; i < 3; i++) {
    const cur = await store.get(id);
    if (!cur) throw new Error(`Нет партии ${id}`);
    const res = await fn(cur.game);
    try {
      await store.put(res.game, cur.rev);
      return res;
    } catch (e) {
      if (!(e instanceof VersionConflictError) || i === 2) throw e;
    }
  }
  throw new Error('unreachable');
}

function isActive(g: Game): boolean {
  return g.status !== 'closed';
}

export class MemoryStore implements GameStore {
  private data = new Map<string, { json: string; rev: number }>();

  async get(id: string): Promise<StoredGame | null> {
    const x = this.data.get(id);
    return x ? { game: JSON.parse(x.json) as Game, rev: x.rev } : null;
  }
  async put(game: Game, expectedRev: number | null): Promise<StoredGame> {
    const cur = this.data.get(game.id);
    if ((cur?.rev ?? null) !== expectedRev) throw new VersionConflictError(game.id);
    const rev = (cur?.rev ?? 0) + 1;
    this.data.set(game.id, { json: JSON.stringify(game), rev });
    return { game: structuredClone(game), rev };
  }
  async findByChat(chatId: string): Promise<string | null> {
    for (const [id, x] of this.data) {
      const g = JSON.parse(x.json) as Game;
      if (g.chatId === chatId && isActive(g)) return id;
    }
    return null;
  }
  async listActive(): Promise<string[]> {
    return [...this.data.entries()].filter(([, x]) => isActive(JSON.parse(x.json) as Game)).map(([id]) => id);
  }
}

/** Файл на партию: для локальных тестов и ускоренной партии на своём компьютере. */
export class FileStore implements GameStore {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }
  private path(id: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('Недопустимый id партии');
    return join(this.dir, `${id}.json`);
  }
  async get(id: string): Promise<StoredGame | null> {
    const p = this.path(id);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, 'utf8')) as StoredGame;
  }
  async put(game: Game, expectedRev: number | null): Promise<StoredGame> {
    const cur = await this.get(game.id);
    if ((cur?.rev ?? null) !== expectedRev) throw new VersionConflictError(game.id);
    const rec: StoredGame = { game, rev: (cur?.rev ?? 0) + 1 };
    const p = this.path(game.id);
    writeFileSync(p + '.tmp', JSON.stringify(rec));
    renameSync(p + '.tmp', p);
    return rec;
  }
  private all(): StoredGame[] {
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as StoredGame);
  }
  async findByChat(chatId: string): Promise<string | null> {
    return this.all().find((x) => x.game.chatId === chatId && isActive(x.game))?.game.id ?? null;
  }
  async listActive(): Promise<string[]> {
    return this.all().filter((x) => isActive(x.game)).map((x) => x.game.id);
  }
}
