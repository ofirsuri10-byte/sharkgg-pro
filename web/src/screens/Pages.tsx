import { useEffect, useMemo, useState, type ReactNode } from 'react';

import {
  api,
  type ClubTable,
  type Deposit,
  type MemberRow,
  type Membership,
  type Txn,
} from '../api';
import { formatCents, formatChips, roleBadge, roleLabel } from '../format';
import { Chevron, CreditCoin, RedChip } from '../icons';

function Page(props: { title: string; onBack: () => void; children: ReactNode; screen: string }) {
  return (
    <div className="shell page" data-screen={props.screen}>
      <header className="header">
        <button className="icon-btn" aria-label="Back" onClick={props.onBack}>
          <Chevron />
        </button>
        <h1>{props.title}</h1>
        <span />
      </header>
      <div className="page-pad">{props.children}</div>
    </div>
  );
}

export function Inbox(props: {
  token: string;
  clubId: string;
  role: string | null;
  onBack: () => void;
}) {
  const [deposits, setDeposits] = useState<Deposit[]>([]);
  const [mine, setMine] = useState<Deposit[]>([]);
  const [requests, setRequests] = useState<{ id: string; user?: { nickname: string }; message: string | null; userId: string }[]>([]);
  const [err, setErr] = useState('');
  const staff = props.role && props.role !== 'PLAYER';

  async function load() {
    const own = await api<Deposit[]>(`/api/clubs/${props.clubId}/deposits/mine`, { token: props.token });
    setMine(own);
    if (staff) {
      const [pending, reqs] = await Promise.all([
        api<Deposit[]>(`/api/clubs/${props.clubId}/deposits`, { token: props.token }).catch(() => []),
        api<typeof requests>(`/api/clubs/${props.clubId}/members/requests`, { token: props.token }).catch(() => []),
      ]);
      setDeposits(pending);
      setRequests(reqs);
    }
  }
  useEffect(() => {
    void load().catch((e: Error) => setErr(e.message));
  }, [props.clubId, props.token]);

  return (
    <Page title="Inbox" onBack={props.onBack} screen="inbox">
      {err && <p className="err">{err}</p>}
      <p className="muted">Chip requests and membership applications.</p>
      {staff && requests.map((r) => (
        <div key={r.id} className="card">
          <b>{r.user?.nickname ?? r.userId}</b>
          <div className="muted">{r.message || 'Wants to join'}</div>
          <div className="split" style={{ marginTop: 8 }}>
            <button className="btn send" onClick={() => void api(`/api/clubs/${props.clubId}/members/${r.userId}/approve`, { token: props.token, body: {} }).then(load)}>
              Approve
            </button>
            <button className="btn claim" onClick={() => void api(`/api/clubs/${props.clubId}/members/requests/${r.userId}`, { method: 'DELETE', token: props.token }).then(load)}>
              Reject
            </button>
          </div>
        </div>
      ))}
      {staff && deposits.map((d) => (
        <div key={d.id} className="card">
          <div>Chip request <b className="num">{formatChips(d.amount)}</b></div>
          <div className="split" style={{ marginTop: 8 }}>
            <button className="btn send" onClick={() => void api(`/api/clubs/${props.clubId}/deposits/${d.id}/approve`, { token: props.token, body: {} }).then(load).catch((e: Error) => setErr(e.message))}>
              Approve
            </button>
            <button className="btn claim" onClick={() => void api(`/api/clubs/${props.clubId}/deposits/${d.id}/reject`, { token: props.token, body: {} }).then(load)}>
              Reject
            </button>
          </div>
        </div>
      ))}
      <h2 style={{ fontWeight: 500, fontSize: 14 }}>Your requests</h2>
      {mine.length === 0 && <p className="muted">No chip requests yet.</p>}
      {mine.map((d) => (
        <div key={d.id} className="card">
          <span className="num">{formatChips(d.amount)}</span> · {d.status}
        </div>
      ))}
    </Page>
  );
}

const ROLES = ['All', 'Master', 'SA', 'Agent', 'Player'] as const;

