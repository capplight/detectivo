// Ключ-значение поверх Upstash Redis (REST) и та же реализация в памяти для тестов.
import { Redis } from '@upstash/redis';

export interface Kv {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, opts?: { ex?: number }): Promise<void>;
  del(...keys: string[]): Promise<void>;
  sadd(key: string, member: string): Promise<void>;
  srem(key: string, member: string): Promise<void>;
  smembers(key: string): Promise<string[]>;
  /** Записать value в key, если версия в revKey равна expected ('' — ключа нет). Тогда revKey := next. */
  cas(key: string, revKey: string, expected: string, value: string, next: string): Promise<boolean>;
}

const CAS_SCRIPT = `
local r = redis.call('GET', KEYS[2])
if (r or '') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('SET', KEYS[2], ARGV[3])
return 1`;

export class UpstashKv implements Kv {
  private r: Redis;
  constructor(url: string, token: string) {
    this.r = new Redis({ url, token, automaticDeserialization: false });
  }
  static fromEnv(env: NodeJS.ProcessEnv = process.env): UpstashKv {
    const url = env.KV_REST_API_URL ?? env.UPSTASH_REDIS_REST_URL;
    const token = env.KV_REST_API_TOKEN ?? env.UPSTASH_REDIS_REST_TOKEN;
    if (!url || !token) throw new Error('Нет KV_REST_API_URL / KV_REST_API_TOKEN');
    return new UpstashKv(url, token);
  }
  async get(key: string) {
    const v = await this.r.get<string>(key);
    return v ?? null;
  }
  async set(key: string, value: string, opts?: { ex?: number }) {
    if (opts?.ex) await this.r.set(key, value, { ex: opts.ex });
    else await this.r.set(key, value);
  }
  async del(...keys: string[]) {
    if (keys.length) await this.r.del(...keys);
  }
  async sadd(key: string, member: string) {
    await this.r.sadd(key, member);
  }
  async srem(key: string, member: string) {
    await this.r.srem(key, member);
  }
  async smembers(key: string) {
    return (await this.r.smembers(key)).map(String);
  }
  async cas(key: string, revKey: string, expected: string, value: string, next: string) {
    const res = await this.r.eval(CAS_SCRIPT, [key, revKey], [expected, value, next]);
    return Number(res) === 1;
  }
}

export class MemoryKv implements Kv {
  readonly data = new Map<string, string>();
  readonly sets = new Map<string, Set<string>>();
  async get(key: string) {
    return this.data.get(key) ?? null;
  }
  async set(key: string, value: string) {
    this.data.set(key, value);
  }
  async del(...keys: string[]) {
    for (const k of keys) {
      this.data.delete(k);
      this.sets.delete(k);
    }
  }
  async sadd(key: string, member: string) {
    if (!this.sets.has(key)) this.sets.set(key, new Set());
    this.sets.get(key)!.add(member);
  }
  async srem(key: string, member: string) {
    this.sets.get(key)?.delete(member);
  }
  async smembers(key: string) {
    return [...(this.sets.get(key) ?? [])];
  }
  async cas(key: string, revKey: string, expected: string, value: string, next: string) {
    if ((this.data.get(revKey) ?? '') !== expected) return false;
    this.data.set(key, value);
    this.data.set(revKey, next);
    return true;
  }
}
