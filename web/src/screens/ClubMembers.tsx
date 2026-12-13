import { useEffect, useMemo, useState } from 'react';

import { api, type MemberRow } from '../api';
import { roleLabel } from '../format';
import {
  CgxAvatar, CgxHead, CgxSeg, CgxSheet, CgxShell, CgxSort, CgxTabs, ChipC, ChipRed, Empty,
  feeByUser, memberCode, money, useClubHands,
} from './clubKit';

interface Applicant {
  id: string;
  userId: string;
  message: string | null;
  createdAt?: string;
  user?: { nickname: string; avatarUri: string | null };
}

export const MEMBER_ROLES = ['All', 'Manager', 'SA', 'Agent', 'Player'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export function roleMatch(r: string, f: string): boolean {
  if (f === 'All') return true;
  if (f === 'Manager') return r === 'OWNER' || r === 'MASTER';
  if (f === 'SA') return r === 'SUPER_AGENT';
  if (f === 'Agent') return r === 'AGENT';
  return r === 'PLAYER';
}
export function queryMatch(m: MemberRow, q: string): boolean {
  const s = q.trim().toLowerCase();
  if (!s) return true;
  const code = memberCode(m.userId);
  return m.user.nickname.toLowerCase().includes(s) || code.includes(s) || code.replace('-', '').includes(s.replace('-', ''));
}

const TABS = ['Member List', 'Applicants List'] as const;
const SORTS = ['Fee', 'Chips', 'Name'] as const;

export function ClubMembers(props: { token: string; clubId: string; viewerRole: string | null; onBack: () => void }) {
  const [tab, setTab] = useState<(typeof TABS)[number]>('Member List');
  const [rows, setRows] = useState<MemberRow[]>([]);
  const [apps, setApps] = useState<Applicant[]>([]);
  const [q, setQ] = useState('');
  const [role, setRole] = useState<MemberRole>('All');
  const [sort, setSort] = useState<(typeof SORTS)[number]>('Fee');
  const [openId, setOpenId] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [credit, setCredit] = useState('');
  const owner = props.viewerRole === 'OWNER';
  const canManage = owner || props.viewerRole === 'MASTER';
  const { hands } = useClubHands(props.token, props.clubId, true);
  const fees = useMemo(() => feeByUser(hands), [hands]);

  async function load() {
    setRows(await api<MemberRow[]>('/api/clubs/' + props.clubId + '/members', { token: props.token }));
    if (owner) setApps(await api<Applicant[]>('/api/clubs/' + props.clubId + '/members/requests', { token: props.token }).catch(() => []));
  }
  useEffect(() => {
    void load().catch((e: Error) => setErr(e.message));
  }, [props.clubId, props.token]);

  const shown = useMemo(() => {
    const list = rows.filter((m) => roleMatch(m.role, role) && queryMatch(m, q));
    return list.sort((a, b) => {
      if (sort === 'Name') return a.user.nickname.localeCompare(b.user.nickname);
      if (sort === 'Chips') return b.chipsCents - a.chipsCents;
      return (fees[b.userId] ?? 0) - (fees[a.userId] ?? 0);
    });
  }, [rows, role, q, sort, fees]);

  const open = rows.find((r) => r.userId === openId) ?? null;
  const downline = open ? rows.filter((r) => r.referrerId === open.userId) : [];
  const act = (p: Promise<unknown>) => p.then(load).then(() => setErr('')).catch((e: Error) => setErr(e.message));

  return (
    <CgxShell screen="members">
      <CgxHead title="Club Members" onBack={props.onBack} />
      <CgxTabs items={TABS} value={tab} onChange={setTab} badge={{ 'Applicants List': apps.length }} />
      <div className="page-pad cgx-body">
        {err && <p className="err">{err}</p>}
        {tab === 'Member List' ? (
          <>
            <input className="cgx-search" placeholder="Search Member Nickname or ID" value={q} onChange={(e) => setQ(e.target.value)} />
            <CgxSeg items={MEMBER_ROLES} value={role} onChange={setRole} />
            <div className="cgx-sumrow">
              <span className="cgx-total">Total members <b className="tnum">{shown.length}</b></span>
              <CgxSort options={SORTS} value={sort} onChange={setSort} />
            </div>
            {shown.map((m) => (
              <button key={m.userId} className="cgx-card" onClick={() => { setCredit(''); setOpenId(m.userId); }}>
                <div className="cgx-card-top">
                  <CgxAvatar id={m.userId} role={m.role} />
                  <div className="cgx-who">
                    <b>{m.user.nickname}</b>
                    <span>(ID : {memberCode(m.userId)})</span>
                  </div>
                  <i className="cgx-vdiv" />
                  <span className="cgx-val">
                    <ChipRed /> <b className="tnum">{sort === 'Fee' ? money(fees[m.userId] ?? 0) : money(m.chipsCents)}</b>
                  </span>
                </div>
                <div className="cgx-card-bot"><span>Alias <span className="cgx-alias">-</span></span></div>
              </button>
            ))}
            {shown.length === 0 && <Empty>No members found.</Empty>}
          </>
        ) : !owner ? (
          <Empty>Only the club owner can review applicants.</Empty>
        ) : apps.length === 0 ? (
          <Empty>There are no applicants.</Empty>
        ) : (
          apps.map((a) => (
            <div key={a.id} className="cgx-card static">
              <div className="cgx-card-top">
                <CgxAvatar id={a.userId} />
                <div className="cgx-who">
                  <b>{a.user?.nickname ?? 'Player'}</b>
                  <span>(ID : {memberCode(a.userId)})</span>
                </div>
              </div>
              <div className="cgx-card-bot"><span>{a.message || 'Wants to join the club'}</span></div>
              <div className="cgx-pair">
                <button className="cgx-btn claim" onClick={() => void act(api('/api/clubs/' + props.clubId + '/members/requests/' + a.userId, { method: 'DELETE', token: props.token }))}>Reject</button>
                <button className="cgx-btn send" onClick={() => void act(api('/api/clubs/' + props.clubId + '/members/' + a.userId + '/approve', { token: props.token, body: {} }))}>Approve</button>
              </div>
            </div>
          ))
        )}
      </div>

      {open && (
        <CgxSheet title={open.user.nickname} onClose={() => setOpenId(null)}>
          <div className="cgx-md-head">
            <CgxAvatar id={open.userId} role={open.role} size={56} />
            <div className="cgx-who">
              <b>{open.user.nickname}</b>
              <span>(ID : {memberCode(open.userId)}) · {roleLabel(open.role)}</span>
            </div>
          </div>
          <div className="cgx-md-bal">
            {open.creditVisible && <span><ChipC /> <b className="tnum">{open.creditUnlimited ? 'Unlimited' : money(open.creditCents ?? 0)}</b></span>}
            <span><ChipRed /> <b className="tnum">{money(open.chipsCents)}</b></span>
            <span className="cgx-muted">Fee <b className="tnum">{money(fees[open.userId] ?? 0)}</b></span>
          </div>
          {err && <p className="err">{err}</p>}
          {open.role === 'OWNER' ? (
            <p className="cgx-muted">The club creator is the owner. That role stays with them.</p>
          ) : canManage ? (
            <>
              <label className="cgx-label">Member Role</label>
              <select className="cgx-input" value={open.role} onChange={(e) => void act(api('/api/clubs/' + props.clubId + '/members/' + open.userId + '/role', { method: 'PUT', token: props.token, body: { newRole: e.target.value } }))}>
                {(owner ? ['MASTER', 'SUPER_AGENT', 'AGENT', 'PLAYER'] : ['SUPER_AGENT', 'AGENT', 'PLAYER']).map((r) => (
                  <option key={r} value={r}>{roleLabel(r)}</option>
                ))}
              </select>
            </>
          ) : null}
          {owner && (open.role === 'AGENT' || open.role === 'SUPER_AGENT' || open.role === 'MASTER') && (
            <>
              <label className="cgx-label">Revenue share (%) — now {open.revenueShare}%</label>
              <select className="cgx-input" value={String(open.revenueShare)} onChange={(e) => void act(api('/api/clubs/' + props.clubId + '/members/' + open.userId + '/revenue-share', { method: 'PUT', token: props.token, body: { revenueShare: Number(e.target.value) } }))}>
                {[0, 10, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70].concat([open.revenueShare]).filter((v, i, a) => a.indexOf(v) === i).sort((a, b) => a - b).map((v) => <option key={v} value={v}>{v}%</option>)}
              </select>
            </>
          )}
          {canManage && (open.role === 'AGENT' || open.role === 'SUPER_AGENT') && (
            <>
              <label className="cgx-label">Grant agent credit</label>
              <div className="cgx-inline">
                <input className="cgx-input" inputMode="decimal" placeholder="Credit chips" value={credit} onChange={(e) => setCredit(e.target.value)} />
                <button className="cgx-btn send" disabled={!(Number(credit) > 0)} onClick={() => void act(api('/api/clubs/' + props.clubId + '/credit/grant', { token: props.token, body: { userId: open.userId, amount: Number(credit) } })).then(() => setCredit(''))}>Grant</button>
              </div>
            </>
          )}
          {downline.length > 0 && (
            <>
              <label className="cgx-label">Downline ({downline.length})</label>
              {downline.map((d) => (
                <div key={d.userId} className="cgx-mini"><span>{d.user.nickname} <i className="cgx-muted">{roleLabel(d.role)}</i></span><span><ChipRed size={14} /> <b className="tnum">{money(d.chipsCents)}</b></span></div>
              ))}
            </>
          )}
          {owner && open.role !== 'OWNER' && (
            <div className="cgx-pair" style={{ marginTop: 14 }}>
              <button className="cgx-btn claim" onClick={() => { if (confirm('Remove ' + open.user.nickname + ' from the club?')) void act(api('/api/clubs/' + props.clubId + '/members/' + open.userId + '/remove', { token: props.token, body: {} })).then(() => setOpenId(null)); }}>Removal</button>
              <button className="cgx-btn dark" onClick={() => { if (confirm('Ban ' + open.user.nickname + '?')) void act(api('/api/clubs/' + props.clubId + '/members/' + open.userId + '/ban', { token: props.token, body: { banned: true } })); }}>Ban</button>
            </div>
          )}
        </CgxSheet>
      )}
    </CgxShell>
  );
}
