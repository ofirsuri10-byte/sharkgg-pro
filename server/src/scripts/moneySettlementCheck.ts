/**
 * Money settlement check — proves the engine's rake / payout maths is exact to
 * the cent, and (Sprint 22) that money moves between the club wallet and a
 * seat exactly, to the cent, through the real buy-in / cash-out paths. Run:
 * `npm run check:money` (exits non-zero on the first failed assertion). The
 * wallet section uses the local dev DB (`DATABASE_URL`, every migration
 * applied); it creates tagged throwaway fixtures and removes them at the end.
 *
 * Covers:
 *   • tiny pot rake exact to the cent (12.50 at 5% ⇒ 0.62, sub-cent rounded down)
 *   • no flop, no drop (a preflop fold win is never raked)
 *   • the ClubGG reference hand (1,844.54 pot, 6.5% ⇒ 119.89, stack 4,998.53)
 *   • pot = rake + Σ payouts on every case, incl. side pots + caps
 *   • odd-cent split goes to the first winner left of the button
 *   • used-card split (Omaha 2+3, hold'em "board plays")
 *   • a randomized fuzz of full hands through `PokerTable` (chip conservation),
 *     half of them in paced showdown/runout mode
 *   • money helpers: chip strings/numbers ⇄ cents with no float rounding
 *   • wallet (DB): a 714.11 buy-in debits exactly 71411 cents; cash-out (kick
 *     / stand-up path) credits exactly 71411 back — no dropped cents
 *   • every buy-in refusal returns its code and moves nothing (no debit, no
 *     ledger row, no ghost seat): SEAT_TAKEN, ALREADY_SEATED, TABLE_NOT_FOUND,
 *     NOT_CLUB_MEMBER, INVALID_SEAT, BELOW_MIN_BUYIN, ABOVE_MAX_BUYIN,
 *     INSUFFICIENT_BALANCE
 *   • races: two players → one seat (one wins, loser untouched); one player →
 *     two seats at once (one claim, one debit)
 */
import assert from 'node:assert/strict';

import { ClubRole } from '@prisma/client';
import { Server } from 'socket.io';

import {
  type AwardableTable,
  type Card,
  awardPots,
  awardUncontested,
  centsToChipAmount,
  computeRake,
  evaluateHand,
  evaluateOmahaHand,
  formatCents,
  PlayerActionType,
  parseChipAmountToCents,
  percentOfCents,
  PokerTable,
  SeatStatus,
  splitUsedCards,
} from '../poker';
import {
  _resetLiveTables,
  kickFromLiveTable,
  setIo,
  sitDownViaRest,
} from '../controllers/TableController';
import { prisma } from '../lib/prisma';
import { creditCashOut } from '../services/BankrollService';
import { generateClubDisplayId } from '../services/ClubService';
import { TableActionError } from '../services/errors';
import { tableMoneyFromWholeChips } from '../services/TableService';

const c = (s: string): Card => ({ rank: s[0] as Card['rank'], suit: s[1] as Card['suit'] });
const cards = (s: string): Card[] => s.split(' ').map(c);

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

interface SeatSpec {
  stack: number;
  committed: number;
  hole: string;
  folded?: boolean;
}

function table(
  seats: SeatSpec[],
  board: string,
  opts: { rakePercent: number; rakeCap?: number; button?: number; holeCards?: number },
): AwardableTable {
  return {
    seats: seats.map((s, index) => ({
      index,
      status: s.folded ? SeatStatus.FOLDED : SeatStatus.ACTIVE,
      stack: s.stack,
      holeCards: s.hole ? cards(s.hole) : [],
      committedThisHand: s.committed,
    })),
    communityCards: board ? cards(board) : [],
    pot: seats.reduce((sum, s) => sum + s.committed, 0),
    bigBlind: 100,
    dealerButtonPosition: opts.button ?? 0,
    lastHandResult: null,
    rakePercent: opts.rakePercent,
    rakeCap: opts.rakeCap ?? 0,
    holeCardsPerPlayer: opts.holeCards ?? 2,
  };
}

