// npm run upload-case -- <папка сценария> <id>
// Проверяет сценарий и кладёт его в Redis (ключи case:<id>:*). Печатает только числа.
// Ключи Redis берутся из .env.production.local (vercel env pull) или переменных окружения.
import { loadCase } from '../src/case/load.ts';
import { assertCaseValid, CaseRejectedError } from '../src/case/checks.ts';
import { uploadCase } from '../src/case/remote.ts';
import { UpstashKv } from '../src/store/kv.ts';

const [dir, id] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!dir || !id || !/^[a-z0-9-]{1,40}$/.test(id)) {
  console.error('Использование: npm run upload-case -- <папка> <id из латиницы, цифр и дефиса>');
  process.exit(2);
}
try {
  const b = loadCase(dir);
  assertCaseValid(b);
  const r = await uploadCase(UpstashKv.fromEnv(), dir, id);
  console.log(`Загружено: ${r.caseId}, документов ${r.docs}, файлов-картинок ${r.images}, ${(r.bytes / 1024).toFixed(0)} КБ`);
} catch (e) {
  if (e instanceof CaseRejectedError) {
    console.error('Сценарий не прошёл проверки: ' + e.results.filter((x) => x.status === 'fail').map((x) => x.code).join(', '));
    process.exit(1);
  }
  console.error('Ошибка: ' + (e as Error).message.replace(/https?:\/\/\S+/g, '<url>'));
  process.exit(1);
}