export function Counter(props: {
  token: string;
  clubId: string;
  role: string | null;
  onBack: () => void;
}) {
  const [tab, setTab] = useState<'Trade' | 'Record' | 'Request'>('Trade');
  const [role, setRole] = useState<(typeof ROLES)[number]>('All');
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [desk, setDesk] = useState<{
    me: { creditUnlimited: boolean; creditCents: number | null; creditVisible: boolean; chips: number };
    totalAgentCredit: number;
    totalMemberChips: number;
  } | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [txns, setTxns] = useState<Txn[]>([]);
  const [deposits, setDeposits] = useState<Deposit[]>([]);
  const [err, setErr] = useState('');
  const player = props.role === 'PLAYER';

  async function load() {
    const d = await api<NonNullable<typeof desk>>(`/api/clubs/${props.clubId}/credit`, { token: props.token });
    setDesk(d);
    if (!player) {
      setMembers(await api<MemberRow[]>(`/api/clubs/${props.clubId}/members`, { token: props.token }));
      setDeposits(await api<Deposit[]>(`/api/clubs/${props.clubId}/deposits`, { token: props.token }).catch(() => []));
    }
    setTxns(await api<Txn[]>(`/api/clubs/${props.clubId}/transactions`, { token: props.token }));
  }
  useEffect(() => {
    void load().catch((e: Error) => setErr(e.message));
  }, [props.clubId]);

  const shown = members.filter((m) => {
    if (role === 'All') return true;
    if (role === 'Master') return m.role === 'MASTER';
    if (role === 'SA') return m.role === 'SUPER_AGENT';
    if (role === 'Agent') return m.role === 'AGENT';
    return m.role === 'PLAYER';
  });

  async function move(kind: 'send' | 'claim') {
    if (!picked) return;
    setErr('');
    try {
      await api(`/api/clubs/${props.clubId}/credit/${kind}`, {
        token: props.token,
        body: { userId: picked, amount: Number(amount) },
      });
      setAmount('');
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Transfer failed');
    }
  }

  return (
    <Page title="Counter" onBack={props.onBack} screen="counter">
      <div className="seg">
        {(['Trade', 'Record', 'Request'] as const).map((t) => (
          <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
            {t === 'Record' ? 'Trade Record' : t === 'Request' ? 'Chip Request' : 'Trade'}
          </button>
        ))}
      </div>
      {err && <p className="err">{err}</p>}
      {tab === 'Trade' && desk && (
        <>
          <div className="card" style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span className="muted">Club Balance</span>
            <span>
              {desk.me.creditVisible && <CreditCoin />}{' '}
              <b className="num">{desk.me.creditVisible ? (desk.me.creditUnlimited ? 'Unlimited' : formatCents(desk.me.creditCents)) : formatChips(desk.me.chips)}</b>
            </span>
          </div>
          {!player && (
            <div className="split">
              <div className="card">
                <div className="muted">Total Agent Chips</div>
                <div><CreditCoin /> <b className="num">{formatChips(desk.totalAgentCredit)}</b></div>
              </div>
              <div className="card">
                <div className="muted">Total Member Chips</div>
                <div><RedChip /> <b className="num">{formatChips(desk.totalMemberChips)}</b></div>
              </div>
            </div>
          )}
          {player ? (
            <>
              <p className="muted">Request chips from your agent.</p>
              <input className="field" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="Chip amount" />
              <button
                className="btn send"
                style={{ width: '100%', marginTop: 8 }}
                onClick={() => void api(`/api/clubs/${props.clubId}/deposits`, { token: props.token, body: { amount: Number(amount) } }).then(() => setAmount('')).catch((e: Error) => setErr(e.message))}
              >
                Request
              </button>
            </>
          ) : (
            <>
              <div className="seg">
                {ROLES.map((r) => (
                  <button key={r} className={role === r ? 'on' : ''} onClick={() => setRole(r)}>{r}</button>
                ))}
              </div>
              {shown.map((m) => (
                <button key={m.userId} className={picked === m.userId ? 'member on' : 'member'} onClick={() => setPicked(m.userId)}>
                  <span className="avatar">
                    {m.user.nickname.slice(0, 1)}
                    {roleBadge(m.role) && <i className="badge">{roleBadge(m.role)}</i>}
                  </span>
                  <span style={{ flex: 1 }}>
                    <b>{m.user.nickname}</b>
                    <div className="muted">{roleLabel(m.role)}</div>
                  </span>
                  <span className="num"><RedChip /> {formatChips(m.chips)}</span>
                </button>
              ))}
              <input className="field" inputMode="decimal" placeholder="Chip amount" value={amount} onChange={(e) => setAmount(e.target.value)} />
              <div className="keys">
                {['1','2','3','4','5','6','7','8','9','.','0','←'].map((k) => (
                  <button key={k} onClick={() => setAmount((a) => (k === '←' ? a.slice(0, -1) : a + k))}>{k}</button>
                ))}
              </div>
              <div className="split" style={{ marginTop: 8 }}>
                <button className="btn claim" disabled={!picked || !amount} onClick={() => void move('claim')}>Claim Back</button>
                <button className="btn send" disabled={!picked || !amount} onClick={() => void move('send')}>Send Out</button>
              </div>
            </>
          )}
        </>
      )}
      {tab === 'Record' && txns.map((t) => (
        <div key={t.id} className="card">
          <b>{t.user?.nickname ?? 'Member'}</b>
          <div className="muted">{t.type} · {t.memo ?? ''}</div>
          <div className="num" style={{ color: t.amountCents < 0 ? '#ff8a80' : '#5ec981' }}>{formatChips(t.amount)}</div>
        </div>
      ))}
      {tab === 'Request' && (
        deposits.length === 0
          ? <p className="muted">No pending chip requests.</p>
          : deposits.map((d) => (
            <div key={d.id} className="card">
              <div className="num">{formatChips(d.amount)}</div>
              <div className="split">
                <button className="btn send" onClick={() => void api(`/api/clubs/${props.clubId}/deposits/${d.id}/approve`, { token: props.token, body: {} }).then(load).catch((e: Error) => setErr(e.message))}>Approve</button>
                <button className="btn claim" onClick={() => void api(`/api/clubs/${props.clubId}/deposits/${d.id}/reject`, { token: props.token, body: {} }).then(load)}>Reject</button>
              </div>
            </div>
          ))
      )}
    </Page>
  );
}

