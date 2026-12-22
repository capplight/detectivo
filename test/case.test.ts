import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { CaseLoadError } from '../src/case/load.ts';
import { runChecks, assertCaseValid, CaseRejectedError, checksPassed } from '../src/case/checks.ts';
import { recipientsOf, seatsFor } from '../src/case/layout.ts';
import { stem, sameStem, Vocabulary, capitalizedNames } from '../src/case/morph.ts';
import { documentBody, pickVariant, fillPlaceholders, calendarDate, readDocument } from '../src/case/docs.ts';
import { sample, sampleRaw, sampleFrom, ROOT, SAMPLE_DIR } from './helpers.ts';

const status = (res: ReturnType<typeof runChecks>, code: string) => res.find((r) => r.code === code)!.status;

test('сэмпл загружается и проходит все проверки (картинки — предупреждение)', () => {
  const b = sample();
  assert.equal(b.pub.characters.length, 3);
  assert.equal(b.pub.evidence.length, 15);
  const res = runChecks(b);
  for (const r of res) assert.notEqual(r.status, 'fail', `${r.code}: ${r.details.join('; ')}`);
  assert.equal(status(res, 'C8'), 'warn');
  assert.equal(res.length, 10);
});

test('разгадка не попадает в публичную часть', () => {
  const b = sample();
  const pub = JSON.stringify(b.pub);
  assert.ok(!pub.includes('true_links'));
  assert.ok(!('solution' in (b.pub as object)));
  for (const r of b.secret.reveal) assert.ok(!pub.includes(r.text.slice(0, 30)));
});

test('формат одного файла из МЕХАНИКА.md: solution и теги улик переносятся в секрет', () => {
  const { caseRaw, solRaw } = sampleRaw();
  const merged = { ...caseRaw, ...solRaw };
  merged.evidence = caseRaw.evidence.map((e: any) => (e.id === 'E09' ? { ...e, is_key_for: ['why'] } : e));
  const b = sampleFrom(merged, undefined);
  assert.equal(b.secret.solution.who, 'P2');
  assert.deepEqual(b.secret.evidence_tags?.E09?.is_key_for, ['why']);
  assert.ok(!JSON.stringify(b.pub).includes('is_key_for'));
  assert.ok(checksPassed(runChecks(b)));
});

test('поломанная схема: понятная ошибка с путём', () => {
  const { caseRaw, solRaw } = sampleRaw();
  delete caseRaw.characters[0].persona;
  caseRaw.evidence[1].release[0].to = 'janitor';
  delete solRaw.solution.who;
  assert.throws(
    () => sampleFrom(caseRaw, solRaw),
    (e: unknown) => {
      assert.ok(e instanceof CaseLoadError);
      const msg = e.issues.join('\n');
      assert.match(msg, /case\.yaml: characters\.0\.persona/);
      assert.match(msg, /case\.yaml: evidence\.1\.release\.0\.to/);
      assert.match(msg, /solution\.yaml: solution\.who/);
      return true;
    },
  );
});

test('поломанный сценарий отклоняется проверками с перечнем, что поправить', () => {
  const { caseRaw, solRaw } = sampleRaw();
  solRaw.key_questions_evidence.who = ['E01', 'E04']; // C1: всё рано
  solRaw.false_versions = solRaw.false_versions.slice(0, 1); // C2
  caseRaw.requests[0].gives = 'E99'; // C0
  caseRaw.evidence.find((e: any) => e.id === 'E11').release.push({ day: 2, to: 'operative', version: 'full' }); // C5
  caseRaw.evidence.find((e: any) => e.id === 'E06').release = [{ day: 2, to: 'group', version: 'full' }]; // C7: день 3 пустой
  caseRaw.mole.fakes[0].flaw = undefined; // C6
  caseRaw.characters[1].persona += ' ' + solRaw.timeline_truth[0].event; // C9: утечка разгадки
  caseRaw.characters[0].knows[0].text += ' Встретил Василия Пупкина 31.12.2030.'; // C4
  const b = sampleFrom(caseRaw, solRaw);
  const res = runChecks(b);
  for (const c of ['C0', 'C1', 'C2', 'C4', 'C5', 'C6', 'C7', 'C9']) assert.equal(status(res, c), 'fail', c);
  assert.throws(
    () => assertCaseValid(b),
    (e: unknown) => {
      assert.ok(e instanceof CaseRejectedError);
      assert.match(e.message, /C1 .*who: нет улики с дня 4/);
      assert.match(e.message, /C0 .*R1\.gives:E99/);
      assert.match(e.message, /C9 .*P2: текст из разгадки/);
      return true;
    },
  );
});

