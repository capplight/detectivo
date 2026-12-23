// Сборка для Vercel в формате Build Output API v3: только две функции, без статических файлов.
// Сценарий в сборку не попадает: функции читают его из Redis. После сборки — проверка, что
// в .vercel/output нет ни одного файла дела.
import { build } from 'esbuild';
import { rmSync, mkdirSync, writeFileSync, copyFileSync, readdirSync, statSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, '.vercel', 'output');
const FUNCS = { telegram: 'server/telegram.ts', tick: 'server/tick.ts' };
const ASSETS: [string, string][] = [
  ['node_modules/@resvg/resvg-wasm/index_bg.wasm', 'resvg.wasm'],
  ...['latin', 'cyrillic', 'cyrillic-ext'].flatMap((s) =>
    [400, 700].map((w) => [`node_modules/@fontsource/pt-sans/files/pt-sans-${s}-${w}-normal.woff`, `pt-sans-${s}-${w}-normal.woff`] as [string, string]),
  ),
];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'static'), { recursive: true });

for (const [name, entry] of Object.entries(FUNCS)) {
  const dir = join(OUT, 'functions', 'api', `${name}.func`);
  mkdirSync(join(dir, 'assets'), { recursive: true });
  await build({
    entryPoints: [join(ROOT, entry)],
    outfile: join(dir, 'index.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    minify: false,
    legalComments: 'none',
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    logLevel: 'warning',
  });
  for (const [from, to] of ASSETS) copyFileSync(join(ROOT, from), join(dir, 'assets', to));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(
    join(dir, '.vc-config.json'),
    JSON.stringify({ runtime: 'nodejs22.x', handler: 'index.mjs', launcherType: 'Nodejs', maxDuration: 300, shouldAddHelpers: false }, null, 2),
  );
}

writeFileSync(
  join(OUT, 'config.json'),
  JSON.stringify(
    {
      version: 3,
      routes: [{ handle: 'filesystem' }],
      // раз в сутки — legacy cron (Hobby), раз в 15 минут — Vercel Schedules (Hobby, бета)
      crons: [{ path: '/api/tick', schedule: '0 6 * * *' }],
      schedules: { 'tick-15m': { schedule: '*/15 * * * *', path: '/api/tick' } },
    },
    null,
    2,
  ),
);

// Проверка: в сборке нет файлов из сценария (ищем имена папок и характерные файлы).
function walk(d: string): string[] {
  return readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
}
const files = walk(OUT);
const bad = files.filter((f) => /сценарий|case\.yaml|solution\.yaml|fixtures/i.test(f.slice(OUT.length)));
const bundles = files.filter((f) => f.endsWith('index.mjs'));
// строки из файлов сценария (если папка есть на этом компьютере) не должны встречаться в бандлах
const snippets: string[] = [];
const caseRoot = join(ROOT, 'сценарий');
if (existsSync(caseRoot)) {
  for (const f of walk(caseRoot).filter((x) => /\.(ya?ml|md)$/.test(x))) {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      const t = line.trim();
      if (t.length >= 50 && snippets.length < 5000) snippets.push(t.slice(0, 50));
    }
  }
}
const texts = bundles.map((f) => readFileSync(f, 'utf8'));
const leak = snippets.some((sn) => texts.some((t) => t.includes(sn)));
if (bad.length || leak) {
  console.error('В сборку попали файлы сценария, сборка остановлена.');
  process.exit(1);
}
console.log(`Сборка: функций ${Object.keys(FUNCS).length}, файлов ${files.length}, статических 0, проверено строк сценария ${snippets.length}`);