export function Members(props: { token: string; clubId: string; viewerRole: string | null; onBack: () => void }) {
  const [rows, setRows] = useState<MemberRow[]>([]);
  const [role, setRole] = useState<(typeof ROLES)[number]>('All');
  const [open, setOpen] = useState<MemberRow | null>(null);
  const [err, setErr] = useState('');

  async function load() {
    setRows(await api<MemberRow[]>(`/api/clubs/${props.clubId}/members`, { token: props.token }));
  }
  useEffect(() => { void load().catch((e: Error) => setErr(e.message)); }, [props.clubId]);

  const tree = useMemo(() => {
    const list = rows.filter((m) => {
      if (role === 'All') return true;
      if (role === 'Master') return m.role === 'MASTER';
      if (role === 'SA') return m.role === 'SUPER_AGENT';
      if (role === 'Agent') return m.role === 'AGENT';
      return m.role === 'PLAYER';
    });
    return list;
  }, [rows, role]);

  return (
    <Page title="Members" onBack={props.onBack} screen="members">
      {err && <p className="err">{err}</p>}
      <div className="seg">
        {ROLES.map((r) => (
          <button key={r} className={role === r ? 'on' : ''} onClick={() => setRole(r)}>{r}</button>
        ))}
      </div>
      {tree.map((m) => (
        <button key={m.userId} className="member" onClick={() => setOpen(m)} style={{ marginLeft: m.referrerId ? 16 : 0 }}>
          <span className="avatar">
            {m.user.nickname.slice(0, 1)}
            {roleBadge(m.role) && <i className="badge">{roleBadge(m.role)}</i>}
          </span>
          <span style={{ flex: 1, textAlign: 'left' }}>
            <b>{m.user.nickname}</b>
            <div className="muted">{roleLabel(m.role)}</div>
          </span>
          {m.creditVisible && (
            <span className="num" style={{ marginRight: 8 }}>
              <CreditCoin /> {m.creditUnlimited ? 'Unlimited' : formatCents(m.creditCents)}
            </span>
          )}
          <span className="num"><RedChip /> {formatChips(m.chips)}</span>
        </button>
      ))}
      {open && (
        <div className="sheet-bg" onClick={() => setOpen(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2>{open.user.nickname}</h2>
            <p className="muted">{roleLabel(open.role)} · share {open.revenueShare}%</p>
            {open.role === 'OWNER' ? (
              <p className="muted">The person who created this club is the owner. That role stays with them.</p>
            ) : props.viewerRole === 'OWNER' || props.viewerRole === 'MASTER' ? (
              <>
                <label className="muted">Assign role</label>
                <select
                  className="field"
                  value={open.role}
                  onChange={(e) => {
                    const newRole = e.target.value;
                    void api(`/api/clubs/${props.clubId}/members/${open.userId}/role`, {
                      method: 'PUT',
                      token: props.token,
                      body: { newRole },
                    })
                      .then(async () => {
                        await load();
                        setOpen((cur) => (cur ? { ...cur, role: newRole } : cur));
                      })
                      .catch((err2: Error) => setErr(err2.message));
                  }}
                >
                  {(props.viewerRole === 'OWNER'
                    ? ['MASTER', 'SUPER_AGENT', 'AGENT', 'PLAYER']
                    : ['SUPER_AGENT', 'AGENT']
                  ).map((r) => (
                    <option key={r} value={r}>{roleLabel(r)}</option>
                  ))}
                </select>
                <p className="muted">Owner assigns Master, Super Agent, or Agent. A Master can assign Super Agent or Agent inside the club.</p>
              </>
            ) : null}
            {(open.role === 'AGENT' || open.role === 'SUPER_AGENT') && (
              <>
                <label className="muted">Set credit</label>
                <input
                  className="field"
                  placeholder="Credit chips"
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return;
                    const value = Number((e.target as HTMLInputElement).value);
                    void api(`/api/clubs/${props.clubId}/credit/grant`, {
                      token: props.token,
                      body: { userId: open.userId, amount: value },
                    }).then(load).catch((err2: Error) => setErr(err2.message));
                  }}
                />
              </>
            )}
            <div className="split" style={{ marginTop: 8 }}>
              <button className="btn claim" onClick={() => void api(`/api/clubs/${props.clubId}/members/${open.userId}/remove`, { token: props.token, body: {} }).then(() => { setOpen(null); return load(); }).catch((e: Error) => setErr(e.message))}>
                Kick
              </button>
              <button className="btn claim" onClick={() => void api(`/api/clubs/${props.clubId}/members/${open.userId}/ban`, { token: props.token, body: { banned: true } }).then(() => setErr('')).catch((e: Error) => setErr(e.message))}>
                Ban
              </button>
            </div>
          </div>
        </div>
      )}
    </Page>
  );
}

