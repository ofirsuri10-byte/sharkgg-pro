import { useEffect, useState, type ReactNode } from 'react';

import { api, type Deposit } from '../api';
import { formatChips } from '../format';
import { Chevron } from '../icons';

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
