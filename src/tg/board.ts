// Доска картинкой: satori раскладывает (текст превращается в контуры, кириллица из шрифта PT Sans),
// resvg-wasm переводит SVG в PNG. Без нативных модулей — работает в функции Vercel.
import satori from 'satori';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import type { CaseBundle } from '../case/load.ts';
import type { Game } from '../game/types.ts';
import { RULES } from '../game/engine.ts';

export interface BoardAssets {
  fonts: { name: string; data: ArrayBuffer | Uint8Array; weight: 400 | 700 }[];
  wasm: ArrayBuffer | Uint8Array;
}

let wasmReady: Promise<void> | null = null;

type El = { type: string; props: { style?: Record<string, unknown>; children?: unknown } };
const h = (type: string, style: Record<string, unknown>, children?: unknown): El => ({ type, props: { style, children } });

/** Подмножества шрифта грузятся под разными именами: satori ищет глиф по списку семейств. */
const FAMILY = 'PTL, PTC, PTX';

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Что показывать на доске: только то, что группа уже нашла, и пометки игроков. */
export function boardModel(g: Game, b: CaseBundle) {
  const items = g.found
    .filter((id) => !id.startsWith('verdict:'))
    .map((id) => ({ id, title: b.index.evidence.get(id)?.title ?? b.index.fakes.get(id)?.title ?? 'материал' }));
  const people = b.pub.characters.filter((c) => c.from_day <= Math.max(1, g.day)).map((c) => ({ id: c.id, title: `${c.name} — ${c.public_role}` }));
  const hintsLeft = RULES.hintsPaid - g.hints.filter((x) => !x.auto).length;
  return {
    title: b.pub.meta.title,
    status: `День ${g.day} из ${g.days} · запросов ${g.tokens} · подсказок ${hintsLeft}`,
    people,
    items,
    links: g.board.links.map((l) => `${l.a} — ${l.b}: ${l.label}`),
    timeline: [...g.board.timeline].sort((x, y) => x.time.localeCompare(y.time)).map((t) => `${t.time}  ${t.item}`),
    theories: g.board.theories.map((t) => t.text),
  };
}

export async function renderBoard(g: Game, b: CaseBundle, assets: BoardAssets): Promise<Uint8Array> {
  wasmReady ??= initWasm(assets.wasm);
  await wasmReady;
  const m = boardModel(g, b);
  const W = 1600;
  const H = 1200;
  const card = (id: string, title: string, accent: string) =>
    h('div', { display: 'flex', flexDirection: 'column', width: 228, height: 48, margin: 4, padding: '6px 8px', backgroundColor: '#f4f1ea', borderLeft: `5px solid ${accent}`, color: '#1d1d1d' }, [
      h('div', { fontSize: 16, fontWeight: 700 }, id),
      h('div', { fontSize: 13, color: '#444' }, cut(title, 36)),
    ]);
  const list = (head: string, lines: string[], max: number) =>
    h('div', { display: 'flex', flexDirection: 'column', marginBottom: 14 }, [
      h('div', { fontSize: 18, fontWeight: 700, color: '#e8e2d4', marginBottom: 4 }, head),
      ...(lines.length ? lines.slice(-max) : ['—']).map((l) => h('div', { fontSize: 15, color: '#cfc9bb' }, cut(l, 62))),
    ]);
  const tree = h('div', { display: 'flex', flexDirection: 'column', width: W, height: H, backgroundColor: '#2b2f33', padding: 28, fontFamily: FAMILY }, [
    h('div', { display: 'flex', flexDirection: 'column', borderBottom: '2px solid #6b6f73', paddingBottom: 10, marginBottom: 14 }, [
      h('div', { fontSize: 34, fontWeight: 700, color: '#f2efe8', flexShrink: 1 }, `Дело «${m.title}»`),
      h('div', { fontSize: 22, color: '#cfc9bb', marginTop: 4 }, m.status),
    ]),
    h('div', { display: 'flex', flexGrow: 1 }, [
      h('div', { display: 'flex', flexDirection: 'column', width: 1040 }, [
        h('div', { fontSize: 18, fontWeight: 700, color: '#e8e2d4', marginBottom: 4 }, 'Лица'),
        h('div', { display: 'flex', flexWrap: 'wrap', marginBottom: 10 }, m.people.slice(0, 12).map((p) => card(p.id, p.title, '#8a6d3b'))),
        h('div', { fontSize: 18, fontWeight: 700, color: '#e8e2d4', marginBottom: 4 }, `Материалы (${m.items.length})`),
        h('div', { display: 'flex', flexWrap: 'wrap' }, m.items.slice(-48).map((e) => card(e.id, e.title, '#4f6d7a'))),
      ]),
      h('div', { display: 'flex', flexDirection: 'column', width: 460, paddingLeft: 24, borderLeft: '1px solid #55595d' }, [
        list('Нити', m.links, 14),
        list('Лента времени', m.timeline, 12),
        list('Версии', m.theories, 3),
      ]),
    ]),
  ]);
  const svg = await satori(tree as never, { width: W, height: H, fonts: assets.fonts.map((f) => ({ name: f.name, data: f.data as ArrayBuffer, weight: f.weight, style: 'normal' as const })) });
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: W } }).render().asPng();
  return png;
}
