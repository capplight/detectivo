// Раскладка ролей по числу игроков и получатели каждой выдачи.
import type { CaseRole, Evidence, PublicCase, Release, CaseRequest } from './schema.ts';

/** «Место» за столом: роль игрока в партии. При 4 игроках два эксперта сливаются в expert. */
export type Seat = 'investigator' | 'forensic_med' | 'forensic' | 'operative' | 'analyst' | 'profiler' | 'expert';
export type Target = Seat | 'group';

export function seatsFor(players: number, pub: PublicCase): Seat[] {
  const sixth = pub.meta.sixth_role;
  if (players === 4) return ['investigator', 'expert', 'operative', sixth];
  if (players === 5) return ['investigator', 'forensic_med', 'forensic', 'operative'];
  if (players === 6) return ['investigator', 'forensic_med', 'forensic', 'operative', sixth];
  throw new Error(`Число игроков ${players} не поддерживается (нужно 4–6)`);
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
    out.set(key, { to, version: r.version, day: r.day, on_request: r.on_request, option: r.option, part: r.part });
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