/** Independent re-check of the invariant the engine also asserts internally. */
function assertBalances(t: AwardableTable, committedBefore: number, r: ReturnType<typeof awardPots>): void {
  const net = r.payouts.reduce((s, p) => s + p.net, 0);
  const gross = r.payouts.reduce((s, p) => s + p.gross, 0);
  const returned = r.uncalledReturned?.amount ?? 0;
  assert.equal(r.potTotal, r.rake + net, 'pot = rake + Σ net payouts');
  assert.equal(gross, r.potTotal, 'Σ gross = pot');
  assert.equal(committedBefore, r.potTotal + returned, 'committed = pot + returned');
  for (const p of r.payouts) {
    assert.equal(p.gross, p.rake + p.net);
    assert.ok(p.rake >= 0 && p.net >= 0);
    assert.equal(p.finalStack, t.seats[p.seatIndex]!.stack);
  }
  for (const v of [r.potTotal, r.rake, net, ...r.payouts.flatMap((p) => [p.gross, p.net, p.rake])]) {
    assert.ok(Number.isSafeInteger(v), `integer cents: ${v}`);
  }
}

console.log('rake');

check('12.50 pot at 5% ⇒ rake 0.62 (0.625 rounded down)', () => {
  assert.equal(computeRake(1250, 5, 100, 5, 0), 62);
});

check('1.00 pot at 5% ⇒ 0.05; 0.19 pot at 5% ⇒ 0.00 (0.0095)', () => {
  assert.equal(computeRake(100, 3, 100, 5, 0), 5);
  assert.equal(computeRake(19, 3, 100, 5, 0), 0);
  assert.equal(computeRake(20, 3, 100, 5, 0), 1);
});

check('no flop, no drop: a pot that ends before the flop is never raked', () => {
  assert.equal(computeRake(10_000, 0, 100, 5, 0), 0);
  assert.equal(computeRake(10_000, 3, 100, 5, 0), 500);
});

check('uncapped table (feeCap 0) never caps; cap in cents applies', () => {
  assert.equal(computeRake(10_000_000, 5, 100, 5, 0), 500_000);
  assert.equal(computeRake(10_000_000, 5, 100, 5, 300), 300);
});

check('ClubGG reference: 1,844.54 at 6.5% ⇒ 119.89, stack 3,273.88 ⇒ 4,998.53', () => {
  // Heads-up: villain called 922.27 on every street and lost at showdown.
  const t = table(
    [
      { stack: 327_388, committed: 92_227, hole: 'As Ah' },
      { stack: 0, committed: 92_227, hole: '7c 2d' },
    ],
    'Ad Kc 9h 5s 3d',
    { rakePercent: 6.5, button: 1 },
  );
  const r = awardPots(t);
  assertBalances(t, 184_454, r);
  assert.equal(r.rake, 11_989);
  assert.equal(formatCents(r.rake), '119.89');
  assert.equal(r.payouts[0]!.gross, 184_454);
  assert.equal(r.payouts[0]!.finalStack, 499_853);
  assert.equal(formatCents(r.payouts[0]!.finalStack), '4998.53');
});

console.log('payouts');

check('tiny uncontested pot 12.50 at 5% (fold on the flop): winner nets 11.88', () => {
  const t = table(
    [
      { stack: 1000, committed: 625, hole: '' },
      { stack: 1000, committed: 625, hole: '', folded: true },
    ],
    'Ad Kc 9h',
    { rakePercent: 5 },
  );
  const r = awardUncontested(t);
  assertBalances(t, 1250, r);
  assert.equal(r.rake, 62);
  assert.equal(r.payouts[0]!.net, 1188);
  assert.equal(t.seats[0]!.stack, 2188);
});

check('uncalled bet is returned before rake (not raked)', () => {
  const t = table(
    [
      { stack: 0, committed: 1000, hole: '' }, // raised to 10.00
      { stack: 0, committed: 200, hole: '', folded: true }, // folded to a flop bet
    ],
    'Ad Kc 9h',
    { rakePercent: 5 },
  );
  const r = awardUncontested(t);
  assertBalances(t, 1200, r);
  assert.deepEqual(r.uncalledReturned, { seatIndex: 0, amount: 800 });
  assert.equal(r.potTotal, 400);
  assert.equal(r.rake, 20);
  assert.equal(t.seats[0]!.stack, 800 + 380);
});

