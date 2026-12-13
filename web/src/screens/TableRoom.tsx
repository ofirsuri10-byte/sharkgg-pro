import { useEffect, useMemo, useState } from 'react';
import { io, type Socket } from 'socket.io-client';

import { api, socketUrl, type ClubTable } from '../api';
import { formatBlinds, formatCents } from '../format';
import { Chevron } from '../icons';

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

const SUIT: Record<Suit, string> = { h: '♥', d: '♦', c: '♣', s: '♠' };
const EMOTES = ['thumbsup', 'laugh', 'angry', 'cry', 'fire', 'shark', 'clap', 'gg'] as const;
const EMOJI: Record<(typeof EMOTES)[number], string> = {
  thumbsup: '👍', laugh: '😂', angry: '😠', cry: '😢', fire: '🔥', shark: '🦈', clap: '👏', gg: 'GG',
};

function PlayingCard({ card, back }: { card?: Card; back?: boolean }) {
  if (back || !card) return <div className="pcard back" />;
  const red = card.suit === 'h' || card.suit === 'd';
  const color = red ? '#c8102e' : '#1a1a1a';
  return (
    <div className="pcard" style={{ color }}>
      <div className="rk">{card.rank}</div>
      <div className="ps">{SUIT[card.suit]}</div>
      <div className="pl">{SUIT[card.suit]}</div>
    </div>
  );
}

