// Прогон на настоящем деле: только если папка сценария есть на диске (в репозитории её нет).
// Печатаются и проверяются только числа и коды, без текстов дела.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadCase } from '../src/case/load.ts';
import { runChecks } from '../src/case/checks.ts';
import { buildPrompt } from '../src/interrogate/prompt.ts';
import { tick } from '../src/game/engine.ts';
import { ROOT, startTable, at } from './helpers.ts';

function firstCaseDir(): string {
  const base = join(ROOT, 'сценарий');
  if (!existsSync(base)) return '';
  const sub = readdirSync(base).find((d) => existsSync(join(base, d, 'case.yaml')));
  return sub ? join(base, sub) : '';
}
const DIR = process.env.REAL_CASE_DIR ?? firstCaseDir();
const has = !!DIR && existsSync(join(DIR, 'case.yaml'));

test('настоящее дело: проверки C0–C9 без провалов (картинки — отдельно)', { skip: !has && 'нет папки сценария' }, () => {
  const b = loadCase(DIR);
  const res = runChecks(b);
  const failed = res.filter((r) => r.status === 'fail').map((r) => r.code);
  assert.deepEqual(failed, []);
});

test('настоящее дело: промпты персонажей без текстов разгадки', { skip: !has && 'нет папки сценария' }, () => {
  const b = loadCase(DIR);
  const all = new Set(b.pub.characters.flatMap((c) => c.knows.map((f) => f.id)));
  const secret = [...b.secret.timeline_truth.map((x) => x.event), ...b.secret.false_versions.map((x) => x.text)].filter((x) => x.length > 30);
  let leaks = 0;
  for (const c of b.pub.characters) {
    const p = buildPrompt(b.pub, c.id, { day: 7, unlockedFacts: all, firedConfessions: new Set(), allConditional: true });
    for (const s of secret) if (p.fullText.includes(s)) leaks++;
    for (const a of c.confessions) if (p.fullText.includes(a.text)) leaks++;
  }
  assert.equal(leaks, 0);
});

test('настоящее дело: 7 дней выдачи на 4, 5 и 6 игроков без ошибок', { skip: !has && 'нет папки сценария' }, () => {
  const b = loadCase(DIR);
  for (const n of [4, 5, 6]) {
    const t = startTable(b, n, { mole: true });
    const r = tick(t.game, b, at(7));
    assert.equal(r.game.day, 7);
    assert.equal(r.game.status, 'accusation');
    assert.ok(r.game.deliveries.length > 30);
  }
});
