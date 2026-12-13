import { useEffect, useMemo, useState } from 'react';
import { io, type Socket } from 'socket.io-client';

import { api, socketUrl, type ClubTable } from '../api';
import { formatBlinds, formatCents } from '../format';

type Suit = 'c' | 'd' | 'h' | 's';
interface Card { rank: string; suit: Suit }
interface Seat {
  index: number;
  userId: string | null;
  nickname?: string;
  stack: number;
  status: string;
  holeCards: Card[];
  committedThisStreet: number;
  missedSmallBlind?: boolean;
  missedBigBlind?: boolean;
  sittingOutNextHand?: boolean;
}
interface TableState {
  tableId: string;
  phase: string;
  handInProgress: boolean;
  pot: number;
  totalPot?: number;
  currentBet: number;
  minRaiseStep: number;
  canRaise?: boolean;
  minRaiseTo?: number | null;
  maxRaiseTo?: number | null;
  smallBlind: number;
  bigBlind: number;
  holeCardsPerPlayer: number;
  dealerButtonPosition: number;
  currentTurn: number;
  turnSeq?: number;
  communityCards: Card[];
  seats: Seat[];
  handNumber: number;
}
interface Prompt {
  seatIndex: number;
  userId: string;
  deadline: number;
  toCall: number;
  turnSeq?: number;
}
interface ChatLine { id: string; nickname: string; text: string; ts: number }
interface HandRow { id: string; handNumber?: number; tableName?: string }

const SUIT: Record<Suit, string> = { h: '♥', d: '♦', c: '♣', s: '♠' };
const EMOTES = ['thumbsup', 'laugh', 'angry', 'cry', 'fire', 'shark', 'clap', 'gg'] as const;
const EMOJI: Record<(typeof EMOTES)[number], string> = {
  thumbsup: '👍', laugh: '😂', angry: '😠', cry: '😢', fire: '🔥', shark: '🦈', clap: '👏', gg: 'GG',
};

const POS6 = [
  { x: 50, y: 90 },
  { x: 16, y: 72 },
  { x: 17, y: 30 },
  { x: 50, y: 9 },
  { x: 83, y: 30 },
  { x: 84, y: 72 },
];
const POS9 = [
  { x: 50, y: 91 },
  { x: 22, y: 80 },
  { x: 12, y: 58 },
  { x: 16, y: 32 },
  { x: 36, y: 10 },
  { x: 64, y: 10 },
  { x: 84, y: 32 },
  { x: 88, y: 58 },
  { x: 78, y: 80 },
];

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function tapered(topHalf: number, botHalf: number, y0: number, y1: number): string {
  const n = 80;
  let d = '';
  for (let i = 0; i < n; i++) {
    const ang = -Math.PI / 2 + (i / n) * Math.PI * 2;
    const ny = (Math.sin(ang) + 1) / 2;
    const half = topHalf + (botHalf - topHalf) * ny;
    const x = 50 + Math.cos(ang) * half;
    const y = y0 + ny * (y1 - y0);
    d += `${i === 0 ? 'M' : 'L'}${x.toFixed(2)},${y.toFixed(2)} `;
  }
  return d + 'Z';
}

const RAIL = tapered(49.2, 49.6, 1.5, 140.5);
const FELT = tapered(34, 46, 10, 132);
const TRACK = tapered(30.5, 42, 16, 125);

