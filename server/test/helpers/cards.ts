import type { AwardableTable, Card } from '../../src/poker';
import { SeatStatus } from '../../src/poker';

/** `"As"` → `{ rank: 'A', suit: 's' }`. */
export const c = (s: string): Card => ({ rank: s[0] as Card['rank'], suit: s[1] as Card['suit'] });
/** `"As Kd 2c"` → cards; `""` → `[]`. */
export const cards = (s: string): Card[] => (s.trim() ? s.trim().split(/\s+/).map(c) : []);

export interface SeatSpec {
  stack: number;
  committed: number;
  hole: string;
  folded?: boolean;
  allIn?: boolean;
}

/** A hand-built `AwardableTable` for settlement tests (pot = Σ committed). */
export function awardable(
  seats: SeatSpec[],
  board: string,
  opts: { rakePercent: number; rakeCap?: number; button?: number; holeCards?: number; bigBlind?: number },
): AwardableTable {
  return {
    seats: seats.map((s, index) => ({
      index,
      status: s.folded ? SeatStatus.FOLDED : s.allIn ? SeatStatus.ALL_IN : SeatStatus.ACTIVE,
      stack: s.stack,
      holeCards: cards(s.hole),
      committedThisHand: s.committed,
    })),
    communityCards: cards(board),
    pot: seats.reduce((sum, s) => sum + s.committed, 0),
    bigBlind: opts.bigBlind ?? 100,
    dealerButtonPosition: opts.button ?? 0,
    lastHandResult: null,
    rakePercent: opts.rakePercent,
    rakeCap: opts.rakeCap ?? 0,
    holeCardsPerPlayer: opts.holeCards ?? 2,
  };
}

/** Deterministic LCG in [0, 1) — reproducible fuzz. */
export function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return state / 2 ** 31;
  };
}
