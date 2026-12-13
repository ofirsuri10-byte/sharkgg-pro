import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { api, type ClubTable, type MemberRow, type Membership } from '../api';
import { formatChips, roleLabel } from '../format';
import {
  CgxHead, CgxSeg, CgxSheet, CgxShell, ChevRight, ChipRed, Empty, dayKey, feeByUser, money, tzLabel, useClubHands, type HandSummary,
} from './clubKit';

const GAMES = ['NLH', 'PLO', '6+', 'SNG', 'MTT'] as const;
type Game = (typeof GAMES)[number];

function gameOf(gameType: string, variant: string): Game {
  if (variant === 'MTT') return 'MTT';
  if (variant === 'SNG') return 'SNG';
  if (variant === 'SHORT') return '6+';
  return gameType.startsWith('PLO') ? 'PLO' : 'NLH';
}

type View = 'tools' | 'hands' | 'granted' | 'career' | 'bbj' | 'leader' | 'notice' | 'level' | 'rake' | 'tz' | 'union' | 'disband';

interface HandDetail {
  id: string;
  tableName: string;
  handNumber: number;
  board: string[];
  potCents: number;
  rakeCents: number;
  endedAt: string;
  players: { userId: string; nickname: string; seatIndex: number; holeCards: string[] | null; netCents: number; showedDown: boolean }[];
}

