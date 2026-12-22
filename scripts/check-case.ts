// npm run check-case -- <папка сценария> [--images] [--verbose]
// Печатает только итоги проверок: коды, статусы и числа. Тексты дела не печатаются
// (кроме --verbose: слова, которых нет в словаре, — только для владельца на своём компьютере).
import { loadCase, CaseLoadError } from '../src/case/load.ts';
import { runChecks, checksPassed } from '../src/case/checks.ts';

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--'));
if (!dir) {
  console.error('Укажите папку сценария: npm run check-case -- <путь> [--images] [--verbose]');
  process.exit(2);
}
try {
  const bundle = loadCase(dir);
  const res = runChecks(bundle, { checkImages: args.includes('--images') });
  const verbose = args.includes('--verbose');
  console.log(`Сценарий ${bundle.pub.meta.id} v${bundle.pub.meta.version}: персонажей ${bundle.pub.characters.length}, улик ${bundle.pub.evidence.length}, запросов ${bundle.pub.requests.length}, фальшивок ${bundle.pub.mole.fakes.length}`);
  for (const r of res) {
    console.log(`${r.code} ${r.status.toUpperCase().padEnd(4)} ${r.summary}`);
    for (const d of r.details.slice(0, verbose ? 1000 : 20)) console.log(`     ${d}`);
    if (verbose) for (const w of r.words ?? []) console.log(`     · ${w}`);
  }
  console.log(checksPassed(res) ? 'ИТОГ: принят' : 'ИТОГ: не принят');
  process.exit(checksPassed(res) ? 0 : 1);
} catch (e) {
  if (e instanceof CaseLoadError) {
    console.error(`Не загружен: ${e.issues.length} ошибок схемы`);
    for (const i of e.issues.slice(0, 30)) console.error(`  ${i.replace(/:[^:]*$/, (m) => m)}`);
    process.exit(1);
  }
  throw e;
}