check('split pot 10.01 at 0%: odd cent to first winner left of button', () => {
  // Board plays a broadway straight — seats 0 and 2 chop; button on seat 0,
  // so seat 2 is first clockwise from the button and gets the odd cent.
  const t = table(
    [
      { stack: 0, committed: 334, hole: '2c 3d' },
      { stack: 0, committed: 333, hole: '4c 5d', folded: true },
      { stack: 0, committed: 334, hole: '2h 3s' },
    ],
    'Ts Jh Qd Kc Ah',
    { rakePercent: 0, button: 0 },
  );
  const r = awardPots(t);
  assertBalances(t, 1001, r);
  assert.deepEqual(r.awards[0]!.winnerSeatIndexes, [2, 0]);
  assert.deepEqual(r.awards[0]!.perWinner.map((w) => [w.seatIndex, w.gross]), [[2, 501], [0, 500]]);
});

check('same split, button on seat 1 ⇒ seat 2 still first; button on seat 2 ⇒ seat 0 first', () => {
  for (const [button, first] of [[1, 2], [2, 0]] as const) {
    const t = table(
      [
        { stack: 0, committed: 334, hole: '2c 3d' },
        { stack: 0, committed: 333, hole: '4c 5d', folded: true },
        { stack: 0, committed: 334, hole: '2h 3s' },
      ],
      'Ts Jh Qd Kc Ah',
      { rakePercent: 0, button },
    );
    const r = awardPots(t);
    assert.equal(r.awards[0]!.perWinner[0]!.seatIndex, first);
    assert.equal(r.awards[0]!.perWinner[0]!.gross, 501);
  }
});

check('split pot 10.01 at 5%: rake 0.50, gross 5.01/5.00, net 4.76/4.75', () => {
  const t = table(
    [
      { stack: 0, committed: 334, hole: '2c 3d' },
      { stack: 0, committed: 333, hole: '4c 5d', folded: true },
      { stack: 0, committed: 334, hole: '2h 3s' },
    ],
    'Ts Jh Qd Kc Ah',
    { rakePercent: 5, button: 0 },
  );
  const r = awardPots(t);
  assertBalances(t, 1001, r);
  assert.equal(r.rake, 50);
  assert.deepEqual(
    r.awards[0]!.perWinner.map((w) => [w.seatIndex, w.gross, w.rake, w.net]),
    [[2, 501, 25, 476], [0, 500, 25, 475]],
  );
});

check('side pots + 3-way all-in + cap: rake spread by pot size, all balances', () => {
  const t = table(
    [
      { stack: 0, committed: 1_033, hole: 'As Ad' }, // short all-in, best hand
      { stack: 0, committed: 5_017, hole: 'Ks Kd' }, // second best
      { stack: 2_000, committed: 5_017, hole: 'Qs Qd' },
      { stack: 0, committed: 777, hole: 'Js Jd', folded: true },
    ],
    '2c 7h 9d Tc 3s',
    { rakePercent: 5, rakeCap: 400, button: 3 },
  );
  const r = awardPots(t);
  assertBalances(t, 1_033 + 5_017 + 5_017 + 777, r);
  assert.equal(r.rake, 400); // 5% of 118.44 = 5.92 > cap 4.00
  assert.equal(r.awards.reduce((s, a) => s + a.rake, 0), 400);
  assert.deepEqual(r.awards.map((a) => a.winnerSeatIndexes), [[0], [1]]);
});

console.log('used cards');

check("hold'em: pocket aces use both hole cards", () => {
  const hole = cards('As Ah');
  const e = evaluateHand(hole, cards('Ad Kc 9h 5s 3d'));
  const u = splitUsedCards(e, hole);
  assert.equal(u.holeCards.length, 2);
  assert.equal(u.boardCards.length, 3);
});

check("hold'em: board plays ⇒ zero hole cards used", () => {
  const hole = cards('2c 3d');
  const u = splitUsedCards(evaluateHand(hole, cards('Ts Jh Qd Kc Ah')), hole);
  assert.equal(u.holeCards.length, 0);
  assert.equal(u.boardCards.length, 5);
});

check('Omaha: always exactly 2 hole + 3 board', () => {
  const hole = cards('As Ks Qs Js');
  const board = cards('Ts 9s 2d 3c 4h');
  const u = splitUsedCards(evaluateOmahaHand(hole, board), hole);
  assert.equal(u.holeCards.length, 2);
  assert.equal(u.boardCards.length, 3);
});

console.log('fuzz');