const P = { fill: 'none', stroke: '#a0a5ad', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
const ICONS: Record<string, ReactNode> = {
  pc: <><circle cx="12" cy="12" r="8.5" {...P} /><path d="M9 15.5V8.5h3.5a2.3 2.3 0 010 4.6H9" {...P} /></>,
  hh: <><rect x="4" y="3.5" width="16" height="17" rx="2" {...P} /><path d="M8 8h8M8 12h8M8 16h5" {...P} /></>,
  gd: <><path d="M4 20V10M10 20V4M16 20v-7M21 20H3" {...P} /></>,
  gm: <><circle cx="10" cy="8" r="3.5" {...P} /><path d="M3.5 20c.6-3.6 3.2-5.5 6.5-5.5 1.6 0 3 .4 4 1.2M15 19l2 2 4-4" {...P} /></>,
  ca: <><rect x="3.5" y="7" width="17" height="12" rx="2" {...P} /><path d="M9 7V5h6v2M3.5 12h17" {...P} /></>,
  bb: <><path d="M12 3l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.4 6.8 19.1l1-5.8L3.5 9.2l5.9-.9z" {...P} /></>,
  lb: <><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 01-10 0zM7 6H4v2a3 3 0 003 3M17 6h3v2a3 3 0 01-3 3" {...P} /></>,
  pn: <><path d="M4 5h16v11H8l-4 4z" {...P} /><path d="M8 9h8M8 12h5" {...P} /></>,
  cl: <><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" {...P} /><path d="M12 8v8M9 11l3-3 3 3" {...P} /></>,
  ra: <><circle cx="12" cy="12" r="8.5" {...P} /><path d="M12 3.5V12l6 6" {...P} /></>,
  tz: <><circle cx="12" cy="12" r="8.5" {...P} /><path d="M3.5 12h17M12 3.5c2.5 2.6 3.5 5.4 3.5 8.5s-1 5.9-3.5 8.5c-2.5-2.6-3.5-5.4-3.5-8.5s1-5.9 3.5-8.5z" {...P} /></>,
  un: <><circle cx="8" cy="12" r="4.5" {...P} /><circle cx="16" cy="12" r="4.5" {...P} /></>,
  db: <><path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v5M14 11v5" {...P} /></>,
};
function Ico({ k }: { k: string }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden>{ICONS[k]}</svg>;
}
function Ext() {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#6b6f76" strokeWidth="2.2" aria-hidden><path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6" /></svg>;
}

export function ClubAdmin(props: {
  token: string;
  club: Membership;
  userId: string;
  onBack: () => void;
  onRefresh: () => void;
  onOpenData: () => void;
}) {
  const clubId = props.club.clubId;
  const base = '/api/clubs/' + clubId;
  const { tables, hands } = useClubHands(props.token, clubId, true);
  const [game, setGame] = useState<Game>('NLH');
  const [view, setView] = useState<View | null>(null);
  const [rows, setRows] = useState<MemberRow[]>([]);
  const [levels, setLevels] = useState<{ level: number; name?: string; maxMembers: number; priceMonthly?: number }[]>([]);
  const [guard, setGuard] = useState<{ counts?: { openAlerts: number; highRiskPlayers: number; bannedPlayers: number } } | null>(null);
  const [stats, setStats] = useState<Record<string, unknown> | null>(null);
  const [statsErr, setStatsErr] = useState('');
  const [detail, setDetail] = useState<HandDetail | null>(null);
  const [notice, setNotice] = useState(props.club.notice);
  const [confirmName, setConfirmName] = useState('');
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');

  useEffect(() => {
    void api<MemberRow[]>(base + '/members', { token: props.token }).then(setRows).catch(() => undefined);
    void api<typeof levels>('/api/clubs/levels', { token: props.token }).then(setLevels).catch(() => undefined);
    void api<typeof guard>(base + '/guard', { token: props.token }).then(setGuard).catch(() => undefined);
  }, [clubId, props.token]);

  const variantOf = useMemo(() => new Map(tables.map((t) => [t.id, t.variant ?? ''])), [tables]);
  const metrics = useMemo(() => {
    const hs = hands.filter((h) => gameOf(h.gameType, variantOf.get(h.tableId) ?? '') === game);
    const fee = hs.reduce((s, h) => s + h.rakeCents, 0);
    return { games: new Set(hs.map((h) => h.tableId)).size, hands: hs.length, fee };
  }, [hands, game, variantOf]);
  const owner = rows.find((r) => r.role === 'OWNER');
  const created = owner ? dayKey(owner.joinedAt) : '—';
  const recent = useMemo(() => hands.slice().sort((a, b) => b.endedAt.localeCompare(a.endedAt)).slice(0, 60), [hands]);
  const fees = useMemo(() => feeByUser(hands), [hands]);
  const netBy = useMemo(() => {
    const out: Record<string, { name: string; won: number; hands: number }> = {};
    for (const h of hands) for (const w of h.winners) {
      const r = out[w.userId] ?? { name: w.nickname, won: 0, hands: 0 };
      r.won += w.amountCents;
      r.hands += 1;
      out[w.userId] = r;
    }
    return Object.entries(out).sort((a, b) => b[1].won - a[1].won);
  }, [hands]);

  function open(v: View) {
    setErr('');
    setMsg('');
    setView(v);
    if (v === 'career' && !stats) {
      void api<Record<string, unknown>>(base + '/players/' + props.userId + '/stats', { token: props.token })
        .then(setStats)
        .catch((e: Error) => setStatsErr(e.message));
    }
  }
  const save = (p: Promise<unknown>, ok: string) => p.then(() => { setMsg(ok); setErr(''); props.onRefresh(); }).catch((e: Error) => setErr(e.message));

  const menu: { k: string; label: string; right?: ReactNode; go: () => void }[] = [
    { k: 'pc', label: 'PokerCraft', right: <Ext />, go: () => open('career') },
    { k: 'hh', label: 'Hand History', go: () => open('hands') },
    { k: 'gd', label: 'Game Data', go: props.onOpenData },
    { k: 'gm', label: 'Granted Membership History', go: () => open('granted') },
    { k: 'ca', label: 'Career', go: () => open('career') },
    { k: 'bb', label: 'Bad Beat Jackpot', go: () => open('bbj') },
    { k: 'lb', label: 'Leaderboard', go: () => open('leader') },
    { k: 'pn', label: 'Pop-up Notification', go: () => open('notice') },
    { k: 'cl', label: 'Club Level', go: () => open('level') },
    { k: 'ra', label: 'Rake Allocation', right: <span className="cgx-rv">Default</span>, go: () => open('rake') },
    { k: 'tz', label: 'Time Zone', right: <span className="cgx-rv">{tzLabel()}</span>, go: () => open('tz') },
    { k: 'un', label: 'Union', go: () => open('union') },
    { k: 'db', label: 'Disband Club', go: () => { setConfirmName(''); open('disband'); } },
  ];

  return (
    <CgxShell screen="admin">
      <CgxHead title="Club Admin" onBack={props.onBack} right={<button className="cgx-iconbtn plus" aria-label="Create table and Shark Guard" onClick={() => open('tools')}>+</button>} />
      <div className="page-pad cgx-body admin">
        <div className="cgx-created"><span>Club Create Date</span><b className="tnum">{created}</b></div>
        <div className="cgx-admin-seg"><CgxSeg items={GAMES} value={game} onChange={setGame} /></div>
        <div className="cgx-stats">
          <h3>{game}</h3>
          <div className="cgx-stat-grid">
            <div><span>Games</span><b className="tnum">{metrics.games}</b></div>
            <div><span>Hands</span><b className="tnum">{metrics.hands}</b></div>
            <div><span>Insurance</span><b className="tnum">0</b></div>
            <div><span>EV Cashout</span><b className="tnum">0</b></div>
            <div><span>Fee</span><b className="tnum">{money(metrics.fee)}</b></div>
            <div><span>Revenue</span><b className="tnum">{money(metrics.fee)}</b></div>
          </div>
        </div>
        <div className="cgx-menu">
          {menu.map((m) => (
            <button key={m.label} className={'cgx-row' + (m.k === 'db' ? ' danger' : '')} onClick={m.go}>
              <Ico k={m.k} />
              <span className="cgx-row-l">{m.label}</span>
              {m.right ?? null}
              {m.k !== 'pc' && <ChevRight />}
            </button>
          ))}
        </div>
      </div>

      {view === 'tools' && (
        <CgxSheet title="Club Tools" onClose={() => setView(null)}>
          {err && <p className="err">{err}</p>}
          {msg && <p className="cgx-ok">{msg}</p>}
          <CreateTable token={props.token} clubId={clubId} onDone={(t) => { setMsg(t); props.onRefresh(); }} onErr={setErr} />
          <label className="cgx-label">Shark Guard</label>
          <div className="cgx-mini"><span>Open alerts</span><b className="tnum">{guard?.counts?.openAlerts ?? 0}</b></div>
          <div className="cgx-mini"><span>High risk players</span><b className="tnum">{guard?.counts?.highRiskPlayers ?? 0}</b></div>
          <div className="cgx-mini"><span>Banned players</span><b className="tnum">{guard?.counts?.bannedPlayers ?? 0}</b></div>
        </CgxSheet>
      )}
      {view === 'hands' && (
        <CgxSheet title="Hand History" onClose={() => { setView(null); setDetail(null); }}>
          {detail ? (
            <>
              <button className="cgx-link" onClick={() => setDetail(null)}>‹ All hands</button>
              <div className="cgx-mini"><span>{detail.tableName} · #{detail.handNumber}</span><span className="cgx-muted">{new Date(detail.endedAt).toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem' })}</span></div>
              <div className="cgx-mini"><span>Board {detail.board.join(' ') || '—'}</span><span>Pot <b className="tnum">{money(detail.potCents)}</b> · Fee <b className="tnum">{money(detail.rakeCents)}</b></span></div>
              {detail.players.map((p) => (
                <div key={p.userId} className="cgx-mini"><span>{p.nickname} <i className="cgx-muted">{p.holeCards?.join(' ') ?? ''}</i></span><b className={'tnum ' + (p.netCents > 0 ? 'pos' : p.netCents < 0 ? 'neg' : '')}>{p.netCents > 0 ? '+' : ''}{money(p.netCents)}</b></div>
              ))}
            </>
          ) : recent.length === 0 ? <Empty>There is no hand history.</Empty> : recent.map((h: HandSummary) => (
            <button key={h.id} className="cgx-mini btn" onClick={() => void api<{ hand: HandDetail }>('/api/hands/' + h.id, { token: props.token }).then((r) => setDetail(r.hand)).catch((e: Error) => setErr(e.message))}>
              <span><b>{h.tableName}</b> <i className="cgx-muted">#{h.handNumber} · {h.board.join(' ')}</i></span>
              <span>Pot <b className="tnum">{money(h.potCents)}</b></span>
            </button>
          ))}
          {err && <p className="err">{err}</p>}
        </CgxSheet>
      )}
      {view === 'granted' && (
        <CgxSheet title="Granted Membership History" onClose={() => setView(null)}>
          <button className="cgx-mini btn" onClick={() => void save(api(base + '/settings', { method: 'PUT', token: props.token, body: { autoAcceptMembers: !props.club.autoAcceptMembers } }), 'Saved')}>
            <span>Auto-accept new members</span><b className={props.club.autoAcceptMembers ? 'pos' : ''}>{props.club.autoAcceptMembers ? 'On' : 'Off'}</b>
          </button>
          {msg && <p className="cgx-ok">{msg}</p>}
          {err && <p className="err">{err}</p>}
          {rows.slice().sort((a, b) => b.joinedAt.localeCompare(a.joinedAt)).map((r) => (
            <div key={r.userId} className="cgx-mini"><span>{r.user.nickname} <i className="cgx-muted">{roleLabel(r.role)}</i></span><span className="cgx-muted tnum">{dayKey(r.joinedAt)}</span></div>
          ))}
        </CgxSheet>
      )}
      {view === 'career' && (
        <CgxSheet title="Career" onClose={() => setView(null)}>
          {statsErr ? <p className="cgx-muted">{statsErr}</p> : !stats ? <Empty>Loading…</Empty> : (
            Object.entries(stats).filter(([, v]) => typeof v === 'number' || typeof v === 'string').map(([k, v]) => (
              <div key={k} className="cgx-mini"><span>{k}</span><b className="tnum">{String(v)}</b></div>
            ))
          )}
        </CgxSheet>
      )}
      {view === 'bbj' && (
        <CgxSheet title="Bad Beat Jackpot" onClose={() => setView(null)}>
          <div className="cgx-bbj"><span>Jackpot pool</span><b className="tnum"><ChipRed size={22} /> {formatChips(props.club.badBeatJackpot)}</b></div>
          <div className="cgx-mini"><span>Tables with Bad Beat</span><b className="tnum">{tables.filter((t) => t.isBadBeat).length} / {tables.length}</b></div>
          {tables.filter((t) => t.isBadBeat).map((t: ClubTable) => (
            <div key={t.id} className="cgx-mini"><span>{t.gameType} {formatChips(t.smallBlind)}/{formatChips(t.bigBlind)}</span><span className="cgx-muted">{t.maxPlayers} max</span></div>
          ))}
        </CgxSheet>
      )}
      {view === 'leader' && (
        <CgxSheet title="Leaderboard" onClose={() => setView(null)}>
          {netBy.length === 0 ? <Empty>There is no leaderboard data yet.</Empty> : netBy.slice(0, 30).map(([id, r], i) => (
            <div key={id} className="cgx-mini"><span><b className="tnum">{i + 1}.</b> {r.name} <i className="cgx-muted">{r.hands} pots · fee {money(fees[id] ?? 0)}</i></span><b className="tnum pos">{money(r.won)}</b></div>
          ))}
        </CgxSheet>
      )}
      {view === 'notice' && (
        <CgxSheet title="Pop-up Notification" onClose={() => setView(null)}>
          <textarea className="cgx-input area" dir="auto" maxLength={500} value={notice} onChange={(e) => setNotice(e.target.value)} placeholder="Write about the club." />
          {msg && <p className="cgx-ok">{msg}</p>}
          {err && <p className="err">{err}</p>}
          <button className="cgx-big send" onClick={() => void save(api(base + '/notice', { method: 'PUT', token: props.token, body: { notice } }), 'Notice saved')}>Save</button>
        </CgxSheet>
      )}
      {view === 'level' && (
        <CgxSheet title="Club Level" onClose={() => setView(null)}>
          <div className="cgx-mini"><span>Current level</span><b className="tnum">Lv.{props.club.level} · {props.club.memberCount}/{props.club.maxMembers} members</b></div>
          {levels.map((l) => (
            <button key={l.level} className={'cgx-mini btn' + (l.level === props.club.level ? ' cur' : '')} onClick={() => void save(api(base + '/level', { method: 'PUT', token: props.token, body: { level: l.level } }), 'Level updated')}>
              <span>Lv.{l.level} {l.name ?? ''}</span><span className="cgx-muted">up to {l.maxMembers} members</span>
            </button>
          ))}
          {msg && <p className="cgx-ok">{msg}</p>}
          {err && <p className="err">{err}</p>}
        </CgxSheet>
      )}
      {view === 'rake' && (
        <CgxSheet title="Rake Allocation" onClose={() => setView(null)}>
          <p className="cgx-muted">Default: agents earn their revenue share of their downline's fee. Change a share from Club Members.</p>
          {rows.filter((r) => r.role !== 'PLAYER').map((r) => (
            <div key={r.userId} className="cgx-mini"><span>{r.user.nickname} <i className="cgx-muted">{roleLabel(r.role)}</i></span><b className="tnum">{r.revenueShare}%</b></div>
          ))}
        </CgxSheet>
      )}
      {view === 'tz' && (
        <CgxSheet title="Time Zone" onClose={() => setView(null)}>
          <div className="cgx-mini cur"><span>Asia/Jerusalem</span><b>{tzLabel()}</b></div>
          <p className="cgx-muted">Club Data and Club Admin stats use this time zone.</p>
        </CgxSheet>
      )}
      {view === 'union' && (
        <CgxSheet title="Union" onClose={() => setView(null)}>
          <Empty>This club is not part of a union.</Empty>
        </CgxSheet>
      )}
      {view === 'disband' && (
        <CgxSheet title="Disband Club" onClose={() => setView(null)}>
          <p className="cgx-muted">Disbanding permanently closes <b>{props.club.name}</b>. Type the club name to confirm.</p>
          <input className="cgx-input" value={confirmName} onChange={(e) => setConfirmName(e.target.value)} placeholder={props.club.name} />
          {msg && <p className="err">{msg}</p>}
          <button className="cgx-big claim" disabled={confirmName.trim() !== props.club.name.trim()} onClick={() => setMsg('Disbanding is not enabled on the server yet. Nothing was changed.')}>Disband Club</button>
        </CgxSheet>
      )}
    </CgxShell>
  );
}

function CreateTable(props: { token: string; clubId: string; onDone: (msg: string) => void; onErr: (e: string) => void }) {
  const [f, setF] = useState({ gameType: 'NLH', variant: '', smallBlind: '1', bigBlind: '2', maxPlayers: '6', buyInMin: '100', buyInMax: '400', actionTime: '15', timeBank: true, isBadBeat: false, bombPot: false, straddle: false });
  async function go() {
    props.onErr('');
    try {
      await api<ClubTable>('/api/clubs/' + props.clubId + '/tables', {
        token: props.token,
        body: {
          gameType: f.gameType, variant: f.variant || undefined, smallBlind: Number(f.smallBlind), bigBlind: Number(f.bigBlind),
          maxPlayers: Number(f.maxPlayers), buyInMin: Number(f.buyInMin), buyInMax: Number(f.buyInMax), actionTime: Number(f.actionTime),
          timeBank: f.timeBank, isBadBeat: f.isBadBeat, bombPot: f.bombPot, straddle: f.straddle, fee: 5,
        },
      });
      props.onDone('Table created');
    } catch (e) {
      props.onErr(e instanceof Error ? e.message : 'Could not create the table');
    }
  }
  const num = (k: 'smallBlind' | 'bigBlind' | 'maxPlayers' | 'buyInMin' | 'buyInMax' | 'actionTime', ph: string) => (
    <input className="cgx-input" inputMode="decimal" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} placeholder={ph} aria-label={ph} />
  );
  return (
    <>
      <label className="cgx-label">Create New Table</label>
      <div className="cgx-grid2">
        <select className="cgx-input" value={f.gameType} onChange={(e) => setF({ ...f, gameType: e.target.value })}>
          <option>NLH</option><option>PLO4</option><option>PLO5</option><option>PLO6</option>
        </select>
        <select className="cgx-input" value={f.variant} onChange={(e) => setF({ ...f, variant: e.target.value })}>
          <option value="">Cash</option><option value="AOF">AoF</option><option value="SHORT">6+</option><option value="SNG">SNG</option><option value="MTT">MTT</option>
        </select>
        {num('smallBlind', 'SB')}{num('bigBlind', 'BB')}{num('buyInMin', 'Min buy-in')}{num('buyInMax', 'Max buy-in')}{num('maxPlayers', 'Seats')}{num('actionTime', 'Action seconds')}
      </div>
      <div className="cgx-checks">
        {(['timeBank', 'isBadBeat', 'bombPot', 'straddle'] as const).map((k) => (
          <label key={k}><input type="checkbox" checked={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.checked })} /> {k === 'timeBank' ? 'Time bank' : k === 'isBadBeat' ? 'Bad beat' : k === 'bombPot' ? 'Bomb pot' : 'Straddle'}</label>
        ))}
      </div>
      <button className="cgx-big send" onClick={() => void go()}>Create New Table</button>
    </>
  );
}