test('проверка 8: с флагом картинок отсутствующие файлы — ошибка', () => {
  const b = sample();
  const res = runChecks(b, { checkImages: true });
  const c8 = res.find((r) => r.code === 'C8')!;
  assert.equal(c8.status, 'fail');
  assert.ok(c8.details.some((d) => d.startsWith('P1:')));
  const { caseRaw, solRaw } = sampleRaw();
  caseRaw.meta.content_notes = '';
  assert.equal(status(runChecks(sampleFrom(caseRaw, solRaw)), 'C8'), 'fail');
});

test('раскладка: слияние экспертов на 4, раскладка аналитика на 5', () => {
  const b = sample();
  assert.deepEqual(seatsFor(4, b.pub), ['investigator', 'expert', 'operative', 'analyst']);
  assert.deepEqual(seatsFor(5, b.pub), ['investigator', 'forensic_med', 'forensic', 'operative', 'profiler']);
  assert.deepEqual(seatsFor(6, b.pub), ['investigator', 'forensic_med', 'forensic', 'operative', 'analyst', 'profiler']);
  const e07 = b.index.evidence.get('E07')!;
  assert.deepEqual(recipientsOf(e07, 4, b.pub).map((r) => `${r.to}:${r.version}`).sort(), ['expert:full', 'investigator:fragment']);
  assert.deepEqual(recipientsOf(e07, 6, b.pub).map((r) => r.to).sort(), ['forensic', 'forensic_med']);
  const e05 = b.index.evidence.get('E05')!;
  const five = recipientsOf(e05, 5, b.pub);
  assert.deepEqual(five.map((r) => `${r.to}:${r.version}:${r.day}`).sort(), ['investigator:fragment:2', 'operative:full:2']);
  assert.equal(five.find((r) => r.to === 'investigator')!.part, 'последняя сводка');
});

test('морфология: сравнение по основе и поиск имён', () => {
  assert.ok(sameStem('Крылову', 'Крылов'));
  assert.ok(sameStem('Воронцовой', 'Воронцова'));
  assert.ok(sameStem('Буревестнике', 'Буревестник'));
  assert.ok(!sameStem('Лунёв', 'Луна'));
  assert.equal(stem('Ёлкой'), 'елк');
  const v = new Vocabulary().addText('Аркадий Крылов; катер Буревестник; 10.09.2031; 22:40');
  assert.deepEqual(v.unknownIn('Я видел, как Аркадий Крылов ушёл на Буревестнике в 22:40.'), { names: [], dates: [], times: [] });
  const u = v.unknownIn('Потом пришёл Василий, это было 12.09 в 23:59.');
  assert.deepEqual(u, { names: ['Василий'], dates: ['12.09'], times: ['23:59'] });
  assert.deepEqual(capitalizedNames('Да. Он сказал: «Нет». А потом — Крылов.'), ['Крылов']);
});

test('документы: шапка убирается, вариант выбирается, плейсхолдеры подставляются', () => {
  const md = readDocument(SAMPLE_DIR, 'docs/E13.md')!;
  const body = documentBody(md);
  assert.ok(!body.includes('**Выдача:**'));
  assert.match(pickVariant(body, 'А'), /незарегистрированные/);
  assert.ok(!pickVariant(body, 'А').includes('Нарушений'));
  assert.match(pickVariant(body, 'В'), /Нарушений в работе группы не установлено/);
  const e12 = documentBody(readDocument(SAMPLE_DIR, 'docs/E12.md')!);
  assert.match(pickVariant(e12, 'Б'), /исключается/);
  assert.ok(!pickVariant(e12, 'Б').includes('совпадают'));
  assert.equal(fillPlaceholders('от {{дата_выдачи}} {{нет}}', { 'дата_выдачи': '15.09.2031' }), 'от 15.09.2031 {{нет}}');
  assert.equal(calendarDate('30.12.2031', 3), '01.01.2032');
});

test('npm run check-case печатает только коды и числа', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'check-case.ts'), SAMPLE_DIR], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ИТОГ: принят/);
  assert.match(r.stdout, /^C9 OK/m);
  const b = sample();
  for (const name of [...b.pub.glossary.people, ...b.pub.characters.map((c) => c.persona.slice(0, 20))]) assert.ok(!r.stdout.includes(name), 'в выводе текст дела');
  const bad = spawnSync(process.execPath, [join(ROOT, 'scripts', 'check-case.ts'), join(ROOT, 'fixtures')], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
});
