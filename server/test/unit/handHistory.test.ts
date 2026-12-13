/**
 * Hand history capture (Sprint 24): the engine's action log, the record built
 * from it (incl. side pots + rake), and the pure per-hand stat flags.
 */
import { describe, expect, it } from 'vitest';

import {
  buildHandRecord,
  calculateSidePots,
  computeHandStatFlags,
  contributionsFromActions,
  type HandLogAction,
  PlayerActionType as A,
  PokerTable,
  SeatStatus,
} from '../../src/poker';

function table(stacks: number[], rakePercent = 0): PokerTable {
  const t = new PokerTable({
    tableId: 't1',
    smallBlind: 100,
    bigBlind: 200,
    maxSeats: stacks.length,
    rakePercent,
    rakeCap: 0,
  });
  stacks.forEach((s, i) => t.sitDown(`p${i}`, i, s));
  t.startHand();
  return t;
}

const toAct = (t: PokerTable): string => t.seats[t.currentTurn]!.userId!;

const ctx = {
  tableId: 't1',
  clubId: 'c1',
  gameType: 'NLH',
  tableName: 'NLH 1/2',
  nicknameOf: (u: string) => `nick-${u}`,
  isMock: (u: string) => u.startsWith('mock-'),
};

describe('PokerTable hand log', () => {
  it('records start stacks, hole cards, blinds and every action with cents', () => {
    const t = table([10_000, 10_000, 10_000]);
    const log = t.handLog!;
    expect(log.handNumber).toBe(1);
    expect(log.players.map((p) => p.startStackCents)).toEqual([10_000, 10_000, 10_000]);
    expect(log.players.every((p) => p.holeCards.length === 2)).toBe(true);
    // 3-handed: button = seat 0, SB = 1, BB = 2.
    expect(log.actions.map((a) => [a.type, a.seatIndex, a.amountCents, a.potAfterCents])).toEqual([
      ['POST_SB', 1, 100, 100],
      ['POST_BB', 2, 200, 300],
    ]);

    t.playerAction(toAct(t), A.RAISE, 600); // p0 raises to 6
    t.playerAction(toAct(t), A.CALL); // p1 calls 500 more
    t.playerAction(toAct(t), A.FOLD); // p2 folds
    expect(t.phase).toBe('FLOP');
    t.playerAction(toAct(t), A.CHECK); // p1
    t.playerAction(toAct(t), A.RAISE, 1_000); // p0 bets 10 (no bet yet ⇒ BET)
    t.playerAction(toAct(t), A.FOLD); // p1

    const acts = log.actions.slice(2).map((a) => ({
      street: a.street, user: a.userId, type: a.type, amt: a.amountCents, tot: a.totalBetCents, pot: a.potAfterCents,
    }));
    expect(acts).toEqual([
      { street: 'PREFLOP', user: 'p0', type: 'RAISE', amt: 600, tot: 600, pot: 900 },
      { street: 'PREFLOP', user: 'p1', type: 'CALL', amt: 500, tot: 600, pot: 1_400 },
      { street: 'PREFLOP', user: 'p2', type: 'FOLD', amt: 0, tot: 200, pot: 1_400 },
      { street: 'FLOP', user: 'p1', type: 'CHECK', amt: 0, tot: 0, pot: 1_400 },
      { street: 'FLOP', user: 'p0', type: 'BET', amt: 1_000, tot: 1_000, pot: 2_400 },
      { street: 'FLOP', user: 'p1', type: 'FOLD', amt: 0, tot: 0, pot: 2_400 },
    ]);
    expect(log.actions.map((a) => a.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

    const rec = buildHandRecord(log, t, ctx);
    expect(rec.board).toHaveLength(3);
    expect(rec.pots).toHaveLength(1);
    expect(rec.pots[0]!.winners).toEqual([{ userId: 'p0', amountCents: 1_400 }]); // uncalled 1000 returned
    expect(rec.potCents).toBe(1_400);
    const net = Object.fromEntries(rec.players.map((p) => [p.userId, p.netCents]));
    expect(net).toEqual({ p0: 800, p1: -600, p2: -200 });
    expect(rec.players.every((p) => !p.showedDown)).toBe(true);
    expect(rec.players.find((p) => p.userId === 'p0')!.nickname).toBe('nick-p0');
  });

  it('marks an all-in as ALL_IN, and a short call as CHECK only when nothing was added', () => {
    const t = table([10_000, 300, 10_000]);
    t.playerAction(toAct(t), A.CALL); // p0 calls 200
    t.playerAction(toAct(t), A.RAISE, 5_000); // p1 has 300 total → all-in to 300
    const last = t.handLog!.actions.at(-1)!;
    expect(last).toMatchObject({ userId: 'p1', type: 'ALL_IN', amountCents: 200, totalBetCents: 300 });
  });

  it('logs a mid-hand stand-up as a fold and keeps the stack they left with', () => {
    const t = table([10_000, 10_000, 10_000]);
    t.standUp('p2'); // BB walks away
    const fold = t.handLog!.actions.at(-1)!;
    expect(fold).toMatchObject({ userId: 'p2', type: 'FOLD', seatIndex: 2 });
    t.playerAction(toAct(t), A.FOLD); // p0 folds → p1 wins uncontested
    expect(t.handInProgress).toBe(false);
    const rec = buildHandRecord(t.handLog!, t, ctx);
    const p2 = rec.players.find((p) => p.userId === 'p2')!;
    expect(p2.endStackCents).toBe(9_800);
    expect(p2.netCents).toBe(-200);
  });
});

describe('pot reconstruction (side pots + rake)', () => {
  it('rebuilds main + side pot, eligible players, winners and rake; chips are conserved', () => {
    for (let run = 0; run < 50; run++) {
      const t = table([5_000, 10_000, 20_000], 5);
      // Everyone shoves.
      while (t.handInProgress && t.currentTurn >= 0) t.playerAction(toAct(t), A.RAISE, 1_000_000);
      expect(t.handInProgress).toBe(false);
      const log = t.handLog!;
      const rec = buildHandRecord(log, t, ctx);

      // Action log alone reproduces each player's contribution.
      const contrib = contributionsFromActions(log.actions);
      expect(Object.fromEntries(contrib)).toEqual({ p0: 5_000, p1: 10_000, p2: 20_000 });
      // …and therefore the pots (the 10k over-shove is returned uncalled).
      const pots = calculateSidePots([
        { seatIndex: 0, contributed: 5_000, eligible: true },
        { seatIndex: 1, contributed: 10_000, eligible: true },
        { seatIndex: 2, contributed: 10_000, eligible: true },
      ]);
      expect(rec.pots.map((p) => p.amountCents)).toEqual(pots.map((p) => p.amount));
      expect(rec.pots.map((p) => p.amountCents)).toEqual([15_000, 10_000]);
      expect(rec.pots[0]!.eligibleUserIds.sort()).toEqual(['p0', 'p1', 'p2']);
      expect(rec.pots[1]!.eligibleUserIds.sort()).toEqual(['p1', 'p2']);
      expect(rec.potCents).toBe(25_000);
      expect(rec.rakeCents).toBe(1_250);
      expect(rec.pots.reduce((s, p) => s + p.rakeCents, 0)).toBe(1_250);
      for (const pot of rec.pots) {
        expect(pot.winners.reduce((s, w) => s + w.amountCents, 0)).toBe(pot.amountCents);
      }
      // Σ net = −rake (to the cent).
      expect(rec.players.reduce((s, p) => s + p.netCents, 0)).toBe(-1_250);
      expect(rec.board).toHaveLength(5);
      expect(rec.players.every((p) => p.showedDown && p.flags.sawFlop)).toBe(true);
      const winners = new Set(rec.pots.flatMap((p) => p.winners.map((w) => w.userId)));
      for (const p of rec.players) {
        expect(p.wonAtShowdown).toBe(winners.has(p.userId));
        expect(p.wonCents > 0).toBe(winners.has(p.userId));
      }
      expect(rec.actions.filter((a) => a.type === 'ALL_IN')).toHaveLength(3);
    }
  });

  it('records God Mode bots like anyone else', () => {
    const t = new PokerTable({ tableId: 't1', smallBlind: 100, bigBlind: 200, maxSeats: 2, rakePercent: 0, rakeCap: 0 });
    t.sitDown('mock-bot', 0, 10_000);
    t.sitDown('p1', 1, 10_000);
    t.startHand();
    t.playerAction(toAct(t), A.FOLD);
    const rec = buildHandRecord(t.handLog!, t, ctx);
    expect(rec.players.find((p) => p.userId === 'mock-bot')!.isMock).toBe(true);
    expect(rec.players.find((p) => p.userId === 'p1')!.isMock).toBe(false);
    expect(t.seats.every((s) => s.status !== SeatStatus.EMPTY)).toBe(true);
  });
});

describe('computeHandStatFlags', () => {
  let seq = 0;
  const act = (street: HandLogAction['street'], userId: string, type: HandLogAction['type'], amountCents: number, totalBetCents: number): HandLogAction =>
    ({ seq: seq++, street, userId, seatIndex: 0, type, amountCents, totalBetCents, potAfterCents: 0 });
  const blinds = () => [act('PREFLOP', 'sb', 'POST_SB', 100, 100), act('PREFLOP', 'bb', 'POST_BB', 200, 200)];

  it('open, 3-bet, cold call, fold', () => {
    const actions = [
      ...blinds(),
      act('PREFLOP', 'utg', 'RAISE', 600, 600), // open
      act('PREFLOP', 'co', 'CALL', 600, 600), // cold call (faces 1 raise → 3bet opp, no 3bet)
      act('PREFLOP', 'sb', 'RAISE', 1_700, 1_800), // 3-bet
      act('PREFLOP', 'bb', 'FOLD', 0, 200),
      act('PREFLOP', 'utg', 'CALL', 1_200, 1_800),
      act('PREFLOP', 'co', 'FOLD', 0, 600),
      act('FLOP', 'sb', 'BET', 2_000, 2_000),
    ];
    const f = (u: string) => computeHandStatFlags(actions, u, 3);
    expect(f('utg')).toEqual({ vpip: true, pfr: true, threeBet: false, threeBetOpp: false, sawFlop: true });
    expect(f('co')).toEqual({ vpip: true, pfr: false, threeBet: false, threeBetOpp: true, sawFlop: false });
    expect(f('sb')).toEqual({ vpip: true, pfr: true, threeBet: true, threeBetOpp: true, sawFlop: true });
    // BB only acted facing the 3-bet (two raises) — not a 3-bet opportunity.
    expect(f('bb')).toEqual({ vpip: false, pfr: false, threeBet: false, threeBetOpp: false, sawFlop: false });
  });

  it('blinds alone are not VPIP; a BB check sees the flop; an over-the-bet ALL_IN is a raise', () => {
    const limped = [...blinds(), act('PREFLOP', 'sb', 'CALL', 100, 200), act('PREFLOP', 'bb', 'CHECK', 0, 200)];
    expect(computeHandStatFlags(limped, 'bb', 3)).toMatchObject({ vpip: false, pfr: false, sawFlop: true });
    expect(computeHandStatFlags(limped, 'sb', 3)).toMatchObject({ vpip: true, pfr: false });
    expect(computeHandStatFlags(limped, 'bb', 0).sawFlop).toBe(false); // hand ended preflop

    const shove = [...blinds(), act('PREFLOP', 'utg', 'ALL_IN', 5_000, 5_000), act('PREFLOP', 'bb', 'ALL_IN', 150, 350)];
    expect(computeHandStatFlags(shove, 'utg', 5)).toMatchObject({ vpip: true, pfr: true });
    // BB's short all-in is below the bet — a call, not a 3-bet.
    expect(computeHandStatFlags(shove, 'bb', 5)).toMatchObject({ vpip: true, pfr: false, threeBet: false, threeBetOpp: true });
  });
});