let fuzzHands = 0;
let fuzzSidePots = 0;
let fuzzChops = 0;
let fuzzWalkouts = 0;
let fuzzPauses = 0;
check('randomized full hands: chips conserved to the cent (stacks + rake)', () => {
  let seed = 42;
  const rand = (): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  for (let game = 0; game < 400; game++) {
    const rakePercent = [0, 2.5, 5, 6.5, 10][game % 5]!;
    const t = new PokerTable({
      smallBlind: 5 + (game % 3),
      bigBlind: 10 + (game % 7),
      maxSeats: 6,
      rakePercent,
      rakeCap: game % 2 === 0 ? 0 : 250,
      holeCardsPerPlayer: game % 4 === 0 ? 4 : 2,
      // Half the games run the server's paced showdown/runout mode.
      pacedRunout: game % 2 === 1,
    });
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].slice(0, 2 + (game % 5));
    ids.forEach((id, i) => t.sitDown(id, i, 1_000 + Math.floor(rand() * 5_000)));
    let bank = t.seats.reduce((s, x) => s + x.stack, 0);

    for (let hand = 0; hand < 50; hand++) {
      if (t.seats.filter((s) => s.userId && s.stack > 0).length < 2) break;
      const before = t.seats.reduce((s, x) => s + x.stack, 0) + t.pot;
      t.startHand();
      let left = 0;
      let guard = 0;
      while (t.handInProgress && guard++ < 500) {
        if (t.awaitingAdvance) {
          assert.equal(t.currentTurn, -1, 'nobody acts while parked');
          fuzzPauses += 1;
          // Sometimes a player walks away while the hand is parked.
          const walker = t.seats.find((x) => x.userId && x.status !== SeatStatus.FOLDED);
          if (walker && rand() < 0.1) {
            left += walker.stack;
            t.standUp(walker.userId!);
          }
          t.continueRunout();
          continue;
        }
        const seat = t.seats[t.currentTurn]!;
        const toCall = t.amountToCall(seat.userId!);
        const roll = rand();
        // Occasionally someone walks away mid-hand (dead money).
        if (roll < 0.02 && !t.lastHandResult) {
          left += seat.stack;
          t.standUp(seat.userId!);
          continue;
        }
        try {
          if (roll < 0.15) t.playerAction(seat.userId!, PlayerActionType.FOLD);
          else if (roll < 0.35) {
            const to = t.minRaiseTo() + Math.floor(rand() * rand() * seat.stack);
            t.playerAction(seat.userId!, PlayerActionType.RAISE, to);
          } else if (toCall === 0) t.playerAction(seat.userId!, PlayerActionType.CHECK);
          else t.playerAction(seat.userId!, PlayerActionType.CALL);
        } catch {
          t.playerAction(seat.userId!, toCall === 0 ? PlayerActionType.CHECK : PlayerActionType.FOLD);
        }
      }
      assert.equal(t.handInProgress, false, 'hand finished');
      fuzzHands += 1;
      if (left > 0) fuzzWalkouts += 1;
      if (t.lastShowdown && t.lastShowdown.awards.length > 1) fuzzSidePots += 1;
      if (t.lastShowdown?.awards.some((a) => a.winnerSeatIndexes.length > 1)) fuzzChops += 1;
      const after = t.seats.reduce((s, x) => s + x.stack, 0) + left;
      assert.equal(t.pot, 0);
      assert.equal(before, after + t.lastRake, `hand conserves chips (game ${game} hand ${hand})`);
      const s = t.lastSettlement;
      if (s) {
        assert.equal(s.potTotal, s.rake + s.payouts.reduce((a, p) => a + p.net, 0));
      }
      bank -= t.lastRake + left;
      // Re-seat walkers so the game keeps going.
      for (const id of ids) {
        if (!t.getSeatOf(id)) {
          const free = t.seats.findIndex((x) => x.status === SeatStatus.EMPTY);
          if (free >= 0) {
            t.sitDown(id, free, 2_000);
            bank += 2_000;
          }
        }
      }
      assert.equal(t.seats.reduce((a, x) => a + x.stack, 0), bank);
    }
  }
});

console.log(
  `      (${fuzzHands} hands: ${fuzzSidePots} with side pots, ${fuzzChops} chopped, ` +
    `${fuzzWalkouts} with a mid-hand walk-out, ${fuzzPauses} paced pauses)`,
);
assert.ok(
  fuzzHands >= 2_000 && fuzzSidePots > 0 && fuzzChops > 0 && fuzzWalkouts > 0 && fuzzPauses > 0,
);

