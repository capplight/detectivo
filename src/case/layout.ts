// Раскладка ролей по числу игроков и получатели каждой выдачи.
import type { CaseRole, Evidence, PublicCase, Release, CaseRequest } from './schema.ts';

/** «Место» за столом: роль игрока в партии. При 4 игроках два эксперта сливаются в expert. */
export type Seat = 'investigator' | 'forensic_med' | 'forensic' | 'operative' | 'analyst' | 'profiler' | 'expert';
export type Target = Seat | 'group';

/**
 * Места при данном числе игроков. Раскладка материалов в сценарии рассчитана на 4 места при 4 игроках
 * (эксперты слиты), 4 места при 5 (без аналитика) и 5 мест при 6. Лишнему игроку достаётся место
 * психолога-профайлера: общие материалы и заметки о поведении на допросах (см. ЯДРО.md).
 */
export function seatsFor(players: number, pub: PublicCase): Seat[] {
  const sixth = pub.meta.sixth_role;
  let base: Seat[];
  if (players === 4) base = ['investigator', 'expert', 'operative', sixth];
  else if (players === 5) base = ['investigator', 'forensic_med', 'forensic', 'operative'];
  else if (players === 6) base = ['investigator', 'forensic_med', 'forensic', 'operative', sixth];
  else throw new Error(`Число игроков ${players} не поддерживается (нужно 4–6)`);
  for (const extra of ['profiler', 'analyst'] as const) if (base.length < players && !base.includes(extra)) base.push(extra);
  return base;
}

/** Места, которым сценарий выдаёт документы (профайлер получает только общие материалы). */
export function materialSeats(seats: readonly Seat[], pub: PublicCase): Seat[] {
  return seats.filter((s) => s !== 'profiler' || pub.meta.sixth_role === 'profiler');
}

/** Какое место получает материалы роли сценария. null — некому (например, профайлера нет). */
export function seatForRole(role: CaseRole, seats: readonly Seat[]): Seat | null {
  if ((role === 'forensic_med' || role === 'forensic') && seats.includes('expert')) return 'expert';
  if (seats.includes(role)) return role;
  if (role === 'analyst') return 'investigator';
  return null;
}

/** Роли сценария, которые покрывает место (для фальшивок крота и меню запросов). */
export function rolesOfSeat(seat: Seat, seats: readonly Seat[]): CaseRole[] {
  const all: CaseRole[] = ['investigator', 'forensic_med', 'forensic', 'operative', 'analyst', 'profiler'];
  return all.filter((r) => seatForRole(r, seats) === seat);
}

export interface Recipient {
  to: Target;
  version: 'full' | 'fragment';
  day?: number;
  on_request?: string;
  option?: string;
  part?: string;
  /** отдельный файл фрагмента (release[].file) */
  file?: string;
}

function onlyPlayersOk(r: Release, players: number): boolean {
  if (r.only_players === undefined) return true;
  return Array.isArray(r.only_players) ? r.only_players.includes(players) : r.only_players === players;
}

/**
 * Получатели улики при данном числе игроков: учитывает only_players, five_player_layout
 * (при 5 игроках меняется только получатель, день и часть фрагмента берутся из release)
 * и слияние ролей. Если одно место получает и полную версию, и фрагмент, остаётся полная.
 */
export function recipientsOf(ev: Evidence, players: number, pub: PublicCase): Recipient[] {
  const seats = seatsFor(players, pub);
  let rel: Release[] = ev.release.filter((r) => onlyPlayersOk(r, players));
  const layout = pub.five_player_layout?.[ev.id];
  if (players === 5 && layout && !seats.includes('analyst')) {
    const analystEntries = rel.filter((r) => r.to === 'analyst');
    const template = analystEntries[0] ?? rel[0];
    const fragPart = rel.find((r) => r.version === 'fragment')?.part ?? template?.part;
    rel = rel.filter((r) => r.to !== 'analyst');
    for (const l of layout) {
      rel.push({
        ...template,
        to: l.to,
        version: l.version,
        part: l.version === 'fragment' ? fragPart : undefined,
        file: l.version === 'fragment' ? rel.find((r) => r.version === 'fragment')?.file : undefined,
      } as Release);
    }
  }
  const out = new Map<string, Recipient>();
  for (const r of rel) {
    const to: Target | null = r.to === 'group' ? 'group' : seatForRole(r.to, seats);
    if (!to) continue;
    const key = `${to}|${r.day ?? ''}|${r.on_request ?? ''}|${r.option ?? ''}`;
    const prev = out.get(key);
    if (prev && prev.version === 'full') continue;
    out.set(key, { to, version: r.version, day: r.day, on_request: r.on_request, option: r.option, part: r.part, file: r.file });
  }
  return [...out.values()];
}

/** Какое место делает запрос (при 5 игроках запросы аналитика делает следователь). */
export function seatForRequest(req: CaseRequest, seats: readonly Seat[]): Seat | null {
  return seatForRole(req.role, seats);
}

export function evidenceGivenBy(req: CaseRequest): string[] {
  if (Array.isArray(req.options)) return req.options.map((o) => o.gives);
  if (Array.isArray(req.gives)) return req.gives;
  return [req.gives];
}