export function DataScreen(props: {
  token: string;
  clubId: string;
  userId: string;
  role: string | null;
  onBack: () => void;
}) {
  const [hands, setHands] = useState<{ id: string; handNumber?: number; tableName?: string; startedAt?: string }[]>([]);
  const [stats, setStats] = useState<Record<string, number | string | null> | null>(null);
  const [report, setReport] = useState<Record<string, unknown> | null>(null);
  const [err, setErr] = useState('');
  const staff = props.role && props.role !== 'PLAYER';

  useEffect(() => {
    void (async () => {
      try {
        const page = await api<{ hands: typeof hands }>(`/api/hands/mine?limit=20`, { token: props.token });
        setHands(page.hands ?? []);
        setStats(await api<Record<string, number | string | null>>(`/api/clubs/${props.clubId}/players/${props.userId}/stats`, { token: props.token }));
        if (staff) {
          setReport(await api<Record<string, unknown>>(`/api/clubs/${props.clubId}/analytics`, { token: props.token }).catch(() => null));
        }
      } catch (e) {
        setErr(e instanceof Error ? e.message : 'Could not load data');
      }
    })();
  }, [props.clubId, props.token, props.userId, staff]);

  return (
    <Page title="Club Data" onBack={props.onBack} screen="data">
      {err && <p className="err">{err}</p>}
      <div className="card">
        <div className="muted">Career</div>
        <div className="split">
          <div><div className="muted">Hands</div><b className="num">{stats?.hands ?? 0}</b></div>
          <div><div className="muted">VPIP</div><b className="num">{stats?.vpip ?? 0}</b></div>
          <div><div className="muted">PFR</div><b className="num">{stats?.pfr ?? 0}</b></div>
        </div>
      </div>
      {report && (
        <div className="card">
          <div className="muted">Agent commission</div>
          <div>Net <b className="num">{String((report as { netProfit?: string }).netProfit ?? '0')}</b></div>
          <div className="muted">Gross rake {(report as { grossRakeGenerated?: string }).grossRakeGenerated ?? '0'}</div>
          <div className="muted">Downline {String((report as { downline?: { memberCount?: number } }).downline?.memberCount ?? 0)}</div>
        </div>
      )}
      <h2 style={{ fontSize: 14, fontWeight: 500 }}>Hand history</h2>
      {hands.length === 0 && <p className="muted">There is no game data to display.</p>}
      {hands.map((h) => (
        <div key={h.id} className="card">
          <b>{h.tableName ?? 'Table'}</b>
          <div className="muted">Hand {h.handNumber ?? ''}</div>
        </div>
      ))}
    </Page>
  );
}

