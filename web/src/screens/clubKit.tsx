import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { api, normalizeTable, type ClubTable, type MemberRow } from '../api';
import { formatCents, roleBadge } from '../format';
import { Chevron } from '../icons';
import { Face } from './TableRoom';

export interface HandWinner { userId: string; nickname: string; amountCents: number }
export interface HandSummary {
  id: string;
  tableId: string;
  tableName: string;
  clubId: string;
  handNumber: number;
  gameType: string;
  startedAt: string;
  endedAt: string;
  board: string[];
  potCents: number;
  rakeCents: number;
  myNetCents: number | null;
  myHoleCards: string[] | null;
  winners: HandWinner[];
}
export interface HandPage { hands: HandSummary[]; nextCursor: string | null }

const TZ = 'Asia/Jerusalem';
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
export function dayKey(d: Date | string | number): string {
  return dayFmt.format(new Date(d));
}
export function shiftKey(key: string, days: number): string {
  const d = new Date(key + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export function tzLabel(): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'shortOffset' }).formatToParts(new Date());
    const v = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT+2';
    return v === 'GMT' ? 'UTC +0' : v.replace(/^GMT/, 'UTC ');
  } catch {
    return 'UTC +2';
  }
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
/** Deterministic 8-digit member ID (XXXX-XXXX) — the backend has no per-member display ID. */
export function memberCode(userId: string): string {
  const s = String((hash(userId) % 90000000) + 10000000);
  return s.slice(0, 4) + '-' + s.slice(4);
}

/** Every hand of the club the caller may see. Staff: per-table history; players: their own hands in this club. */
export async function loadClubHands(token: string, clubId: string, staff: boolean, tables: ClubTable[], maxPages = 5): Promise<HandSummary[]> {
  async function pages(base: string): Promise<HandSummary[]> {
    const out: HandSummary[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < maxPages; i++) {
      const url: string = base + (base.includes('?') ? '&' : '?') + 'limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const page: HandPage = await api<HandPage>(url, { token });
      out.push(...(page.hands ?? []));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return out;
  }
  if (staff) {
    const lists = await Promise.all(tables.map((t) => pages('/api/hands/table/' + t.id).catch(() => [] as HandSummary[])));
    return lists.flat();
  }
  return (await pages('/api/hands/mine')).filter((h) => h.clubId === clubId);
}

/**
 * Club fee (rake) attributed to each winner of the hand, split evenly in whole
 * cents. The leftover cents go one each to the first winners in the order the
 * server lists them (odd-cent order), so the shares always add up to the fee.
 */
export function feeByUser(hands: HandSummary[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const h of hands) {
    const n = h.winners.length;
    if (!n || !h.rakeCents) continue;
    const base = Math.floor(h.rakeCents / n);
    let left = h.rakeCents - base * n;
    for (const w of h.winners) {
      const extra = left > 0 ? 1 : 0;
      left -= extra;
      out[w.userId] = (out[w.userId] ?? 0) + base + extra;
    }
  }
  return out;
}

export function useClubHands(token: string, clubId: string, staff: boolean) {
  const [tables, setTables] = useState<ClubTable[]>([]);
  const [hands, setHands] = useState<HandSummary[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancel = false;
    void (async () => {
      try {
        const t = (await api<ClubTable[]>('/api/clubs/' + clubId + '/tables', { token })).map(normalizeTable);
        if (cancel) return;
        setTables(t);
        const h = await loadClubHands(token, clubId, staff, t);
        if (!cancel) setHands(h);
      } catch {
        /* empty state */
      } finally {
        if (!cancel) setLoading(false);
      }
    })();
    return () => {
      cancel = true;
    };
  }, [token, clubId, staff]);
  return { tables, hands, loading };
}

/* ---------------- icons ---------------- */