function stackText(cents: number): string {
  return (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function potText(cents: number): string {
  const n = cents / 100;
  if (Number.isInteger(n)) return n.toLocaleString('en-US');
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function Face({ id }: { id: string }) {
  const h = hash(id);
  const kind = h % 4;
  const skin = ['#f0c7a0', '#e0a06a', '#c68642', '#8d5524'][h % 4];
  return (
    <svg className="cg-face" viewBox="0 0 64 64" aria-hidden>
      {kind === 0 && (
        <>
          <rect width="64" height="64" fill="#e07a2f" />
          <ellipse cx="32" cy="36" rx="16" ry="14" fill="#f0a35a" />
          <circle cx="26" cy="32" r="2.2" fill="#2a1a10" />
          <circle cx="38" cy="32" r="2.2" fill="#2a1a10" />
          <path d="M24 42c4 4 12 4 16 0" fill="none" stroke="#6a3010" strokeWidth="1.6" />
          <path d="M14 22c6-10 30-10 36 0" fill="#c45a18" />
        </>
      )}
      {kind === 1 && (
        <>
          <rect width="64" height="64" fill="#1c1c1c" />
          <ellipse cx="32" cy="34" rx="16" ry="18" fill="#ece7dc" />
          <ellipse cx="25" cy="32" rx="4" ry="5" fill="#1a1a1a" />
          <ellipse cx="39" cy="32" rx="4" ry="5" fill="#1a1a1a" />
          <path d="M32 34v6" stroke="#222" strokeWidth="1.4" />
          <path d="M24 46h16" stroke="#222" strokeWidth="2" />
        </>
      )}
      {kind === 2 && (
        <>
          <rect width="64" height="64" fill="#243044" />
          <ellipse cx="32" cy="40" rx="16" ry="16" fill={skin} />
          <path d="M16 34c2-16 30-18 32-2v6H16z" fill="#2a2118" />
          <circle cx="26" cy="40" r="1.8" fill="#1a1a1a" />
          <circle cx="38" cy="40" r="1.8" fill="#1a1a1a" />
          <path d="M27 48c3 3 8 3 11 0" fill="none" stroke="#7a4a32" strokeWidth="1.4" />
        </>
      )}
      {kind === 3 && (
        <>
          <rect width="64" height="64" fill="#12301c" />
          <ellipse cx="32" cy="38" rx="15" ry="14" fill={skin} />
          <path d="M18 28c8-12 22-12 28 0 2 8-4 6-8 4-4 4-12 4-16 0-3 2-6 4-4-4z" fill="#0e2416" />
          <circle cx="27" cy="38" r="1.8" fill="#1a1a1a" />
          <circle cx="37" cy="38" r="1.8" fill="#1a1a1a" />
          <path d="M28 46h8" stroke="#5a3020" strokeWidth="1.4" />
        </>
      )}
    </svg>
  );
}

function Flag({ id }: { id: string }) {
  const kind = hash(id) % 3;
  if (kind === 0) {
    return (
      <svg viewBox="0 0 18 12" aria-hidden>
        <rect width="18" height="6" fill="#0057b7" />
        <rect y="6" width="18" height="6" fill="#ffd700" />
      </svg>
    );
  }
  if (kind === 1) {
    return (
      <svg viewBox="0 0 18 12" aria-hidden>
        <rect width="18" height="12" fill="#fff" />
        <rect y="4.2" width="18" height="3.6" fill="#0038b8" />
        <path d="M9 2.2l.7 2h2.1l-1.7 1.2.6 2L9 6.4 7.3 7.4l.6-2L6.2 4.2h2.1z" fill="#0038b8" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 18 12" aria-hidden>
      <rect width="18" height="12" fill="#012169" />
      <path d="M0 0l18 12M18 0L0 12" stroke="#fff" strokeWidth="2" />
      <path d="M0 0l18 12M18 0L0 12" stroke="#c8102e" strokeWidth=".8" />
      <path d="M9 0v12M0 6h18" stroke="#fff" strokeWidth="3.2" />
      <path d="M9 0v12M0 6h18" stroke="#c8102e" strokeWidth="1.6" />
    </svg>
  );
}

function HoleCards({ cards, hero, backs }: { cards: Card[]; hero?: boolean; backs?: number }) {
  const size = hero ? 'hero' : '';
  if (cards.length > 0) {
    return (
      <div className={hero ? 'cg-hold hero' : 'cg-hold'}>
        {cards.map((c, i) => <PlayingCard key={i} card={c} size={size} />)}
      </div>
    );
  }
  if (!backs) return null;
  return (
    <div className="cg-hold">
      {Array.from({ length: backs }, (_, i) => <PlayingCard key={i} size={size} back />)}
    </div>
  );
}

function PlayingCard({ card, back, size }: { card?: Card; back?: boolean; size?: string }) {
  const cls = `cg-card ${size ?? ''} ${back || !card ? 'back' : ''}`.trim();
  if (back || !card) return <div className={cls} />;
  const red = card.suit === 'h' || card.suit === 'd';
  return (
    <div className={cls} style={{ color: red ? '#c8102e' : '#1a1a1a' }}>
      <div className="rk">{card.rank}</div>
      <div className="ps">{SUIT[card.suit]}</div>
      <div className="pl">{SUIT[card.suit]}</div>
    </div>
  );
}

function ChipStack() {
  return (
    <svg width="34" height="20" viewBox="0 0 34 20" aria-hidden>
      <ellipse cx="12" cy="12" rx="8" ry="4.2" fill="#1a1a1a" />
      <ellipse cx="12" cy="10.2" rx="8" ry="4.2" fill="#f4f4f4" />
      <ellipse cx="12" cy="10.2" rx="5" ry="2.4" fill="#222" />
      <ellipse cx="22" cy="11" rx="8" ry="4.2" fill="#0d47a1" />
      <ellipse cx="22" cy="9.2" rx="8" ry="4.2" fill="#42a5f5" />
      <ellipse cx="22" cy="9.2" rx="5" ry="2.4" fill="#fff" />
    </svg>
  );
}

export function TableRoom(props: {
  token: string;
  userId: string;
  clubId: string;
  table: ClubTable;
  balanceCents: number;
  onLeave: () => void;
  onBalance: (cents: number) => void;
}) {
  const [state, setState] = useState<TableState | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [chat, setChat] = useState<ChatLine[]>([]);
  const [menu, setMenu] = useState(false);
  const [chatOn, setChatOn] = useState(false);
  const [historyOn, setHistoryOn] = useState(false);
  const [hands, setHands] = useState<HandRow[]>([]);
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const [slider, setSlider] = useState(false);
  const [keypad, setKeypad] = useState(false);
  const [custom, setCustom] = useState('');
  const [bb, setBb] = useState(false);
  const [pre, setPre] = useState<'CHECK_FOLD' | 'CALL_ANY' | null>(null);
  const [sock, setSock] = useState<Socket | null>(null);

  useEffect(() => {
    const socket = io(socketUrl(), {
      auth: { token: props.token },
      transports: ['websocket', 'polling'],
    });
    setSock(socket);
    socket.on('server:tableStateUpdate', (s: TableState) => {
      if (s.tableId === props.table.id) setState(s);
    });
    socket.on('server:actionPrompt', (p: Prompt) => {
      if (p.userId === props.userId) setPrompt(p);
    });
    socket.on('server:handResult', (p: { state: TableState }) => {
      setPrompt(null);
      if (p.state?.tableId === props.table.id) setState(p.state);
    });
    socket.on('server:tableError', (p: { message?: string }) => setErr(p.message ?? 'Table error'));
    socket.on('table:chat', (m: ChatLine & { tableId?: string }) => {
      if (!m.tableId || m.tableId === props.table.id) setChat((c) => [...c.slice(-40), m]);
    });
    socket.on('connect', () => {
      socket.emit('client:joinTable', { tableId: props.table.id, buyIn: 0 }, (ack: { chatHistory?: ChatLine[] }) => {
        if (ack?.chatHistory) setChat(ack.chatHistory);
      });
    });
    return () => {
      socket.emit('client:leaveTable', { tableId: props.table.id });
      socket.disconnect();
    };
  }, [props.table.id, props.token, props.userId]);

  const hero = state?.seats.find((s) => s.userId === props.userId) ?? null;
  const myTurn = !!prompt && prompt.userId === props.userId && state?.currentTurn === prompt.seatIndex;
  const plo = props.table.gameType.startsWith('PLO');
  const positions = (state?.seats.length ?? props.table.maxSeats) > 6 ? POS9 : POS6;
  const pot = state?.totalPot ?? state?.pot ?? 0;

  const rotated = useMemo(() => {
    const seats = state?.seats ?? [];
    const heroIndex = hero?.index ?? 0;
    return seats.map((seat) => {
      const slot = (seat.index - heroIndex + positions.length) % positions.length;
      return { seat, pos: positions[slot] ?? positions[0]! };
    });
  }, [state, hero, positions]);

  const dealerPos = rotated.find((r) => r.seat.index === state?.dealerButtonPosition)?.pos;

  function send(action: 'FOLD' | 'CHECK' | 'CALL' | 'RAISE', amount?: number) {
    if (!sock || !state) return;
    sock.emit('client:playerAction', {
      tableId: props.table.id,
      action,
      amount,
      turnSeq: state.turnSeq,
    });
    setPrompt(null);
    setPre(null);
    setSlider(false);
    setKeypad(false);
  }

  function raiseTo(cents: number) {
    const min = state?.minRaiseTo ?? (state ? state.currentBet + state.minRaiseStep : cents);
    const max = state?.maxRaiseTo ?? (hero ? hero.stack + hero.committedThisStreet : cents);
    const target = Math.max(min, Math.min(max, Math.round(cents)));
    send('RAISE', target);
  }

  function potFraction(frac: number): number {
    if (!state || !hero) return 0;
    const livePot = state.totalPot ?? state.pot;
    const toCall = Math.max(0, state.currentBet - hero.committedThisStreet);
    if (state.currentBet <= 0) return Math.max(state.bigBlind, Math.floor(livePot * frac) || state.bigBlind);
    return state.currentBet + Math.floor((livePot + toCall) * frac);
  }

  function sit(index: number) {
    if (!sock) return;
    const buyIn = props.table.buyInMin * 100;
    sock.emit(
      'client:sitDown',
      { tableId: props.table.id, seatIndex: index, buyIn },
      (ack: { ok?: boolean; balanceCents?: number | null; error?: { message?: string } }) => {
        if (ack && ack.ok === false) setErr(ack.error?.message ?? 'Could not sit');
        if (typeof ack?.balanceCents === 'number') props.onBalance(ack.balanceCents);
      },
    );
  }

  function stackLabel(cents: number): string {
    if (!bb || !state?.bigBlind) return stackText(cents);
    const v = cents / state.bigBlind;
    const text = Number.isInteger(v) ? String(v) : v.toFixed(1);
    return `${text} BB`;
  }

  const toCall = prompt?.toCall ?? 0;
  const presets = [1, 0.75, 0.5, 0.33];
  const tags = ['Pot', '75%', '50%', '33%'];
  const rules = [
    props.table.runItMultiTime ? 'Run it Multi Time' : null,
    props.table.insurance ? 'All-In Insurance' : null,
    props.table.straddle ? 'Straddle' : null,
    props.table.minVpip ? `VPIP ≥ ${props.table.minVpip}%` : null,
    props.table.bombPot ? 'Bomb Pot' : null,
  ].filter(Boolean) as string[];

  return (
    <div className={myTurn ? 'cg-table acting' : 'cg-table watching'} data-screen="table" data-mode={hero ? 'seated' : 'observe'}>
      <header className="cg-top">
        <button className="cg-icon" aria-label="Table menu" onClick={() => setMenu(true)}>
          <svg width="20" height="16" viewBox="0 0 20 16" fill="none" stroke="#fff" strokeWidth="1.8">
            <path d="M1 2h18M1 8h18M1 14h18" />
          </svg>
        </button>
        <div className="cg-status">
          <b className="num">{potText(pot)}</b>
          <span>{hero ? 'Playing' : 'Observing'}</span>
        </div>
        <button className="cg-plus" aria-label="Add table" type="button">+</button>
        <span className="spacer" />
        <button
          className="cg-icon"
          aria-label="Hand history"
          onClick={() => {
            setHistoryOn(true);
            void api<{ hands: HandRow[] }>(`/api/hands/table/${props.table.id}?limit=20`, { token: props.token })
              .then((page) => setHands(page.hands ?? []))
              .catch(() => setHands([]));
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#ddd" strokeWidth="1.6">
            <rect x="6" y="3" width="12" height="18" rx="2" />
            <path d="M9 8h6M9 12h6M9 16h4" />
          </svg>
        </button>
        <button className="cg-icon" aria-label="Table cards" onClick={() => setMenu(true)}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#ddd" strokeWidth="1.6">
            <rect x="7" y="3" width="11" height="15" rx="1.5" />
            <rect x="4" y="6" width="11" height="15" rx="1.5" />
          </svg>
        </button>
      </header>

      <div className="cg-stage">
        <div className="cg-fit">
        <svg className="cg-felt" viewBox="0 0 100 142" preserveAspectRatio="none" aria-hidden>
          <defs>
            <linearGradient id="railGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#4a4e52" />
              <stop offset="0.18" stopColor="#2c3033" />
              <stop offset="0.55" stopColor="#1a1c1e" />
              <stop offset="1" stopColor="#0c0d0e" />
            </linearGradient>
            <radialGradient id="feltGrad" cx="50%" cy="62%" r="62%">
              <stop offset="0" stopColor={plo ? '#2a6290' : '#2d6e26'} />
              <stop offset="0.55" stopColor={plo ? '#1d4e78' : '#22601c'} />
              <stop offset="1" stopColor={plo ? '#102c48' : '#173d14'} />
            </radialGradient>
            <filter id="feltNoise" x="-20%" y="-20%" width="140%" height="140%">
              <feTurbulence type="fractalNoise" baseFrequency="0.8" numOctaves="2" result="n" />
              <feColorMatrix type="matrix" values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 0.05 0" />
            </filter>
            <filter id="railShadow" x="-20%" y="-20%" width="140%" height="140%">
              <feDropShadow dx="0" dy="6" stdDeviation="4" floodColor="#000" floodOpacity="0.55" />
            </filter>
          </defs>
          <path d={RAIL} fill="url(#railGrad)" filter="url(#railShadow)" />
          <path d={FELT} fill="url(#feltGrad)" />
          <path d={FELT} filter="url(#feltNoise)" />
          <path d={TRACK} fill="none" stroke="rgba(255,255,255,0.12)" strokeWidth="0.35" />
          <path d={RAIL} fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth="0.45" />
        </svg>

        <div className="cg-layer cg-pot">
          <div className="lbl">Total Pot</div>
          <div className="amt">{potText(pot)}</div>
        </div>
        <div className="cg-layer cg-board">
          {(state?.communityCards ?? []).map((c, i) => (
            <PlayingCard key={i} card={c} size="bcard" />
          ))}
        </div>
        <div className="cg-layer cg-chipstack">
          <ChipStack />
          <b>{potText(pot)}</b>
        </div>
        <div className="cg-layer cg-feltinfo">
          <div>SharkGG</div>
          <div>Blinds : {formatBlinds(props.table.smallBlind, props.table.bigBlind)}</div>
          {rules.map((line) => <div key={line}>{line}</div>)}
        </div>

        {dealerPos && (
          <div
            className="cg-dealer"
            style={{
              left: `${dealerPos.x + (50 - dealerPos.x) * 0.28}%`,
              top: `${dealerPos.y + (52 - dealerPos.y) * 0.28}%`,
            }}
          >
            D
          </div>
        )}

        {rotated.map(({ seat, pos }) => {
          if (!seat.userId) {
            return (
              <button key={seat.index} className="cg-take" style={{ left: `${pos.x}%`, top: `${pos.y}%` }} onClick={() => sit(seat.index)}>
                <span className="chevs">▾<br />▾</span>
                <em>Take Seat</em>
              </button>
            );
          }
          const inHand = !!state?.handInProgress && seat.status !== 'FOLDED' && seat.status !== 'SITTING_OUT' && seat.status !== 'EMPTY';
          const shown = seat.holeCards ?? [];
          const isHero = seat.userId === props.userId;
          return (
            <div key={seat.index} className="cg-seat" style={{ left: `${pos.x}%`, top: `${pos.y}%` }}>
              <HoleCards cards={shown} hero={isHero} backs={!isHero && inHand && shown.length === 0 ? (state?.holeCardsPerPlayer ?? 2) : 0} />
              <div className="cg-ava">
                <Face id={seat.userId} />
                <span className="cg-vpip">—</span>
                <span className="cg-flag"><Flag id={seat.userId} /></span>
                {seat.status === 'FOLDED' && <span className="act-tag">Fold</span>}
                {seat.status === 'ALL_IN' && <span className="act-tag">All-in</span>}
              </div>
              <div className="cg-plate">
                <div className="nm">{seat.nickname ?? 'Player'}</div>
                <div className="st">{stackLabel(seat.stack)}</div>
              </div>
            </div>
          );
        })}
        {err && <div className="cg-err err">{err}</div>}
        </div>
      </div>

      <div className="cg-bottom">
      {myTurn && state && (
        <div className="actions" data-actions>
          <div className="action-col">
            <div className="tools">
              <button onClick={() => setKeypad(true)} aria-label="Keypad">▦</button>
              <button onClick={() => setSlider((v) => !v)} aria-label="Slider">⌃</button>
            </div>
            <button className="action-btn" onClick={() => send('FOLD')}>Fold</button>
            <button className="action-btn" onClick={() => send(toCall > 0 ? 'CALL' : 'CHECK')}>
              {toCall > 0 ? 'Call' : 'Check'}
              {toCall > 0 && <span className="amt">{formatCents(toCall)}</span>}
            </button>
          </div>
          {state.canRaise !== false && (
            <div className="presets">
              {presets.map((frac, i) => {
                const amount = potFraction(frac);
                return (
                  <button key={tags[i]} className="preset" onClick={() => raiseTo(amount)}>
                    <span className="tag">{tags[i]} <span className="sub">Raise to</span></span>
                    <span className="gold">{formatCents(amount)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {!myTurn && hero && (hero.missedBigBlind || hero.missedSmallBlind) && (
        <div className="split" style={{ padding: 8, background: '#111214' }}>
          <button className="action-btn" onClick={() => sock?.emit('client:sitIn', { tableId: props.table.id, missedBlinds: 'POST' })}>Post blinds</button>
          <button className="action-btn" onClick={() => sock?.emit('client:sitIn', { tableId: props.table.id, missedBlinds: 'WAIT' })}>Wait</button>
        </div>
      )}

      {!myTurn && hero && !(hero.missedBigBlind || hero.missedSmallBlind) && state?.handInProgress && (
        <div style={{ padding: '4px 12px 8px', background: '#111214' }}>
          <button className="action-btn" onClick={() => setPre((p) => (p === 'CHECK_FOLD' ? null : 'CHECK_FOLD'))}>
            {pre === 'CHECK_FOLD' ? '✓ ' : ''}Check / Fold
          </button>
        </div>
      )}
      </div>

      {slider && hero && state && (
        <div className="sheet-bg" onClick={() => setSlider(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2>Raise to</h2>
            <input
              className="field"
              type="range"
              min={state.minRaiseTo ?? state.bigBlind}
              max={state.maxRaiseTo ?? hero.stack + hero.committedThisStreet}
              defaultValue={state.minRaiseTo ?? state.bigBlind}
              onChange={(e) => setCustom(e.target.value)}
            />
            <p className="num" style={{ color: 'var(--gold)' }}>{formatCents(Number(custom || state.minRaiseTo || 0))}</p>
            <button className="btn send" onClick={() => raiseTo(Number(custom || state.minRaiseTo || 0))}>Raise</button>
          </div>
        </div>
      )}

      {keypad && (
        <div className="sheet-bg" onClick={() => setKeypad(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2>Amount</h2>
            <div className="num" style={{ fontSize: 28, color: 'var(--gold)' }}>{custom || '0'}</div>
            <div className="keys">
              {['1','2','3','4','5','6','7','8','9','.','0','←'].map((k) => (
                <button key={k} onClick={() => setCustom((c) => (k === '←' ? c.slice(0, -1) : c + k))}>{k}</button>
              ))}
            </div>
            <button className="btn send" style={{ marginTop: 8, width: '100%' }} onClick={() => raiseTo(Math.round(Number(custom || '0') * 100))}>
              Raise to
            </button>
          </div>
        </div>
      )}

      {menu && (
        <div className="sheet-bg" onClick={() => setMenu(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()} data-menu>
            <h2>Table</h2>
            <button className="admin-row" onClick={() => { setMenu(false); props.onLeave(); }}>Back to Lobby</button>
            <button className="admin-row" onClick={() => { setMenu(false); setChatOn(true); }}>Chat</button>
            <button className="admin-row" onClick={() => setBb((v) => !v)}>Display in BB {bb ? 'On' : 'Off'}</button>
            <button className="admin-row" onClick={() => hero && sock?.emit('client:sitOut', { tableId: props.table.id })}>Sit Out</button>
            <button className="admin-row" onClick={() => hero && sock?.emit('client:standUp', { tableId: props.table.id })}>Stand Up</button>
            <button
              className="admin-row"
              onClick={() => {
                void api('/api/tables/' + props.table.id + '/rebuy', {
                  token: props.token,
                  body: { amountCents: props.table.buyInMin * 100 },
                }).then(() => setErr('')).catch((e: Error) => setErr(e.message));
                setMenu(false);
              }}
            >
              Top Up
            </button>
            <button className="admin-row" onClick={props.onLeave}>Exit Table</button>
            <div className="emotes">
              {EMOTES.map((e) => (
                <button key={e} onClick={() => sock?.emit('table:emote', { tableId: props.table.id, emote: e })}>{EMOJI[e]}</button>
              ))}
            </div>
          </div>
        </div>
      )}

      {historyOn && (
        <div className="sheet-bg" onClick={() => setHistoryOn(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2>Hand history</h2>
            {hands.length === 0 && <p className="muted">No hands yet.</p>}
            {hands.map((h) => (
              <div key={h.id} className="card">Hand {h.handNumber ?? ''}</div>
            ))}
          </div>
        </div>
      )}

      {chatOn && (
        <div className="sheet-bg" onClick={() => setChatOn(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2>Chat</h2>
            <div className="chat-log">
              {chat.map((c) => (
                <p key={c.id}><b>{c.nickname}</b> {c.text}</p>
              ))}
              {chat.length === 0 && <p className="muted">No messages yet.</p>}
            </div>
            <div className="split">
              <input className="field" value={text} onChange={(e) => setText(e.target.value)} placeholder="Message" />
              <button className="btn send" onClick={() => {
                const trimmed = text.trim();
                if (!trimmed) return;
                sock?.emit('table:chat', { tableId: props.table.id, text: trimmed });
                setText('');
              }}>Send</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
