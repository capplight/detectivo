// Сценарий на сервере: хранится в Redis, а не в файлах деплоя. Разгадка — отдельным ключом.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parse } from 'yaml';
import type { Kv } from '../store/kv.ts';
import { parseCase, type CaseBundle } from './load.ts';
import { readDocument } from './docs.ts';

export const CK = {
  pub: (id: string) => `case:${id}:pub`,
  secret: (id: string) => `case:${id}:secret`,
  docs: (id: string) => `case:${id}:docs`,
  img: (id: string, path: string) => `case:${id}:img:${path}`,
  meta: (id: string) => `case:${id}:meta`,
  list: 'cases',
};

/** Upstash Free: запрос до 10 МБ. Берём запас. */
export const MAX_VALUE_BYTES = 8 * 1024 * 1024;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

export interface UploadReport {
  caseId: string;
  docs: number;
  images: number;
  bytes: number;
}

/** Загрузить папку сценария в Redis под id. Документы (.md/.txt) — хэшем, картинки — base64 по ключу. */
export async function uploadCase(kv: Kv, dir: string, caseId: string): Promise<UploadReport> {
  const caseRaw = parse(readFileSync(join(dir, 'case.yaml'), 'utf8'));
  const solPath = join(dir, 'solution.yaml');
  const solRaw = existsSync(solPath) ? parse(readFileSync(solPath, 'utf8')) : {};
  const pub = JSON.stringify(caseRaw);
  const secret = JSON.stringify(solRaw);
  let bytes = pub.length + secret.length;
  for (const v of [pub, secret]) if (Buffer.byteLength(v) > MAX_VALUE_BYTES) throw new Error('Сценарий больше лимита запроса Upstash');
  const docs: Record<string, string> = {};
  let images = 0;
  const imageWrites: [string, string][] = [];
  for (const file of walk(dir)) {
    const rel = relative(dir, file).split(sep).join('/');
    if (rel === 'case.yaml' || rel === 'solution.yaml') continue;
    if (/\.(md|txt)$/i.test(rel)) {
      if (rel.split('/').length === 1) continue; // заметки автора в корне папки (БИБЛИЯ, ПРОВЕРКА…) не загружаются
      docs[rel] = readFileSync(file, 'utf8');
    } else if (/\.(jpe?g|png|webp|mp3|ogg)$/i.test(rel)) {
      const b64 = readFileSync(file).toString('base64');
      if (b64.length > MAX_VALUE_BYTES) throw new Error(`Файл больше лимита: ${rel}`);
      imageWrites.push([rel, b64]);
    }
  }
  const docsJson = JSON.stringify(docs);
  bytes += docsJson.length;
  if (Buffer.byteLength(docsJson) > MAX_VALUE_BYTES) throw new Error('Документы больше лимита запроса Upstash');
  await kv.set(CK.pub(caseId), pub);
  await kv.set(CK.secret(caseId), secret);
  await kv.set(CK.docs(caseId), docsJson);
  for (const [rel, b64] of imageWrites) {
    await kv.set(CK.img(caseId, rel), b64);
    bytes += b64.length;
    images++;
  }
  await kv.set(CK.meta(caseId), JSON.stringify({ uploadedAt: new Date().toISOString(), docs: Object.keys(docs).length, images }));
  await kv.sadd(CK.list, caseId);
  return { caseId, docs: Object.keys(docs).length, images, bytes };
}

const cache = new Map<string, { at: number; bundle: CaseBundle }>();
const CACHE_MS = 5 * 60 * 1000;

/** Загрузить сценарий из Redis (с кэшем в памяти функции). */
export async function loadCaseFromKv(kv: Kv, caseId: string, now = Date.now()): Promise<CaseBundle | null> {
  const hit = cache.get(caseId);
  if (hit && now - hit.at < CACHE_MS) return hit.bundle;
  const [pub, secret] = await Promise.all([kv.get(CK.pub(caseId)), kv.get(CK.secret(caseId))]);
  // документы — одним значением (меньше запросов к REST)
  if (!pub) return null;
  const bundle = parseCase(JSON.parse(pub), secret ? JSON.parse(secret) : {}, `kv:${caseId}`);
  const docsJson = await kv.get(CK.docs(caseId));
  bundle.docs = new Map(Object.entries(docsJson ? (JSON.parse(docsJson) as Record<string, string>) : {}));
  cache.set(caseId, { at: now, bundle });
  return bundle;
}

export function clearCaseCache(): void {
  cache.clear();
}

/** Текст документа: из загруженных в Redis или с диска. */
export function docText(b: CaseBundle, file: string | undefined): string | null {
  if (!file) return null;
  if (b.docs) return b.docs.get(file) ?? null;
  return readDocument(b.baseDir, file);
}
