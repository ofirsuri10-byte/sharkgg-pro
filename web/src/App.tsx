import { useCallback, useEffect, useState, type FormEvent } from 'react';

import {
  api,
  type AuthResult,
  type ClubTable,
  type Deposit,
  type MemberClub,
  type Membership,
  type PublicUser,
} from './api';
import { roleLabel } from './format';
import { Lobby } from './screens/Lobby';
import { Admin, Counter, DataScreen, Inbox, Members } from './screens/Pages';
import { TableRoom } from './screens/TableRoom';

type Screen = 'lobby' | 'table' | 'inbox' | 'members' | 'counter' | 'data' | 'admin';

const TOKEN_KEY = 'sharkgg.token';
const USER_KEY = 'sharkgg.user';

function dockFor(role: string | null): { key: string; label: string }[] {
  if (role === 'OWNER' || role === 'MASTER') {
    return [
      { key: 'inbox', label: 'Inbox' },
      { key: 'members', label: 'Members' },
      { key: 'counter', label: 'Counter' },
      { key: 'data', label: 'Data' },
      { key: 'admin', label: 'Admin' },
    ];
  }
  if (role === 'AGENT' || role === 'SUPER_AGENT') {
    return [
      { key: 'inbox', label: 'Inbox' },
      { key: 'members', label: 'Members' },
      { key: 'counter', label: 'Counter' },
      { key: 'data', label: 'Data' },
    ];
  }
  return [
    { key: 'inbox', label: 'Inbox' },
    { key: 'counter', label: 'Counter' },
    { key: 'data', label: 'Data' },
  ];
}