const POS6 = [
  { x: 50, y: 82 },
  { x: 84, y: 64 },
  { x: 82, y: 30 },
  { x: 50, y: 16 },
  { x: 18, y: 30 },
  { x: 16, y: 64 },
];
const POS9 = [
  { x: 50, y: 84 },
  { x: 78, y: 74 },
  { x: 90, y: 52 },
  { x: 84, y: 28 },
  { x: 64, y: 14 },
  { x: 36, y: 14 },
  { x: 16, y: 28 },
  { x: 10, y: 52 },
  { x: 22, y: 74 },
];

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
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const [slider, setSlider] = useState(false);
  const [keypad, setKeypad] = useState(false);
  const [custom, setCustom] = useState('');
  const [bb, setBb] = useState(false);
  const [pre, setPre] = useState<'CHECK_FOLD' | 'CALL_ANY' | null>(null);
  const [sock, setSock] = useState<Socket | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(t);
  }, []);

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

  const rotated = useMemo(() => {
    const seats = state?.seats ?? [];
    const heroIndex = hero?.index ?? 0;
    return seats.map((seat) => {
      const slot = (seat.index - heroIndex + positions.length) % positions.length;
      return { seat, pos: positions[slot] ?? positions[0]! };
    });
  }, [state, hero, positions]);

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
    const pot = state.totalPot ?? state.pot;
    const toCall = Math.max(0, state.currentBet - hero.committedThisStreet);
    if (state.currentBet <= 0) return Math.max(state.bigBlind, Math.floor(pot * frac) || state.bigBlind);
    return state.currentBet + Math.floor((pot + toCall) * frac);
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
    if (!bb || !state?.bigBlind) return formatCents(cents);
    const v = cents / state.bigBlind;
    const text = Number.isInteger(v) ? String(v) : v.toFixed(1);
    return `${text} BB`;
  }

  const toCall = prompt?.toCall ?? 0;
  const presets = [1, 0.75, 0.5, 0.33];
  const tags = ['Pot', '75%', '50%', '33%'];

  return (
    <div className="table-screen" data-screen="table">
      <div className="table-top">
        <button className="pill" style={plo ? { borderColor: '#2a6fb0', background: '#123a5c' } : undefined} onClick={props.onLeave}>
          <Chevron /> Lobby
        </button>
        <button className="icon-btn" aria-label="Table menu" onClick={() => setMenu(true)} style={{ color: '#ddd' }}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
            <rect x="4" y="4" width="7" height="10" rx="1" />
            <rect x="13" y="4" width="7" height="10" rx="1" />
            <path d="M8 18h8" />
          </svg>
        </button>
      </div>

      <div className="felt-wrap">
        <div className="rail">
          <div className={plo ? 'felt plo' : 'felt'}>
            <div className="watermark">
              Shark<b>GG</b>
              <div className="gp">{props.table.gameType === 'NLH' ? 'NLH' : props.table.gameType}</div>
            </div>
            <div className="pot-pill">
              <div className="lbl">Total Pot</div>
              <div className="amt">{stackLabel(state?.totalPot ?? state?.pot ?? 0)}</div>
            </div>
            <div className="board">
              {(state?.communityCards ?? []).map((c, i) => (
                <PlayingCard key={i} card={c} />
              ))}
            </div>
            {rotated.map(({ seat, pos }) =>
              seat.userId ? (
                <div key={seat.index} className="seat" style={{ left: `${pos!.x}%`, top: `${pos!.y}%` }}>
                  {state && seat.index === state.dealerButtonPosition && (
                    <div className="dealer" style={{ position: 'absolute', left: -6, top: 0 }}>D</div>
                  )}
                  <div className="ava">
                    {(seat.nickname ?? '?').slice(0, 1)}
                    <span className="vp">{seat.userId === props.userId ? 'YOU' : '—'}</span>
                    <span className="flag">🦈</span>
                    {seat.holeCards?.length > 0 && seat.userId !== props.userId && (
                      <span style={{ position: 'absolute', top: -18, display: 'flex' }}>
                        {seat.holeCards.map((c, i) => (
                          <span key={i} style={{ transform: 'scale(.55)', margin: '0 -8px' }}>
                            <PlayingCard card={c} />
                          </span>
                        ))}
                      </span>
                    )}
                    {seat.status === 'FOLDED' && <span className="act-tag">Fold</span>}
                    {seat.status === 'ALL_IN' && <span className="act-tag">All-in</span>}
                  </div>
                  <div className="plate">
                    <div className="nm">{seat.nickname ?? 'Player'}</div>
                    <div className="st">{stackLabel(seat.stack)}</div>
                  </div>
                </div>
              ) : (
                <button
                  key={seat.index}
                  className="sit-open"
                  style={{ left: `${pos!.x}%`, top: `${pos!.y}%` }}
                  onClick={() => sit(seat.index)}
                >
                  Sit
                </button>
              ),
            )}
            {hero && hero.holeCards.length > 0 && (
              <div className="hero-cards">
                {hero.holeCards.map((c, i) => (
                  <PlayingCard key={i} card={c} />
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="info-lines">
        <div>Blinds {formatBlinds(props.table.smallBlind, props.table.bigBlind)}</div>
        <div>
          {[
            props.table.runItMultiTime ? 'Run it multi time' : null,
            props.table.straddle ? 'Straddle' : null,
            props.table.minVpip ? `VPIP≥${props.table.minVpip}%` : null,
            props.table.bombPot ? 'Bomb pot' : null,
          ]
            .filter(Boolean)
            .join(' / ') || 'No extra restrictions'}
        </div>
        {err && <div className="err">{err}</div>}
      </div>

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

      {!hero && (
        <div style={{ padding: 12, textAlign: 'right' }}>
          <button className="action-btn" style={{ width: '46%' }} onClick={() => {
            const open = state?.seats.find((s) => !s.userId);
            if (open) sit(open.index);
          }}>
            Sit down
          </button>
        </div>
      )}

      {hero && !myTurn && state?.handInProgress && (
        <div style={{ padding: 12 }}>
          <button className="action-btn" onClick={() => setPre((p) => (p === 'CHECK_FOLD' ? null : 'CHECK_FOLD'))}>
            <span style={{
              display: 'inline-block', width: 12, height: 12, border: '1.5px solid #fff', marginRight: 8,
              background: pre === 'CHECK_FOLD' ? '#fff' : 'transparent',
            }} />
            Check / Fold
          </button>
        </div>
      )}

      {hero && (hero.missedBigBlind || hero.missedSmallBlind) && (
        <div className="split" style={{ padding: 12 }}>
          <button className="action-btn" onClick={() => sock?.emit('client:sitIn', { tableId: props.table.id, missedBlinds: 'POST' })}>
            Post blinds
          </button>
          <button className="action-btn" onClick={() => sock?.emit('client:sitIn', { tableId: props.table.id, missedBlinds: 'WAIT' })}>
            Wait
          </button>
        </div>
      )}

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
              {['1','2','3','4','5','6','7','8','9','.','0','⌫'].map((k) => (
                <button
                  key={k}
                  onClick={() => setCustom((c) => (k === '⌫' ? c.slice(0, -1) : c + k))}
                >
                  {k}
                </button>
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
                <button
                  key={e}
                  onClick={() => sock?.emit('table:emote', { tableId: props.table.id, emote: e })}
                >
                  {EMOJI[e]}
                </button>
              ))}
            </div>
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
              <button
                className="btn send"
                onClick={() => {
                  const trimmed = text.trim();
                  if (!trimmed) return;
                  sock?.emit('table:chat', { tableId: props.table.id, text: trimmed });
                  setText('');
                }}
              >
                Send
              </button>
            </div>
          </div>
        </div>
      )}
      <span style={{ display: 'none' }}>{now}</span>
    </div>
  );
}