console.log('money helpers');

check('chip amounts parse to exact cents (string arithmetic, no float rounding)', () => {
  assert.equal(parseChipAmountToCents('714.11'), 71_411);
  assert.equal(parseChipAmountToCents(714.11), 71_411);
  assert.equal(parseChipAmountToCents(0.1), 10);
  assert.equal(parseChipAmountToCents('-12.5'), -1_250);
  assert.equal(parseChipAmountToCents(1_000), 100_000);
  assert.equal(parseChipAmountToCents('1.005'), null, 'sub-cent is rejected, not rounded');
  assert.equal(parseChipAmountToCents(1e21), null);
  assert.equal(parseChipAmountToCents('abc'), null);
  assert.equal(centsToChipAmount(71_411), 714.11);
  assert.equal(JSON.stringify(centsToChipAmount(71_411)), '714.11');
  assert.equal(percentOfCents(71_411, 30), 21_423); // 21423.3 → 21423 (sub-cent stays with the house)
});

/* -------------------------------------------------------------------------- */
/*  Wallet ⇄ seat, against the dev DB                                         */
/* -------------------------------------------------------------------------- */

async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

async function walletChecks(): Promise<void> {
  console.log('wallet ⇄ seat (dev DB)');
  const io = new Server();
  setIo(io);
  const tag = `msc${Date.now().toString(36)}`;
  const mkUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `${tag}-${name}@example.test`,
        phoneNumber: `${tag}-${name}`,
        nickname: `${tag}-${name}`,
        passwordHash: 'x',
      },
    });
  const [owner, a, b, d, poor, outsider] = await Promise.all(
    ['owner', 'a', 'b', 'd', 'poor', 'outsider'].map(mkUser),
  );
  const club = await prisma.club.create({
    data: {
      displayId: await generateClubDisplayId(),
      name: `${tag} club`,
      ownerId: owner!.id,
      members: {
        create: [
          { userId: owner!.id, role: ClubRole.OWNER },
          { userId: a!.id, chipsCents: 100_000 },
          { userId: b!.id, chipsCents: 10_000 },
          { userId: d!.id, chipsCents: 10_000 },
          { userId: poor!.id, chipsCents: 1_000 },
        ],
      },
    },
  });
  const table = await prisma.table.create({
    data: {
      clubId: club.id,
      gameType: 'NLH',
      ...tableMoneyFromWholeChips({ smallBlind: 1, bigBlind: 2, buyInMin: 40, buyInMax: 800, fee: 5, feeCap: 0 }),
      maxPlayers: 6,
      actionTime: 30,
    },
  });

  const balance = async (userId: string): Promise<bigint> =>
    (
      await prisma.clubMember.findUniqueOrThrow({
        where: { clubId_userId: { clubId: club.id, userId } },
        select: { chipsCents: true },
      })
    ).chipsCents;
  const ledger = (userId: string) =>
    prisma.transactionLedger.findMany({
      where: { clubId: club.id, userId },
      orderBy: { createdAt: 'asc' },
      select: { type: true, amountCents: true },
    });
  const sit = (userId: string, seatIndex: number | null, buyInCents: number | null, clubId = club.id, tableId = table.id) =>
    sitDownViaRest(clubId, tableId, userId, 'tester', seatIndex, buyInCents);
  const refusedWith = async (code: string, p: Promise<unknown>): Promise<void> => {
    await assert.rejects(p, (err: unknown) => {
      assert.ok(err instanceof TableActionError, `expected TableActionError, got ${String(err)}`);
      assert.equal(err.code, code);
      return true;
    });
  };

  try {
    await checkAsync('714.11 buy-in debits exactly 71411 cents (BUY_IN row, same tx)', async () => {
      const r = await sit(a!.id, 0, 71_411);
      assert.equal(r.seatIndex, 0);
      assert.equal(r.stackCents, 71_411);
      assert.equal(r.balanceCents, 28_589);
      assert.equal(await balance(a!.id), 28_589n);
      assert.deepEqual(await ledger(a!.id), [{ type: 'BUY_IN', amountCents: -71_411n }]);
    });

    await checkAsync('every refusal has its code and moves nothing (no debit / row / seat)', async () => {
      await refusedWith('ALREADY_SEATED', sit(a!.id, 2, 5_000));
      await refusedWith('SEAT_TAKEN', sit(b!.id, 0, 5_000));
      await refusedWith('INVALID_SEAT', sit(b!.id, 6, 5_000));
      await refusedWith('BELOW_MIN_BUYIN', sit(b!.id, 1, 3_999));
      await refusedWith('ABOVE_MAX_BUYIN', sit(b!.id, 1, 80_001));
      await refusedWith('INVALID_BUY_IN', sit(b!.id, 1, null));
      await refusedWith('INSUFFICIENT_BALANCE', sit(poor!.id, 1, 5_000));
      await refusedWith('NOT_CLUB_MEMBER', sit(outsider!.id, 1, 5_000));
      await refusedWith('TABLE_NOT_FOUND', sit(b!.id, 1, 5_000, club.id, `${tag}-nope`));
      await refusedWith('TABLE_NOT_FOUND', sit(b!.id, 1, 5_000, `${tag}-other-club`));
      assert.equal(await balance(b!.id), 10_000n);
      assert.equal(await balance(poor!.id), 1_000n);
      assert.equal(await balance(a!.id), 28_589n);
      assert.deepEqual(await ledger(b!.id), []);
      assert.deepEqual(await ledger(poor!.id), []);
    });

    await checkAsync('cash-out (kick / stand-up path) credits the exact 714.11 — no dropped cents', async () => {
      const kicked = await kickFromLiveTable(club.id, table.id, a!.id);
      assert.equal(kicked.stack, 71_411);
      assert.equal(await balance(a!.id), 100_000n);
      assert.deepEqual(await ledger(a!.id), [
        { type: 'BUY_IN', amountCents: -71_411n },
        { type: 'CASH_OUT', amountCents: 71_411n },
      ]);
    });

    await checkAsync('race: two players → one seat — one wins, the loser is untouched', async () => {
      const results = await Promise.allSettled([sit(b!.id, 3, 10_000), sit(d!.id, 3, 10_000)]);
      const won = results.filter((r) => r.status === 'fulfilled');
      const lost = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      assert.equal(won.length, 1);
      assert.equal(lost.length, 1);
      assert.ok(lost[0]!.reason instanceof TableActionError);
      assert.equal((lost[0]!.reason as TableActionError).code, 'SEAT_TAKEN');
      const balances = [await balance(b!.id), await balance(d!.id)].sort();
      assert.deepEqual(balances, [0n, 10_000n], 'exactly one debit');
      const winner = results[0]!.status === 'fulfilled' ? b! : d!;
      await kickFromLiveTable(club.id, table.id, winner.id);
      assert.equal(await balance(winner.id), 10_000n);
    });

    await checkAsync('race: one player → two seats at once — one claim, one debit', async () => {
      const results = await Promise.allSettled([sit(b!.id, 1, 10_000), sit(b!.id, 2, 10_000)]);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      assert.equal((lost.reason as TableActionError).code, 'ALREADY_SEATED');
      assert.equal(await balance(b!.id), 0n);
      await kickFromLiveTable(club.id, table.id, b!.id);
      assert.equal(await balance(b!.id), 10_000n);
    });

    await checkAsync('creditCashOut credits fractional cents exactly; no-op without a membership', async () => {
      assert.equal(await creditCashOut(poor!.id, club.id, 1), true);
      assert.equal(await balance(poor!.id), 1_001n);
      assert.equal(await creditCashOut(outsider!.id, club.id, 5), false);
    });
  } finally {
    _resetLiveTables();
    io.disconnectSockets(true); // never attached to an HTTP server — nothing else to close
    // Throwaway test fixtures only — real ledgers are append-only and never deleted.
    await prisma.transactionLedger.deleteMany({ where: { clubId: club.id } });
    await prisma.ledger.deleteMany({ where: { clubId: club.id } });
    await prisma.securityProfile.deleteMany({ where: { clubId: club.id } });
    await prisma.clubMember.deleteMany({ where: { clubId: club.id } });
    await prisma.table.deleteMany({ where: { clubId: club.id } });
    await prisma.club.delete({ where: { id: club.id } });
    await prisma.user.deleteMany({ where: { email: { startsWith: `${tag}-` } } });
    await prisma.$disconnect();
  }
}

walletChecks()
  .then(() => console.log(`\n${passed} checks passed`))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