export function ChipRed({ size = 18 }: { size?: number }) {
  return (
    <svg className="cgx-chip" width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <circle cx="12" cy="12" r="11.2" fill="#d32f2f" />
      <g stroke="#fff" strokeWidth="2.8">
        {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => (
          <line key={a} x1="12" y1="1" x2="12" y2="4.4" transform={'rotate(' + a + ' 12 12)'} />
        ))}
      </g>
      <circle cx="12" cy="12" r="6.4" fill="#b71c1c" stroke="#ff9e9e" strokeWidth=".9" />
      <circle cx="12" cy="12" r="11.2" fill="none" stroke="#7f1010" strokeWidth=".7" />
    </svg>
  );
}

export function ChipC({ size = 18 }: { size?: number }) {
  return (
    <svg className="cgx-chip" width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <circle cx="12" cy="12" r="11.2" fill="#2f6fe0" />
      <circle cx="12" cy="12" r="9.6" fill="none" stroke="#fff" strokeWidth="1.6" strokeDasharray="2.6 2.4" />
      <circle cx="12" cy="12" r="7" fill="#1f56c4" />
      <text x="12" y="16.2" textAnchor="middle" fontSize="11" fontWeight="700" fill="#fff" fontFamily="Roboto, sans-serif">C</text>
    </svg>
  );
}

export function IlFlag() {
  return (
    <svg viewBox="0 0 18 12" aria-hidden>
      <rect width="18" height="12" fill="#fff" />
      <rect y="1.4" width="18" height="1.6" fill="#0038b8" />
      <rect y="9" width="18" height="1.6" fill="#0038b8" />
      <path d="M9 3.6l1.9 3.3H7.1zM9 8.4L7.1 5.1h3.8z" fill="none" stroke="#0038b8" strokeWidth=".7" />
    </svg>
  );
}

export function ChevDown() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden>
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}
export function ChevRight() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#6b6f76" strokeWidth="2.2" aria-hidden>
      <path d="M9 5l7 7-7 7" />
    </svg>
  );
}
export function SortIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
      <path d="M6 4v15M3 16l3 3 3-3M12 6h9M12 11h7M12 16h5" />
    </svg>
  );
}

/* ---------------- layout pieces ---------------- */

export function CgxShell(props: { screen: string; children: ReactNode }) {
  return <div className="shell page cgx" data-screen={props.screen}>{props.children}</div>;
}

export function CgxHead(props: { title: ReactNode; onBack: () => void; right?: ReactNode }) {
  return (
    <header className="cgx-head">
      <button className="cgx-back" aria-label="Back" onClick={props.onBack}><Chevron /></button>
      <h1>{props.title}</h1>
      <div className="cgx-right">{props.right}</div>
    </header>
  );
}

export function CgxTabs<T extends string>(props: { items: readonly T[]; value: T; onChange: (v: T) => void; badge?: Partial<Record<T, number>> }) {
  return (
    <nav className="cgx-tabs">
      {props.items.map((t) => (
        <button key={t} className={t === props.value ? 'on' : ''} onClick={() => props.onChange(t)}>
          {t}
          {(props.badge?.[t] ?? 0) > 0 && <i className="cgx-tab-badge">{props.badge?.[t]}</i>}
        </button>
      ))}
    </nav>
  );
}