export function App() {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem(TOKEN_KEY));
  const [user, setUser] = useState<PublicUser | null>(() => {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? (JSON.parse(raw) as PublicUser) : null;
  });
  const [clubs, setClubs] = useState<MemberClub[]>([]);
  const [clubId, setClubId] = useState<string | null>(null);
  const [me, setMe] = useState<Membership | null>(null);
  const [tables, setTables] = useState<ClubTable[]>([]);
  const [screen, setScreen] = useState<Screen>('lobby');
  const [tableId, setTableId] = useState<string | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const [ready, setReady] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('register');
  const [inbox, setInbox] = useState(0);
  const [err, setErr] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [phone, setPhone] = useState('');
  const [nickname, setNickname] = useState('');
  const [clubName, setClubName] = useState('');
  const [joinCode, setJoinCode] = useState('');

  const persist = (auth: AuthResult) => {
    localStorage.setItem(TOKEN_KEY, auth.token);
    localStorage.setItem(USER_KEY, JSON.stringify(auth.user));
    setToken(auth.token);
    setUser(auth.user);
  };

  const boot = useCallback(async (authToken: string, prefer?: string) => {
    const mine = await api<MemberClub[]>('/api/clubs/mine', { token: authToken });
    setClubs(mine);
    const preferred = mine.find((c) => c.clubId === prefer) ?? mine[0];
    if (!preferred) {
      setMe(null);
      setClubId(null);
      setTables([]);
      return;
    }
    setClubId(preferred.clubId);
    const [membership, list] = await Promise.all([
      api<Membership>(`/api/clubs/${preferred.clubId}/me`, { token: authToken }),
      api<ClubTable[]>(`/api/clubs/${preferred.clubId}/tables`, { token: authToken }),
    ]);
    setMe(membership);
    setTables(list);
    if (membership.role && membership.role !== 'PLAYER') {
      const reqs = await api<unknown[]>(`/api/clubs/${preferred.clubId}/members/requests`, { token: authToken }).catch(() => []);
      const deps = await api<Deposit[]>(`/api/clubs/${preferred.clubId}/deposits`, { token: authToken }).catch(() => []);
      setInbox(reqs.length + deps.length);
    } else {
      setInbox(0);
    }
  }, []);

  useEffect(() => {
    let cancel = false;
    (async () => {
      try {
        if (token) await boot(token);
      } catch (e) {
        if (!cancel) setErr(e instanceof Error ? e.message : 'Could not reach SharkGG');
      } finally {
        if (!cancel) setReady(true);
      }
    })();
    return () => {
      cancel = true;
    };
  }, [token, boot]);

  function logout() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    setToken(null);
    setUser(null);
    setMe(null);
    setClubId(null);
    setClubs([]);
    setAccountOpen(false);
    setReady(true);
  }

  async function login(e: FormEvent) {
    e.preventDefault();
    setErr('');
    try {
      const auth = await api<AuthResult>('/api/auth/login', { body: { email, password } });
      persist(auth);
      setAccountOpen(false);
      setReady(false);
      await boot(auth.token);
      setReady(true);
    } catch (err2) {
      setErr(err2 instanceof Error ? err2.message : 'Login failed');
    }
  }

  async function register(e: FormEvent) {
    e.preventDefault();
    setErr('');
    try {
      const auth = await api<AuthResult>('/api/auth/register', {
        body: { email, phoneNumber: phone, nickname, password },
      });
      persist(auth);
      setReady(false);
      await boot(auth.token);
      setReady(true);
    } catch (err2) {
      setErr(err2 instanceof Error ? err2.message : 'Could not create the account');
    }
  }

  async function createClub(e: FormEvent) {
    e.preventDefault();
    if (!token) return;
    setErr('');
    try {
      const created = await api<{ clubId: string }>('/api/clubs', { token, body: { name: clubName } });
      setClubName('');
      setAccountOpen(false);
      setScreen('lobby');
      await boot(token, created.clubId);
    } catch (err2) {
      setErr(err2 instanceof Error ? err2.message : 'Could not create the club');
    }
  }

  async function requestJoin(e: FormEvent) {
    e.preventDefault();
    if (!token) return;
    setErr('');
    try {
      const found = await api<{ clubId: string; name: string }>(`/api/clubs/search/${joinCode.trim()}`, { token });
      await api(`/api/clubs/${found.clubId}/members/requests`, {
        token,
        body: { message: 'Request to join' },
      });
      setJoinCode('');
      setErr(`Request sent to ${found.name}. The owner approves it in Inbox.`);
    } catch (err2) {
      setErr(err2 instanceof Error ? err2.message : 'Could not find that club');
    }
  }

  const open = (key: string) => {
    if (key === 'inbox' || key === 'members' || key === 'counter' || key === 'data' || key === 'admin') {
      setScreen(key);
    }
  };

  const table = tables.find((t) => t.id === tableId) ?? null;

  if (!ready) {
    return (
      <div className="shell page-pad" data-screen="loading">
        <h1 style={{ fontWeight: 500 }}>SharkGG</h1>
        <p className="muted">Opening…</p>
      </div>
    );
  }

  if (!token || !user) {
    return (
      <div className="shell page-pad" data-screen="auth">
        <h1 style={{ fontWeight: 500 }}>SharkGG</h1>
        <p className="muted">Create an account, then open a club. You are that club’s owner.</p>
        <div className="seg">
          <button className={authMode === 'register' ? 'on' : ''} type="button" onClick={() => setAuthMode('register')}>Create account</button>
          <button className={authMode === 'login' ? 'on' : ''} type="button" onClick={() => setAuthMode('login')}>Log in</button>
        </div>
        {authMode === 'register' ? (
          <form onSubmit={(e) => void register(e)}>
            <input className="field" placeholder="Nickname" value={nickname} onChange={(ev) => setNickname(ev.target.value)} />
            <input className="field" style={{ marginTop: 8 }} placeholder="Email" value={email} onChange={(ev) => setEmail(ev.target.value)} />
            <input className="field" style={{ marginTop: 8 }} placeholder="Phone" value={phone} onChange={(ev) => setPhone(ev.target.value)} />
            <input className="field" style={{ marginTop: 8 }} type="password" placeholder="Password" value={password} onChange={(ev) => setPassword(ev.target.value)} />
            <button className="btn send" style={{ width: '100%', marginTop: 8 }} type="submit">Create account</button>
          </form>
        ) : (
          <form onSubmit={(e) => void login(e)}>
            <input className="field" placeholder="Email" value={email} onChange={(ev) => setEmail(ev.target.value)} />
            <input className="field" style={{ marginTop: 8 }} type="password" placeholder="Password" value={password} onChange={(ev) => setPassword(ev.target.value)} />
            <button className="btn send" style={{ width: '100%', marginTop: 8 }} type="submit">Log in</button>
          </form>
        )}
        {err && <p className="err">{err}</p>}
      </div>
    );
  }

  if (!me || !clubId) {
    return (
      <div className="shell page-pad" data-screen="create-club">
        <h1 style={{ fontWeight: 500 }}>Open a club</h1>
        <p className="muted">You become the owner. Later you can make members a Master, Super Agent, or Agent.</p>
        <form onSubmit={(e) => void createClub(e)}>
          <input className="field" placeholder="Club name" value={clubName} onChange={(ev) => setClubName(ev.target.value)} />
          <button className="btn send" style={{ width: '100%', marginTop: 8 }} type="submit">Create club</button>
        </form>
        <form onSubmit={(e) => void requestJoin(e)} style={{ marginTop: 16 }}>
          <p className="muted">Or ask to join with a club ID</p>
          <input className="field" placeholder="6-digit ID" value={joinCode} onChange={(ev) => setJoinCode(ev.target.value)} />
          <button className="btn ghost" style={{ width: '100%', marginTop: 8 }} type="submit">Request to join</button>
        </form>
        <button className="btn claim" style={{ width: '100%', marginTop: 16 }} type="button" onClick={logout}>Log out</button>
        {err && <p className="err">{err}</p>}
      </div>
    );
  }

  return (
    <>
      {screen === 'lobby' && (
        <Lobby
          me={me}
          tables={tables}
          inbox={inbox}
          onBell={() => setScreen('inbox')}
          onSwitch={() => setAccountOpen(true)}
          onOpen={(id) => {
            setTableId(id);
            setScreen('table');
          }}
          dock={dockFor(me.role)}
          onDock={open}
        />
      )}
      {screen === 'table' && table && (
        <TableRoom
          token={token}
          userId={user.id}
          clubId={clubId}
          table={table}
          balanceCents={me.chipsCents}
          onLeave={() => {
            setScreen('lobby');
            void boot(token);
          }}
          onBalance={() => void boot(token)}
        />
      )}
      {screen === 'inbox' && <Inbox token={token} clubId={clubId} role={me.role} onBack={() => setScreen('lobby')} />}
      {screen === 'members' && (
        <Members token={token} clubId={clubId} viewerRole={me.role} onBack={() => setScreen('lobby')} />
      )}
      {screen === 'counter' && <Counter token={token} clubId={clubId} role={me.role} onBack={() => { setScreen('lobby'); void boot(token); }} />}
      {screen === 'data' && (
        <DataScreen token={token} clubId={clubId} userId={user.id} role={me.role} onBack={() => setScreen('lobby')} />
      )}
      {screen === 'admin' && (
        <Admin token={token} club={me} onBack={() => setScreen('lobby')} onRefresh={() => void boot(token)} />
      )}

      {accountOpen && (
        <div className="sheet-bg" onClick={() => setAccountOpen(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()} data-account>
            <h2>{user.nickname}</h2>
            <p className="muted">In this club you are {roleLabel(me.role)}. Creating a club makes you its owner.</p>
            {clubs.map((c) => (
              <button
                key={c.clubId}
                className="row-btn"
                onClick={() => {
                  setAccountOpen(false);
                  setScreen('lobby');
                  void boot(token, c.clubId);
                }}
              >
                <span>{c.name}</span>
                <span className="muted">{roleLabel(c.role)}</span>
              </button>
            ))}
            <form onSubmit={(e) => void createClub(e)}>
              <input className="field" placeholder="New club name" value={clubName} onChange={(ev) => setClubName(ev.target.value)} />
              <button className="btn send" style={{ width: '100%', marginTop: 8 }} type="submit">Create club</button>
            </form>
            {err && <p className="err">{err}</p>}
            <button className="btn claim" style={{ width: '100%', marginTop: 12 }} type="button" onClick={logout}>Log out</button>
          </div>
        </div>
      )}
    </>
  );
}
