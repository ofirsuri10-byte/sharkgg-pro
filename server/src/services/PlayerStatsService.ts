import { EntitlementFeature, UserRole } from '@prisma/client';

import { prisma } from '../lib/prisma';
import { centsFromDb } from '../poker/money';
import { assertClubExists, getClubRole, type ClubActor } from './clubAuth';
import { assertEntitlement } from './EntitlementService';
import { ForbiddenError, NotFoundError, ValidationError } from './errors';

/**
 * ClubGG-style opponent stats (HUD) — Sprint 21 DTO, real numbers since
 * Sprint 24: computed from hand history (`HandPlayer` rows, whose per-hand
 * flags are derived at write time by `computeHandStatFlags`) for this club,
 * over the retention window (`HAND_RETENTION_DAYS`). `stub` is always false
 * now. Fields we don't track yet (aggression, c-bet) stay `null` — never `0`,
 * which would read as a real measurement.
 *
 * Gate: caller must be a member of the club (or a platform ADMIN) — 403 — and
 * hold the `PLAYER_STATS` entitlement — 402 `ENTITLEMENT_REQUIRED`.
 */
export interface PlayerStatsDto {
  clubId: string;
  userId: string;
  nickname: string | null;
  /** God Mode synthetic seat (`mock-*`). Bots are recorded in hand history too. */
  isMock: boolean;
  /** Always false since Sprint 24 (kept for older clients). */
  stub: boolean;
  statsVersion: 1;

  /** Hands dealt in to this player in this club. */
  handsPlayed: number;
  /** Voluntarily put $ in pot preflop, % of hands (0–100, 1 decimal). */
  vpip: number;
  /** Preflop raise, % of hands (0–100, 1 decimal). */
  pfr: number;
  /** Preflop 3-bet, % of opportunities (faced exactly one raise) (0–100). */
  threeBet: number;
  /** Went to showdown, % of hands that saw the flop (0–100) — a.k.a. WTSD. */
  showdownPct: number;
  /** Won chips at showdown, % of showdowns reached (0–100) — a.k.a. W$SD. */
  wonAtShowdownPct: number;
  /** Net result at this club's tables, in cents (after rake). */
  netCents: number;
  /** Most chips (gross, all pots) won in a single hand, in cents. */
  biggestPotWonCents: number;

  /** @deprecated alias of `handsPlayed` (Sprint 21 name). */
  hands: number;
  /** @deprecated alias of `showdownPct`. */
  wtsd: number;
  /** @deprecated alias of `wonAtShowdownPct`. */
  wsd: number;
  /** Win rate, big blinds per 100 hands (1 decimal). */
  bbPer100: number;
  /** Not tracked yet. */
  aggressionFactor: number | null;
  /** Not tracked yet. */
  aggressionFrequency: number | null;
  /** Not tracked yet. */
  cbet: number | null;
  /** ISO time the stats were computed. */
  updatedAt: string;
}

/** Raw counts over a player's `HandPlayer` rows (one per hand). */
export interface PlayerStatCounts {
  hands: number;
  vpip: number;
  pfr: number;
  threeBet: number;
  threeBetOpp: number;
  sawFlop: number;
  showedDown: number;
  wonAtShowdown: number;
  netCents: number;
  biggestPotWonCents: number;
  /** Σ (net / big blind) over the hands — for bb/100. */
  netBigBlinds: number;
}

export interface ComputedPlayerStats {
  handsPlayed: number;
  vpip: number;
  pfr: number;
  threeBet: number;
  showdownPct: number;
  wonAtShowdownPct: number;
  netCents: number;
  biggestPotWonCents: number;
  bbPer100: number;
}

/** `n / d` as a percentage with 1 decimal; 0 when there's no denominator. */
export function pct(n: number, d: number): number {
  if (d <= 0) return 0;
  return Math.round((n * 1000) / d) / 10;
}

/** Pure: raw counts → the HUD numbers. */
export function computePlayerStats(c: PlayerStatCounts): ComputedPlayerStats {
  return {
    handsPlayed: c.hands,
    vpip: pct(c.vpip, c.hands),
    pfr: pct(c.pfr, c.hands),
    threeBet: pct(c.threeBet, c.threeBetOpp),
    showdownPct: pct(c.showedDown, c.sawFlop),
    wonAtShowdownPct: pct(c.wonAtShowdown, c.showedDown),
    netCents: c.netCents,
    biggestPotWonCents: c.biggestPotWonCents,
    bbPer100: c.hands > 0 ? Math.round((c.netBigBlinds / c.hands) * 1000) / 10 : 0,
  };
}

