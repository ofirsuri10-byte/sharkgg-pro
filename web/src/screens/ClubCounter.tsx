import { useEffect, useMemo, useState } from 'react';

import { api, type Deposit, type MemberRow, type Txn } from '../api';
import { formatChips, roleBadge, roleLabel } from '../format';
import {
  AmountSheet, CgxAvatar, CgxHead, CgxSeg, CgxShell, CgxSort, CgxTabs, ChipC, ChipRed, Empty,
  memberCode, money, uplineOf,
} from './clubKit';
import { queryMatch, roleMatch } from './ClubMembers';

interface Desk {
  me: { creditUnlimited: boolean; creditCents: number | null; creditVisible: boolean; chips: number; chipsCents?: number };
  totalAgentCredit: number;
  totalMemberChips: number;
}

const TABS = ['Trade', 'Send Ticket', 'Trade Record', 'Chip Request'] as const;
const ROLES = ['All', 'Agent', 'Player'] as const;
const SORTS = ['Chip balance', 'Name'] as const;

function txLabel(t: string): string {
  return t.toLowerCase().split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

export function ClubCounter(props: { token: string; clubId: string; role: string | null; onBack: () => void }) {
  const [tab, setTab] = useState<(typeof TABS)[number]>('Trade');
  const [role, setRole] = useState<(typeof ROLES)[number]>('All');
  const [sort, setSort] = useState<(typeof SORTS)[number]>('Chip balance');
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<MemberRow[]>([]);
  const [desk, setDesk] = useState<Desk | null>(null);
  const [sel, setSel] = useState<string[]>([]);
  const [txns, setTxns] = useState<Txn[]>([]);
  const [deposits, setDeposits] = useState<Deposit[]>([]);
  const [mine, setMine] = useState<Deposit[]>([]);
  const [sheet, setSheet] = useState<null | 'send' | 'claim' | 'request' | 'grant'>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const player = props.role === 'PLAYER' || !props.role;
  const owner = props.role === 'OWNER';
  const base = '/api/clubs/' + props.clubId;

  async function load() {
    setDesk(await api<Desk>(base + '/credit', { token: props.token }));
    const jobs: Promise<unknown>[] = [
      api<Txn[]>(base + '/transactions', { token: props.token }).then(setTxns).catch(() => undefined),
      api<Deposit[]>(base + '/deposits/mine', { token: props.token }).then(setMine).catch(() => undefined),
    ];
    if (!player) {
      jobs.push(api<MemberRow[]>(base + '/members', { token: props.token }).then(setRows));
      jobs.push(api<Deposit[]>(base + '/deposits', { token: props.token }).then(setDeposits).catch(() => undefined));
    }
    await Promise.all(jobs);
  }
  useEffect(() => {
    void load().catch((e: Error) => setErr(e.message));
  }, [props.clubId, props.token]);

  const shown = useMemo(() => {
    const list = rows.filter((m) => {
      if (role === 'Agent') return m.role === 'AGENT' || m.role === 'SUPER_AGENT' || m.role === 'MASTER';
      return roleMatch(m.role, role) && queryMatch(m, q);
    }).filter((m) => queryMatch(m, q));
    return list.sort((a, b) => (sort === 'Name' ? a.user.nickname.localeCompare(b.user.nickname) : b.chipsCents - a.chipsCents));
  }, [rows, role, q, sort]);

  const picked = rows.filter((r) => sel.includes(r.userId));
  const toggle = (id: string) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const agents = rows.filter((r) => r.role === 'AGENT' || r.role === 'SUPER_AGENT' || r.role === 'MASTER');

  async function run(kind: 'send' | 'claim' | 'request' | 'grant', amount: number) {
    setBusy(true);
    setErr('');
    setMsg('');
    try {
      if (kind === 'request') {
        await api(base + '/deposits', { token: props.token, body: { amount } });
        setMsg('Chip request sent.');
      } else {
        for (const m of picked) {
          const path = kind === 'grant' ? '/credit/grant' : '/credit/' + kind;
          await api(base + path, { token: props.token, body: { userId: m.userId, amount } });
        }
        setMsg((kind === 'send' ? 'Sent ' : kind === 'claim' ? 'Claimed back ' : 'Granted ') + formatChips(amount) + ' × ' + picked.length);
        setSel([]);
      }
      setSheet(null);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Transfer failed');
    } finally {
      setBusy(false);
    }
  }

  const balance = desk
    ? desk.me.creditUnlimited ? 'Unlimited' : desk.me.creditVisible ? money(desk.me.creditCents ?? 0) : formatChips(desk.me.chips)
    : '—';
  const hasFoot = tab === 'Trade';

  return (
    <CgxShell screen="counter">
      <CgxHead title="Counter" onBack={props.onBack} />
      <CgxTabs items={TABS} value={tab} onChange={setTab} badge={{ 'Chip Request': deposits.length }} />
      <div className={'page-pad cgx-body' + (hasFoot ? ' has-foot' : '')}>
        {err && <p className="err">{err}</p>}
        {msg && <p className="cgx-ok">{msg}</p>}
        {tab === 'Trade' && (
          <>
            <div className="cgx-bal">
              <div className="cgx-bal-top">
                <span className="cgx-muted">{owner ? 'Club Credit' : player ? 'My Balance' : 'Agent Balance'}</span>
                <span className="cgx-bal-v">
                  {player ? <ChipRed /> : <ChipC />} <b className="tnum">{player ? formatChips(desk?.me.chips ?? 0) : balance}</b>
                  {owner && (
                    <button className="cgx-plus" aria-label="Grant credit" onClick={() => { setSel(sel.filter((id) => agents.some((a) => a.userId === id))); setSheet('grant'); }}>+</button>
                  )}
                </span>
              </div>
              {!player && (
                <div className="cgx-bal-row">
                  <div><span className="cgx-muted">My chips</span><b className="tnum"><ChipRed /> {formatChips(desk?.me.chips ?? 0)}</b></div>
                  <i />
                  <div><span className="cgx-muted">Total Member Chips</span><b className="tnum"><ChipRed /> {formatChips(desk?.totalMemberChips ?? 0)}</b></div>
                </div>
              )}
            </div>
            {player ? (
              <Empty>Tap “Request Chips” to ask your agent for chips.</Empty>
            ) : (
              <>
                <CgxSeg items={ROLES} value={role} onChange={setRole} />
                <div className="cgx-grid2">
                  <input className="cgx-search" placeholder="Search Member" value={q} onChange={(e) => setQ(e.target.value)} />
                  <CgxSort options={SORTS} value={sort} onChange={setSort} />
                </div>
                {shown.map((m) => {
                  const up = uplineOf(m, rows);
                  const on = sel.includes(m.userId);
                  return (
                    <button key={m.userId} className={'cgx-card' + (on ? ' sel' : '')} onClick={() => toggle(m.userId)} aria-pressed={on}>
                      <i className={'cgx-check' + (on ? ' on' : '')}>{on ? '✓' : ''}</i>
                      <div className="cgx-card-top">
                        <CgxAvatar id={m.userId} role={m.role} size={44} />
                        <div className="cgx-who">
                          <b>{m.user.nickname}</b>
                          <span>(ID : {memberCode(m.userId)})</span>
                        </div>
                        <i className="cgx-vdiv" />
                        <span className="cgx-val"><ChipRed /> <b className="tnum">{money(m.chipsCents)}</b></span>
                      </div>
                      <div className="cgx-card-bot">
                        <span className="cgx-up">
                          {up && <><i className="cgx-pill">{roleBadge(up.role) === 'C' ? 'Owner' : roleBadge(up.role) ?? roleLabel(up.role)}</i> {up.user.nickname}</>}
                        </span>
                        <span>Alias</span>
                      </div>
                    </button>
                  );
                })}
                {shown.length === 0 && <Empty>No members found.</Empty>}
              </>
            )}
          </>
        )}
        {tab === 'Send Ticket' && <Empty>There are no tickets to send.</Empty>}
        {tab === 'Trade Record' && (
          txns.length === 0 ? <Empty>There is no trade record.</Empty> : txns.map((t) => (
            <div key={t.id} className="cgx-rec">
              <div>
                <b>{t.user?.nickname ?? 'Member'}</b>
                <span className="cgx-muted">{txLabel(t.type)}{t.actor?.nickname ? ' · by ' + t.actor.nickname : ''}</span>
                <span className="cgx-muted">{new Date(t.createdAt).toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' })}</span>
              </div>
              <span className={'cgx-val ' + (t.amountCents < 0 ? 'neg' : 'pos')}><ChipRed /> <b className="tnum">{t.amountCents > 0 ? '+' : ''}{money(t.amountCents)}</b></span>
            </div>
          ))
        )}
        {tab === 'Chip Request' && (
          player ? (
            mine.length === 0 ? <Empty>There are no chip requests.</Empty> : mine.map((d) => (
              <div key={d.id} className="cgx-rec"><div><b>Chip request</b><span className="cgx-muted">{d.status}</span></div><span className="cgx-val"><ChipRed /> <b className="tnum">{formatChips(d.amount)}</b></span></div>
            ))
          ) : deposits.length === 0 ? <Empty>There are no pending chip requests.</Empty> : deposits.map((d) => (
            <div key={d.id} className="cgx-card static">
              <div className="cgx-card-top">
                <CgxAvatar id={d.userId ?? d.id} size={44} />
                <div className="cgx-who"><b>{d.user?.nickname ?? 'Member'}</b><span>{new Date(d.createdAt).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' })}</span></div>
                <i className="cgx-vdiv" />
                <span className="cgx-val"><ChipRed /> <b className="tnum">{formatChips(d.amount)}</b></span>
              </div>
              <div className="cgx-pair">
                <button className="cgx-btn claim" onClick={() => void api(base + '/deposits/' + d.id + '/reject', { token: props.token, body: {} }).then(load).catch((e: Error) => setErr(e.message))}>Reject</button>
                <button className="cgx-btn send" onClick={() => void api(base + '/deposits/' + d.id + '/approve', { token: props.token, body: {} }).then(load).catch((e: Error) => setErr(e.message))}>Approve</button>
              </div>
            </div>
          ))
        )}
      </div>
      {hasFoot && (
        player ? (
          <footer className="cgx-foot one">
            <button className="cgx-foot-btn send on" onClick={() => setSheet('request')}>Request Chips</button>
          </footer>
        ) : (
          <footer className="cgx-foot" data-actions>
            <button className={'cgx-foot-btn claim' + (sel.length ? ' on' : '')} disabled={!sel.length} onClick={() => setSheet('claim')}>Claim Back</button>
            <button className={'cgx-foot-btn send' + (sel.length ? ' on' : '')} disabled={!sel.length} onClick={() => setSheet('send')}>Send Out</button>
          </footer>
        )
      )}
      {sheet === 'grant' && (
        <AmountSheet
          title="Grant Credit"
          tone="send"
          targets={picked.length ? 'To: ' + picked.map((p) => p.user.nickname).join(', ') : 'Select agents in the list first (Agent filter).'}
          available={<>Available: <ChipC size={14} /> Unlimited</>}
          busy={busy || picked.length === 0}
          onClose={() => setSheet(null)}
          onConfirm={(n) => void run('grant', n)}
        />
      )}
      {(sheet === 'send' || sheet === 'claim' || sheet === 'request') && (
        <AmountSheet
          title={sheet === 'send' ? 'Send Out' : sheet === 'claim' ? 'Claim Back' : 'Request Chips'}
          tone={sheet === 'claim' ? 'claim' : 'send'}
          targets={sheet === 'request' ? 'From your agent' : (sheet === 'send' ? 'To: ' : 'From: ') + picked.map((p) => p.user.nickname).join(', ')}
          available={sheet === 'send' ? <>Available Chips: <ChipC size={14} /> {balance}</> : sheet === 'claim' ? <>Total chip amount: <ChipRed size={14} /> {money(picked.reduce((s, p) => s + p.chipsCents, 0))}</> : <>Your chips: <ChipRed size={14} /> {formatChips(desk?.me.chips ?? 0)}</>}
          busy={busy}
          onClose={() => setSheet(null)}
          onConfirm={(n) => void run(sheet, n)}
        />
      )}
    </CgxShell>
  );
}
