/**
 * Street progression check — the betting-round state machine closes every
 * street exactly once and always reaches showdown. No DB, no sockets.
 * Run: `npm run check:streets` (exits non-zero on the first failure).
 *
 * Regression for the Sprint 19 QA "all-check flop loops forever" bug: an
 * 8-handed PLO6 hand ran the deck dry dealing the turn, and the failed deal
 * had already reset every "has acted" flag, so the flop re-opened endlessly.
 */
import assert from 'node:assert/strict';

import {
  HandPhase,
  maxPlayersForDeck,
  PlayerActionType as A,
  PokerTable,
} from '../poker';
import {
  allowedMaxPlayersFor,
  assertValidTableConfig,
  maxSeatsForGameType,
} from '../services/TableService';

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

function newTable(players: number, holeCards: number, paced: boolean): PokerTable {
  const t = new PokerTable({
    smallBlind: 5_000,
    bigBlind: 10_000,
    maxSeats: players,
    holeCardsPerPlayer: holeCards,
    rakePercent: 5,
    rakeCap: 0,
    pacedRunout: paced,
  });
  for (let i = 0; i < players; i++) t.sitDown(`p${i}`, i, 1_000_000);
  t.startHand();
  return t;
}

/** Resume a paced pause if one is pending (what the controller's timer does). */
function resume(t: PokerTable): void {
  if (t.awaitingAdvance) t.continueRunout();
}

/** Everyone limps / the BB checks — ends with the flop dealt. */
function limpToFlop(t: PokerTable): void {
  while (t.phase === HandPhase.PRE_FLOP && t.handInProgress && !t.awaitingAdvance) {
    const userId = t.seats[t.currentTurn]!.userId!;
    t.playerAction(userId, t.amountToCall(userId) > 0 ? A.CALL : A.CHECK);
  }
  assert.equal(t.phase, HandPhase.FLOP);
}

/**
 * Every live player checks the current street once. Asserts no one is asked
 * twice and the street advances on exactly the last check.
 */
function checkAround(t: PokerTable, players: number): void {
  const street = t.phase;
  const board = t.communityCards.length;
  const acted = new Set<number>();
  for (let i = 0; i < players; i++) {
    assert.equal(t.phase, street, `still ${street} before check ${i + 1}/${players}`);
    const seat = t.currentTurn;
    assert.ok(!acted.has(seat), `seat ${seat} asked twice on ${street}`);
    acted.add(seat);
    t.playerAction(t.seats[seat]!.userId!, A.CHECK);
  }
  if (street === HandPhase.RIVER) {
    // Paced: parked on the final board; instant: already at showdown.
    assert.ok(t.awaitingAdvance || !t.handInProgress, 'river closes');
    assert.equal(t.communityCards.length, 5);
  } else {
    assert.notEqual(t.phase, street, `${street} advanced after ${players} checks`);
    assert.equal(t.communityCards.length, board + 1 + (street === HandPhase.PRE_FLOP ? 2 : 0));
    assert.equal(t.communityCards.length, street === HandPhase.FLOP ? 4 : 5);
  }
}

for (const players of [2, 8]) {
  for (const holeCards of [2, 4]) {
    for (const paced of [false, true]) {
      const label = `${players}-handed ${holeCards === 2 ? 'NLH' : 'PLO4'}${paced ? ' paced' : ''}`;

      check(`${label}: all-check flop, turn and river ⇒ one street each, showdown`, () => {
        const t = newTable(players, holeCards, paced);
        limpToFlop(t);
        const pot = t.pot;
        checkAround(t, players); // flop → turn
        checkAround(t, players); // turn → river
        checkAround(t, players); // river → showdown
        resume(t);
        assert.equal(t.handInProgress, false);
        assert.equal(t.phase, HandPhase.SHOWDOWN);
        assert.equal(t.lastSettlement!.potTotal, pot, 'pot unchanged by checks');
      });

      check(`${label}: check, check, bet, all call ⇒ street advances once`, () => {
        const t = newTable(players, holeCards, paced);
        limpToFlop(t);
        const actors: number[] = [];
        const act = (action: A, amount = 0): void => {
          actors.push(t.currentTurn);
          t.playerAction(t.seats[t.currentTurn]!.userId!, action, amount);
        };
        const checks = Math.min(2, players - 1);
        for (let i = 0; i < checks; i++) act(A.CHECK);
        act(A.RAISE, 20_000); // bet 200.00
        // Everyone else, then the earlier checkers, must call.
        for (let i = 0; i < players - 1; i++) {
          assert.equal(t.phase, HandPhase.FLOP, `flop still open at call ${i + 1}`);
          act(A.CALL);
        }
        assert.equal(t.phase, HandPhase.TURN, 'turn dealt after the last call');
        assert.equal(t.communityCards.length, 4);
        assert.equal(actors.length, checks + 1 + (players - 1));
        // Next street opens fresh: everyone checks it down once.
        checkAround(t, players);
        checkAround(t, players);
        resume(t);
        assert.equal(t.handInProgress, false);
      });
    }
  }
}