export function Admin(props: {
  token: string;
  club: Membership;
  onBack: () => void;
  onRefresh: () => void;
}) {
  const [notice, setNotice] = useState(props.club.notice);
  const [levels, setLevels] = useState<{ level: number; name?: string; maxMembers: number }[]>([]);
  const [guard, setGuard] = useState<{ counts?: { openAlerts: number; highRiskPlayers: number; bannedPlayers: number } } | null>(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [form, setForm] = useState({
    gameType: 'NLH',
    variant: '',
    smallBlind: '1',
    bigBlind: '2',
    maxPlayers: '6',
    buyInMin: '100',
    buyInMax: '400',
    actionTime: '15',
    timeBank: true,
    isBadBeat: false,
    bombPot: false,
    straddle: false,
  });

  useEffect(() => {
    void api<typeof levels>('/api/clubs/levels', { token: props.token }).then(setLevels).catch(() => undefined);
    void api<typeof guard>(`/api/clubs/${props.club.clubId}/guard`, { token: props.token }).then(setGuard).catch(() => undefined);
  }, [props.club.clubId, props.token]);

  async function createTable() {
    setErr('');
    setMsg('');
    try {
      await api<ClubTable>(`/api/clubs/${props.club.clubId}/tables`, {
        token: props.token,
        body: {
          gameType: form.gameType,
          variant: form.variant || undefined,
          smallBlind: Number(form.smallBlind),
          bigBlind: Number(form.bigBlind),
          maxPlayers: Number(form.maxPlayers),
          buyInMin: Number(form.buyInMin),
          buyInMax: Number(form.buyInMax),
          actionTime: Number(form.actionTime),
          timeBank: form.timeBank,
          isBadBeat: form.isBadBeat,
          bombPot: form.bombPot,
          straddle: form.straddle,
          fee: 5,
        },
      });
      setMsg('Table created');
      props.onRefresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not create the table');
    }
  }

  return (
    <Page title="Club Admin" onBack={props.onBack} screen="admin">
      {err && <p className="err">{err}</p>}
      {msg && <p className="muted">{msg}</p>}
      <div className="card">
        <div className="muted">Club level {props.club.level} · cap {props.club.maxMembers}</div>
        <div className="seg">
          {levels.map((l) => (
            <button
              key={l.level}
              className={l.level === props.club.level ? 'on' : ''}
              onClick={() => void api(`/api/clubs/${props.club.clubId}/level`, { method: 'PUT', token: props.token, body: { level: l.level } }).then(props.onRefresh).catch((e: Error) => setErr(e.message))}
            >
              {l.level}
            </button>
          ))}
        </div>
      </div>
      <h2 style={{ fontSize: 14, fontWeight: 500 }}>Notice</h2>
      <textarea className="field" dir="rtl" value={notice} onChange={(e) => setNotice(e.target.value)} />
      <button className="btn send" style={{ width: '100%', margin: '8px 0' }} onClick={() => void api(`/api/clubs/${props.club.clubId}/notice`, { method: 'PUT', token: props.token, body: { notice } }).then(props.onRefresh).catch((e: Error) => setErr(e.message))}>
        Save notice
      </button>
      <h2 style={{ fontSize: 14, fontWeight: 500 }}>Create new table</h2>
      <div className="card">
        <select className="field" value={form.gameType} onChange={(e) => setForm({ ...form, gameType: e.target.value })}>
          <option>NLH</option>
          <option>PLO4</option>
          <option>PLO5</option>
          <option>PLO6</option>
        </select>
        <select className="field" value={form.variant} onChange={(e) => setForm({ ...form, variant: e.target.value })} style={{ marginTop: 8 }}>
          <option value="">Cash</option>
          <option value="AOF">AoF</option>
          <option value="SHORT">6+</option>
          <option value="SNG">SNG</option>
          <option value="MTT">MTT</option>
        </select>
        <div className="split" style={{ marginTop: 8 }}>
          <input className="field" value={form.smallBlind} onChange={(e) => setForm({ ...form, smallBlind: e.target.value })} placeholder="SB" />
          <input className="field" value={form.bigBlind} onChange={(e) => setForm({ ...form, bigBlind: e.target.value })} placeholder="BB" />
        </div>
        <div className="split" style={{ marginTop: 8 }}>
          <input className="field" value={form.buyInMin} onChange={(e) => setForm({ ...form, buyInMin: e.target.value })} placeholder="Min" />
          <input className="field" value={form.buyInMax} onChange={(e) => setForm({ ...form, buyInMax: e.target.value })} placeholder="Max" />
        </div>
        <div className="split" style={{ marginTop: 8 }}>
          <input className="field" value={form.maxPlayers} onChange={(e) => setForm({ ...form, maxPlayers: e.target.value })} placeholder="Seats" />
          <input className="field" value={form.actionTime} onChange={(e) => setForm({ ...form, actionTime: e.target.value })} placeholder="Seconds" />
        </div>
        <label className="muted"><input type="checkbox" checked={form.timeBank} onChange={(e) => setForm({ ...form, timeBank: e.target.checked })} /> Time bank</label>
        <label className="muted"><input type="checkbox" checked={form.isBadBeat} onChange={(e) => setForm({ ...form, isBadBeat: e.target.checked })} /> Bad beat</label>
        <label className="muted"><input type="checkbox" checked={form.bombPot} onChange={(e) => setForm({ ...form, bombPot: e.target.checked })} /> Bomb pot</label>
        <label className="muted"><input type="checkbox" checked={form.straddle} onChange={(e) => setForm({ ...form, straddle: e.target.checked })} /> Straddle</label>
        <button className="btn ghost" style={{ width: '100%', marginTop: 8 }} onClick={() => void createTable()}>Create New Table</button>
      </div>
      <button className="admin-row" onClick={() => void api(`/api/clubs/${props.club.clubId}/settings`, { method: 'PUT', token: props.token, body: { autoAcceptMembers: !props.club.autoAcceptMembers } }).then(props.onRefresh)}>
        Auto accept members {props.club.autoAcceptMembers ? 'On' : 'Off'}
      </button>
      <div className="card">
        <div className="muted">Shark Guard</div>
        <div>Open alerts <b className="num">{guard?.counts?.openAlerts ?? 0}</b></div>
        <div>High risk <b className="num">{guard?.counts?.highRiskPlayers ?? 0}</b></div>
        <div>Banned <b className="num">{guard?.counts?.bannedPlayers ?? 0}</b></div>
      </div>
    </Page>
  );
}