/** One SQL aggregate over the player's hands in the club. */
async function loadStatCounts(clubId: string, userId: string): Promise<PlayerStatCounts> {
  const rows = await prisma.$queryRaw<
    {
      hands: bigint;
      vpip: bigint;
      pfr: bigint;
      three_bet: bigint;
      three_bet_opp: bigint;
      saw_flop: bigint;
      showed_down: bigint;
      won_at_showdown: bigint;
      net_cents: bigint | null;
      biggest_won_cents: bigint | null;
      net_bb: number | null;
    }[]
  >`
    SELECT
      COUNT(*)                                        AS hands,
      COUNT(*) FILTER (WHERE hp."vpip")               AS vpip,
      COUNT(*) FILTER (WHERE hp."pfr")                AS pfr,
      COUNT(*) FILTER (WHERE hp."threeBet")           AS three_bet,
      COUNT(*) FILTER (WHERE hp."threeBetOpp")        AS three_bet_opp,
      COUNT(*) FILTER (WHERE hp."sawFlop")            AS saw_flop,
      COUNT(*) FILTER (WHERE hp."showedDown")         AS showed_down,
      COUNT(*) FILTER (WHERE hp."wonAtShowdown")      AS won_at_showdown,
      SUM(hp."netCents")::bigint                      AS net_cents,
      MAX(hp."wonCents")                              AS biggest_won_cents,
      SUM(hp."netCents"::float8 / NULLIF(h."bigBlindCents", 0)::float8)::float8 AS net_bb
    FROM hand_players hp
    JOIN hands h ON h.id = hp."handId"
    WHERE hp."clubId" = ${clubId} AND hp."userId" = ${userId}
  `;
  const r = rows[0];
  return {
    hands: Number(r?.hands ?? 0),
    vpip: Number(r?.vpip ?? 0),
    pfr: Number(r?.pfr ?? 0),
    threeBet: Number(r?.three_bet ?? 0),
    threeBetOpp: Number(r?.three_bet_opp ?? 0),
    sawFlop: Number(r?.saw_flop ?? 0),
    showedDown: Number(r?.showed_down ?? 0),
    wonAtShowdown: Number(r?.won_at_showdown ?? 0),
    netCents: centsFromDb(r?.net_cents ?? 0n),
    biggestPotWonCents: centsFromDb(r?.biggest_won_cents ?? 0n),
    netBigBlinds: r?.net_bb ?? 0,
  };
}

async function buildStats(
  clubId: string,
  userId: string,
  nickname: string | null,
  isMock: boolean,
): Promise<PlayerStatsDto> {
  const s = computePlayerStats(await loadStatCounts(clubId, userId));
  return {
    clubId,
    userId,
    nickname,
    isMock,
    stub: false,
    statsVersion: 1,
    ...s,
    hands: s.handsPlayed,
    wtsd: s.showdownPct,
    wsd: s.wonAtShowdownPct,
    aggressionFactor: null,
    aggressionFrequency: null,
    cbet: null,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Stats for `targetUserId` in `clubId`, as seen by `actor`.
 *
 * `findSeatedMock` resolves a God Mode bot (`mock-*`, no DB row) to its
 * nickname if it is seated at one of this club's live tables, else null —
 * injected by the route so this service stays free of the socket layer.
 *
 * @throws {ForbiddenError}           caller is not a club member / ADMIN (403).
 * @throws {EntitlementRequiredError} caller lacks PLAYER_STATS (402).
 * @throws {NotFoundError}            target is not a member / seated bot here.
 */
export async function getPlayerStats(
  actor: ClubActor,
  clubId: string,
  targetUserId: string,
  findSeatedMock: (clubId: string, userId: string) => string | null,
): Promise<PlayerStatsDto> {
  if (typeof targetUserId !== 'string' || targetUserId.trim() === '') {
    throw new ValidationError('userId is required');
  }
  await assertClubExists(clubId);
  const callerRole = await getClubRole(actor.userId, clubId);
  if (callerRole == null && actor.globalRole !== UserRole.ADMIN) {
    throw new ForbiddenError('only members of this club may view player stats');
  }
  await assertEntitlement(actor.userId, EntitlementFeature.PLAYER_STATS);

  const mockNickname = findSeatedMock(clubId, targetUserId);
  if (mockNickname !== null) {
    return buildStats(clubId, targetUserId, mockNickname, true);
  }

  const member = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId: targetUserId } },
    select: { user: { select: { nickname: true } } },
  });
  if (!member) throw new NotFoundError('club member', targetUserId);
  return buildStats(clubId, targetUserId, member.user.nickname, false);
}