check('heads-up: BB closes preflop and opens the flop as a new turn (turnSeq)', () => {
  // The action clock keys on turnSeq; before it existed the BB got no
  // actionPrompt on the flop and sat until the old 30s clock auto-checked.
  const t = newTable(2, 2, true);
  const u = (seat: number): string => t.seats[seat]!.userId!;
  t.playerAction(u(t.currentTurn), A.CALL); // button/SB completes
  const bb = t.currentTurn;
  const beforeCheck = t.turnSeq;
  t.playerAction(u(bb), A.CHECK); // BB checks its option → flop
  assert.equal(t.phase, HandPhase.FLOP);
  assert.equal(t.currentTurn, bb, 'BB is first to act on the flop');
  assert.equal(t.turnSeq, beforeCheck + 1, 'same seat, but a new turn');
});

check('deck capacity: NLH 22, PLO4 11, PLO5 8, PLO6 7', () => {
  assert.deepEqual([2, 4, 5, 6].map(maxPlayersForDeck), [22, 11, 8, 7]);
});

check('engine refuses an undealable table (8-seat PLO6, 9-seat PLO5)', () => {
  assert.throws(() => new PokerTable({ smallBlind: 1, bigBlind: 2, maxSeats: 8, holeCardsPerPlayer: 6 }));
  assert.throws(() => new PokerTable({ smallBlind: 1, bigBlind: 2, maxSeats: 9, holeCardsPerPlayer: 5 }));
});

check('7-handed PLO6 (max for one deck): all-check reaches showdown', () => {
  for (const paced of [false, true]) {
    const t = newTable(7, 6, paced);
    limpToFlop(t);
    checkAround(t, 7);
    checkAround(t, 7);
    checkAround(t, 7);
    resume(t);
    assert.equal(t.handInProgress, false);
  }
});

check('a failed deal leaves the street intact (never re-opens the round)', () => {
  const t = newTable(8, 2, true);
  limpToFlop(t);
  (t as unknown as { deck: unknown[] }).deck = []; // simulate an exhausted deck
  for (let i = 0; i < 7; i++) t.playerAction(t.seats[t.currentTurn]!.userId!, A.CHECK);
  const last = t.currentTurn;
  assert.throws(() => t.playerAction(t.seats[last]!.userId!, A.CHECK), /deck exhausted/);
  // Pre-fix, every seat's hasActedThisStreet was already wiped here and the
  // action wrapped round to the first player on the same flop, forever.
  assert.equal(t.phase, HandPhase.FLOP);
  assert.equal(t.communityCards.length, 3);
  assert.equal(t.seats.filter((s) => s.hasActedThisStreet).length, 8);
});

check('table creation: no heads-up, PLO6 is strictly 5-max, PLO5 capped by the deck, PLO4 9-max ok', () => {
  const base = {
    smallBlind: 50,
    bigBlind: 100,
    buyInMin: 1_000,
    buyInMax: 10_000,
    actionTime: 20,
  };
  for (const seats of [6, 9]) {
    assert.throws(() => assertValidTableConfig({ ...base, gameType: 'PLO6', maxPlayers: seats } as never), /at most 5/);
  }
  assert.throws(() => assertValidTableConfig({ ...base, gameType: 'PLO6', maxPlayers: 4 } as never), /one of 5/);
  assert.throws(() => assertValidTableConfig({ ...base, gameType: 'PLO5', maxPlayers: 9 } as never), /at most 8/);
  assert.throws(() => assertValidTableConfig({ ...base, gameType: 'NLH', maxPlayers: 5 } as never), /one of 6, 9/);
  assertValidTableConfig({ ...base, gameType: 'PLO6', maxPlayers: 5 } as never);
  for (const gameType of ['NLH', 'PLO4', 'PLO5', 'PLO6']) {
    for (const seats of [1, 2]) {
      assert.throws(() => assertValidTableConfig({ ...base, gameType, maxPlayers: seats } as never), /heads-up/);
    }
  }
  assertValidTableConfig({ ...base, gameType: 'PLO5', maxPlayers: 6 } as never);
  assertValidTableConfig({ ...base, gameType: 'PLO4', maxPlayers: 9 } as never);
});

check('live seat limits: PLO6 5, PLO5 8, PLO4 11, NLH 22', () => {
  assert.deepEqual(
    (['PLO6', 'PLO5', 'PLO4', 'NLH'] as const).map((g) => maxSeatsForGameType(g as never)),
    [5, 8, 11, 22],
  );
  assert.deepEqual(allowedMaxPlayersFor('PLO6' as never), [5]);
});

console.log(`\n${passed} checks passed`);