export function CgxSeg<T extends string>(props: { items: readonly T[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="cgx-seg">
      {props.items.map((t) => (
        <button key={t} className={t === props.value ? 'on' : ''} onClick={() => props.onChange(t)}>{t}</button>
      ))}
    </div>
  );
}

export function CgxSort<T extends string>(props: { options: readonly T[]; value: T; onChange: (v: T) => void }) {
  return (
    <label className="cgx-sort">
      <SortIcon />
      <span>{props.value}</span>
      <ChevDown />
      <select value={props.value} onChange={(e) => props.onChange(e.target.value as T)} aria-label="Sort">
        {props.options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    </label>
  );
}

export function CgxAvatar(props: { id: string; role?: string | null; size?: number }) {
  const badge = roleBadge(props.role);
  const size = props.size ?? 46;
  return (
    <span className="cgx-ava" style={{ width: size, height: size }}>
      <span className="cgx-ava-in"><Face id={props.id} /></span>
      {badge && <i className={'cgx-badge b-' + badge}>{badge}</i>}
      <i className="cgx-flag"><IlFlag /></i>
    </span>
  );
}

export function CgxSheet(props: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="cgx-sheet-bg" onClick={props.onClose}>
      <div className="cgx-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={props.title}>
        <div className="cgx-sheet-grab" />
        <div className="cgx-sheet-head">
          <h2>{props.title}</h2>
          <button className="cgx-x" aria-label="Close" onClick={props.onClose}>✕</button>
        </div>
        <div className="cgx-sheet-body">{props.children}</div>
      </div>
    </div>
  );
}

/** ClubGG-style chip amount entry with a 3×4 keypad. */
export function AmountSheet(props: {
  title: string;
  tone: 'send' | 'claim';
  targets: string;
  available: ReactNode;
  busy?: boolean;
  onClose: () => void;
  onConfirm: (amount: number) => void;
}) {
  const [amount, setAmount] = useState('');
  const n = Number(amount);
  const ok = amount !== '' && Number.isFinite(n) && n > 0;
  function key(k: string) {
    setAmount((a) => {
      if (k === '⌫') return a.slice(0, -1);
      if (k === '.' && a.includes('.')) return a;
      if (a.includes('.') && a.split('.')[1]!.length >= 2) return a;
      if (a === '0' && k !== '.') return k;
      return (a === '' && k === '.' ? '0' : a) + k;
    });
  }
  return (
    <CgxSheet title={props.title} onClose={props.onClose}>
      <div className="cgx-amt-to">{props.targets}</div>
      <div className={'cgx-amt-box ' + (ok ? 'on' : '')}>
        <span className="cgx-amt-label">Chip Amount</span>
        <span className="cgx-amt-val"><ChipRed size={22} /> <b className="tnum">{amount || '0'}</b></span>
      </div>
      <div className="cgx-amt-avail">{props.available}</div>
      <div className="cgx-keys">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'].map((k) => (
          <button key={k} onClick={() => key(k)}>{k}</button>
        ))}
      </div>
      <button className={'cgx-big ' + props.tone} disabled={!ok || props.busy} onClick={() => props.onConfirm(n)}>
        {props.title}
      </button>
    </CgxSheet>
  );
}

export function Empty(props: { children: ReactNode }) {
  return <div className="cgx-empty">{props.children}</div>;
}

export function money(cents: number): string {
  return formatCents(Math.round(cents) || 0);
}

export function uplineOf(m: MemberRow, rows: MemberRow[]): MemberRow | null {
  if (m.role === 'OWNER') return null;
  const ref = m.referrerId ? rows.find((r) => r.userId === m.referrerId) : undefined;
  return ref ?? rows.find((r) => r.role === 'OWNER') ?? null;
}

export function useNow() {
  return useMemo(() => dayKey(Date.now()), []);
}

/** The club Notice editor (PUT /api/clubs/:id/notice). Shared by the lobby pencil and Club Admin. */
export function NoticeSheet(props: { token: string; clubId: string; title: string; initial: string; onClose: () => void; onSaved: () => void }) {
  const [notice, setNotice] = useState(props.initial);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  async function save() {
    setBusy(true);
    setErr('');
    setMsg('');
    try {
      await api('/api/clubs/' + props.clubId + '/notice', { method: 'PUT', token: props.token, body: { notice } });
      setMsg('Notice saved');
      props.onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save the notice');
    } finally {
      setBusy(false);
    }
  }
  return (
    <CgxSheet title={props.title} onClose={props.onClose}>
      <textarea className="cgx-input area" dir="auto" maxLength={500} value={notice} onChange={(e) => setNotice(e.target.value)} placeholder="Write about the club." />
      {msg && <p className="cgx-ok">{msg}</p>}
      {err && <p className="err">{err}</p>}
      <button className="cgx-big send" disabled={busy} onClick={() => void save()}>Save</button>
    </CgxSheet>
  );
}
