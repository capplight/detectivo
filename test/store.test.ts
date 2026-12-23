import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, FileStore, update, VersionConflictError, type GameStore } from '../src/store/store.ts';
import { tick } from '../src/game/engine.ts';
import { RedisStore } from '../src/store/redis.ts';
import { MemoryKv } from '../src/store/kv.ts';
import { uploadCase, loadCaseFromKv, docText, clearCaseCache } from '../src/case/remote.ts';
import { SAMPLE_DIR } from './helpers.ts';
import { sample, startTable, at } from './helpers.ts';

const b = sample();

async function contract(store: GameStore) {
  const t = startTable(b, 4, { mole: true });
  assert.equal(await store.get('g1'), null);
  const s1 = await store.put(t.game, null);
  assert.equal(s1.rev, 1);
  await assert.rejects(store.put(t.game, null), VersionConflictError);
  const got = await store.get('g1');
  assert.deepEqual(got!.game, JSON.parse(JSON.stringify(t.game)));
  assert.equal(await store.findByChat('chat1'), 'g1');
  assert.deepEqual(await store.listActive(), ['g1']);
  // update: прочитать, применить чистую функцию, сохранить с проверкой версии
  const r = await update(store, 'g1', (g) => tick(g, b, at(3)));
  assert.equal(r.game.day, 3);
  assert.equal((await store.get('g1'))!.rev, 2);
  await assert.rejects(store.put(r.game, 1), VersionConflictError);
  const closed = { ...r.game, status: 'closed' as const };
  await store.put(closed, 2);
  assert.deepEqual(await store.listActive(), []);
  assert.equal(await store.findByChat('chat1'), null);
}

test('хранилище в памяти', async () => {
  await contract(new MemoryStore());
});

test('хранилище в файлах', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'detective-store-'));
  try {
    await contract(new FileStore(dir));
    await assert.rejects(new FileStore(dir).get('../x'), /Недопустимый id/);
  } catch (e) {
    throw e;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('update повторяет при параллельной записи', async () => {
  const store = new MemoryStore();
  const t = startTable(b, 4, { mole: false });
  await store.put(t.game, null);
  let calls = 0;
  await update(store, 'g1', async (g) => {
    calls++;
    if (calls === 1) {
      const cur = await store.get('g1');
      await store.put(cur!.game, cur!.rev); // кто-то успел записать
    }
    return { game: g };
  });
  assert.equal(calls, 2);
});

test('хранилище в Redis (через память): сравнение версии, индекс чата, активные', async () => {
  const kv = new MemoryKv();
  const store = new RedisStore(kv);
  await contract(store);
  await store.remove('g1');
  assert.equal(await store.get('g1'), null);
});

test('сценарий в Redis: разгадка отдельным ключом, документы без заметок автора', async () => {
  const kv = new MemoryKv();
  const r = await uploadCase(kv, SAMPLE_DIR, 'sample');
  assert.equal(r.docs, 20);
  assert.ok(kv.data.has('case:sample:secret'));
  assert.ok(!(kv.data.get('case:sample:pub') ?? '').includes('true_links'));
  clearCaseCache();
  const b = (await loadCaseFromKv(kv, 'sample'))!;
  assert.equal(b.secret.solution.who, 'P2');
  assert.match(docText(b, 'docs/E01.md') ?? '', /Сообщение о происшествии/);
  assert.equal(await loadCaseFromKv(kv, 'нет'), null);
});
