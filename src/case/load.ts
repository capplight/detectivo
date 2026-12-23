// Загрузка сценария: case.yaml + solution.yaml. Разгадка хранится отдельно от публичной части,
// чтобы функции для ИИ физически не могли до неё дотянуться.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type * as z from 'zod/v4';
import {
  PublicCaseSchema,
  SecretSchema,
  type PublicCase,
  type Secret,
  type Evidence,
  type CaseRequest,
  type Character,
  type Fake,
} from './schema.ts';

export class CaseLoadError extends Error {
  readonly issues: string[];
  constructor(message: string, issues: string[]) {
    super(message + (issues.length ? ':\n- ' + issues.join('\n- ') : ''));
    this.name = 'CaseLoadError';
    this.issues = issues;
  }
}

export interface CaseIndex {
  evidence: Map<string, Evidence>;
  requests: Map<string, CaseRequest>;
  characters: Map<string, Character>;
  fakes: Map<string, Fake>;
  /** id признания -> id персонажа */
  confessionOwner: Map<string, string>;
  /** id факта -> id персонажа */
  factOwner: Map<string, string>;
}

export interface CaseBundle {
  pub: PublicCase;
  secret: Secret;
  index: CaseIndex;
  /** папка сценария, относительно неё лежат файлы документов и картинок */
  baseDir: string;
  /** документы, загруженные не с диска (из Redis): путь -> текст */
  docs?: Map<string, string>;
}

function formatIssues(file: string, error: z.ZodError): string[] {
  return error.issues.map((i) => `${file}: ${i.path.join('.') || '<корень>'}: ${i.message}`);
}

function readYaml(path: string): unknown {
  try {
    return parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new CaseLoadError(`Не читается ${path}`, [String((e as Error).message)]);
  }
}

/** Секретные блоки, которые формат МЕХАНИКА.md разрешает держать прямо в case.yaml. */
const SECRET_TOP_KEYS = ['solution', 'timeline_truth', 'false_versions', 'reveal', 'key_questions_evidence', 'evidence_tags', 'mole_knows'];

/** Разделяет сырые данные на публичную часть и разгадку (поддерживает и один файл, и два). */
export function splitRaw(caseRaw: unknown, solutionRaw: unknown): { pubRaw: Record<string, unknown>; secretRaw: Record<string, unknown> } {
  if (!caseRaw || typeof caseRaw !== 'object') throw new CaseLoadError('case.yaml пустой или не объект', []);
  const pubRaw: Record<string, unknown> = { ...(caseRaw as Record<string, unknown>) };
  const secretRaw: Record<string, unknown> = solutionRaw && typeof solutionRaw === 'object' ? { ...(solutionRaw as Record<string, unknown>) } : {};
  for (const key of SECRET_TOP_KEYS) {
    if (key in pubRaw) {
      if (!(key in secretRaw)) secretRaw[key] = pubRaw[key];
      delete pubRaw[key];
    }
  }
  // mole.knows из формата МЕХАНИКА.md -> mole_knows
  const mole = pubRaw.mole as Record<string, unknown> | undefined;
  if (mole && typeof mole === 'object' && 'knows' in mole) {
    const { knows, ...rest } = mole;
    if (!secretRaw.mole_knows) secretRaw.mole_knows = knows;
    pubRaw.mole = rest;
  }
  // solution.options (МЕХАНИКА.md) -> report_options; верный ответ остаётся только в solution
  const sol = secretRaw.solution as Record<string, unknown> | undefined;
  if (sol && typeof sol === 'object' && sol.options && !pubRaw.report_options) {
    pubRaw.report_options = sol.options;
  }
  // теги улик из case.yaml (is_key_for, refutes, supports) тоже часть разгадки
  if (Array.isArray(pubRaw.evidence)) {
    const tags: Record<string, Record<string, unknown>> = { ...((secretRaw.evidence_tags as Record<string, Record<string, unknown>>) ?? {}) };
    pubRaw.evidence = (pubRaw.evidence as Record<string, unknown>[]).map((e) => {
      if (!e || typeof e !== 'object') return e;
      const { is_key_for, refutes, supports, ...rest } = e;
      if (is_key_for || refutes || supports) {
        const id = String(e.id);
        tags[id] = { ...(tags[id] ?? {}), ...(is_key_for ? { is_key_for } : {}), ...(refutes ? { refutes } : {}), ...(supports ? { supports } : {}) };
      }
      return rest;
    });
    if (Object.keys(tags).length) secretRaw.evidence_tags = tags;
  }
  return { pubRaw, secretRaw };
}

export function buildIndex(pub: PublicCase): CaseIndex {
  const index: CaseIndex = {
    evidence: new Map(),
    requests: new Map(),
    characters: new Map(),
    fakes: new Map(),
    confessionOwner: new Map(),
    factOwner: new Map(),
  };
  const dup: string[] = [];
  const put = <T>(m: Map<string, T>, id: string, v: T) => {
    if (m.has(id)) dup.push(id);
    m.set(id, v);
  };
  for (const e of pub.evidence) put(index.evidence, e.id, e);
  for (const r of pub.requests) put(index.requests, r.id, r);
  for (const c of pub.characters) {
    put(index.characters, c.id, c);
    for (const a of c.confessions) put(index.confessionOwner, a.id, c.id);
    for (const f of c.knows) put(index.factOwner, f.id, c.id);
  }
  for (const f of pub.mole.fakes) put(index.fakes, f.id, f);
  if (dup.length) throw new CaseLoadError('Повторяются id', dup);
  return index;
}

export function parseCase(caseRaw: unknown, solutionRaw: unknown, baseDir: string): CaseBundle {
  const { pubRaw, secretRaw } = splitRaw(caseRaw, solutionRaw);
  const pubRes = PublicCaseSchema.safeParse(pubRaw);
  const secRes = SecretSchema.safeParse(secretRaw);
  const issues = [
    ...(pubRes.success ? [] : formatIssues('case.yaml', pubRes.error)),
    ...(secRes.success ? [] : formatIssues('solution.yaml', secRes.error)),
  ];
  if (!pubRes.success || !secRes.success) throw new CaseLoadError('Сценарий не прошёл схему', issues);
  const pub = pubRes.data;
  return { pub, secret: secRes.data, index: buildIndex(pub), baseDir };
}

/** Читает папку сценария: case.yaml и (если есть) solution.yaml. */
export function loadCase(dir: string): CaseBundle {
  const casePath = join(dir, 'case.yaml');
  if (!existsSync(casePath)) throw new CaseLoadError(`Нет файла ${casePath}`, []);
  const solPath = join(dir, 'solution.yaml');
  const solutionRaw = existsSync(solPath) ? readYaml(solPath) : undefined;
  return parseCase(readYaml(casePath), solutionRaw, dir);
}
