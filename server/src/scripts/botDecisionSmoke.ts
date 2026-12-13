/**
 * Local smoke check for the God Mode bot's postflop decisions — no DB, no
 * sockets. Builds a few fixed table spots, asks `decideMockAction` what it
 * would do many times per style, and prints the action mix + the situational
 * read that drove it.
 *
 *   npm --prefix server run smoke:bots
 *
 * Output is stochastic (Monte Carlo equity + style randomness); read it as
 * frequencies, not exact values.
 */
import type { Card, Rank, Suit } from '../poker/cards';
import {
  decideMockAction,
  MockPlayerStyle,
  readPostflopSituation,
} from '../poker/MockPlayerAI';
import { PokerTable } from '../poker/PokerTable';
import { HandPhase, PlayerActionType, SeatStatus } from '../poker/types';

const parse = (s: string): Card[] =>
  s.split(' ').map((c) => ({ rank: c[0] as Rank, suit: c[1] as Suit }));

interface Spot {
  name: string;
  hero: string;
  board: string;
  /** Opponents still in the hand. */
  opponents: number;
  pot: number;
  /** Bet the hero is facing this street (0 ⇒ checked to hero). */
  facing: number;
  stack: number;
}

const SPOTS: Spot[] = [
  {
    name: 'Disguised straight, dry-ish flop, HU, checked to',
    hero: '6h 5h',
    board: '8c 7d 4s', // hard to put hero on it; nothing else draws much
    opponents: 1,
    pot: 60,
    facing: 0,
    stack: 1000,
  },
  {
    name: 'Straight on wet turn (flush draw live), HU, checked to — protect',
    hero: '9c 8c',
    board: 'Jh Td 7h 2s',
    opponents: 1,
    pot: 120,
    facing: 0,
    stack: 1000,
  },
  {
    name: 'Straight on four-flush river, facing pot bet — obvious & dominated',
    hero: 'Kc Qd',
    board: 'Ah Jh Th 4h 2s',
    opponents: 1,
    pot: 200,
    facing: 200,
    stack: 1000,
  },
  {
    name: 'Board-straight river (hero plays the board), 3-way, checked to',
    hero: '3c 3d',
    board: '9s 8h 7d 6c 5s',
    opponents: 2,
    pot: 150,
    facing: 0,
    stack: 1000,
  },
  {
    name: 'Nut-flush draw + overcards on flop, HU, checked to — semi-bluff spot',
    hero: 'Ad Kd',
    board: 'Qd 7d 2c',
    opponents: 1,
    pot: 60,
    facing: 0,
    stack: 1000,
  },
  {
    name: 'Set on flop, low SPR, facing bet — commit',
    hero: '9s 9c',
    board: '9d Kh 4c',
    opponents: 1,
    pot: 300,
    facing: 150,
    stack: 350,
  },
];

const RUNS = 60;

function buildTable(spot: Spot): { table: PokerTable; heroId: string } {
  const table = new PokerTable({ smallBlind: 5, bigBlind: 10, maxSeats: 6 });
  const heroId = 'hero';
  table.sitDown(heroId, 0, spot.stack);
  for (let i = 1; i <= spot.opponents; i++) table.sitDown(`opp${i}`, i, spot.stack);

  table.phase = [HandPhase.FLOP, HandPhase.TURN, HandPhase.RIVER][parse(spot.board).length - 3]!;
  table.communityCards = parse(spot.board);
  table.handInProgress = true;
  table.pot = spot.pot + spot.facing;
  table.currentBet = spot.facing;
  for (const seat of table.seats) {
    if (!seat.userId) continue;
    seat.status = SeatStatus.ACTIVE;
    seat.holeCards = seat.userId === heroId ? parse(spot.hero) : [];
    if (seat.userId === 'opp1' && spot.facing > 0) {
      seat.committedThisStreet = spot.facing;
      seat.stack -= spot.facing;
    }
  }
  table.currentTurn = 0;
  return { table, heroId };
}

for (const spot of SPOTS) {
  const { table, heroId } = buildTable(spot);
  const heroSeat = table.getSeatOf(heroId)!;
  const read = readPostflopSituation(table, heroSeat, table.amountToCall(heroId));
  console.log(`\n=== ${spot.name}`);
  console.log(
    `    hero ${spot.hero} | board ${spot.board} | pot ${spot.pot} facing ${spot.facing}` +
      `\n    equity ${read.equity.toFixed(2)} strength ${read.strength.toFixed(2)}` +
      ` draw ${read.drawEquity.toFixed(2)} wet ${read.texture.wetness.toFixed(2)}` +
      ` scary ${read.texture.scary} spr ${read.spr.toFixed(1)} potOdds ${read.potOdds.toFixed(2)}`,
  );
  for (const style of Object.values(MockPlayerStyle)) {
    const tally = new Map<string, number>();
    const sizes: number[] = [];
    for (let r = 0; r < RUNS; r++) {
      const d = decideMockAction(table, heroId, style);
      tally.set(d.action, (tally.get(d.action) ?? 0) + 1);
      if (d.action === PlayerActionType.RAISE && d.amount) {
        sizes.push((d.amount - table.currentBet) / (table.pot + table.amountToCall(heroId)));
      }
    }
    const mix = [...tally.entries()]
      .map(([a, n]) => `${a} ${Math.round((n / RUNS) * 100)}%`)
      .join(', ');
    const avg = sizes.length
      ? ` | avg size ${(sizes.reduce((a, b) => a + b, 0) / sizes.length).toFixed(2)}× pot`
      : '';
    console.log(`    ${style.padEnd(17)} ${mix}${avg}`);
  }
}
