import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';

import {
  api,
  uploadClubLogo,
  type AuthResult,
  type ClubTable,
  type Deposit,
  type MemberClub,
  type Membership,
  type PublicUser,
  normalizeTable,
} from './api';
import { roleLabel } from './format';
import { Home } from './screens/Home';
import { Lobby } from './screens/Lobby';
import { ClubAdmin } from './screens/ClubAdmin';
import { ClubCounter } from './screens/ClubCounter';
import { ClubData } from './screens/ClubData';
import { ClubMembers } from './screens/ClubMembers';
import { EditLogoScreen } from './screens/CreateClub';
import { CreateTableScreen } from './screens/CreateTable';
import { getClubLogo, logoBlob, setClubLogo } from './clubLogos';
import { Inbox } from './screens/Pages';
import { TableRoom } from './screens/TableRoom';

type Screen = 'lobby' | 'table' | 'inbox' | 'members' | 'counter' | 'data' | 'admin' | 'create-table' | 'edit-logo';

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
  const authGen = useRef(0);

  const persist = (auth: AuthResult) => {
    localStorage.setItem(TOKEN_KEY, auth.token);
    localStorage.setItem(USER_KEY, JSON.stringify(auth.user));
    setToken(auth.token);
    setUser(auth.user);
  };

  const loadClubs = useCallback(async (authToken: string) => {
    const mine = await api<MemberClub[]>('/api/clubs/mine', { token: authToken });
    setClubs(mine);
    return mine;
  }, []);

  const boot = useCallback(async (authToken: string, prefer: string) => {
    await loadClubs(authToken);
    setClubId(prefer);
    const [membership, list] = await Promise.all([
      api<Membership>(`/api/clubs/${prefer}/me`, { token: authToken }),
      api<ClubTable[]>(`/api/clubs/${prefer}/tables`, { token: authToken }),
    ]);
    setMe(membership);
    setTables(list.map(normalizeTable));
    if (membership.role && membership.role !== 'PLAYER') {
      const reqs = await api<unknown[]>(`/api/clubs/${prefer}/members/requests`, { token: authToken }).catch(() => []);
      const deps = await api<Deposit[]>(`/api/clubs/${prefer}/deposits`, { token: authToken }).catch(() => []);
      setInbox(reqs.length + deps.length);
    } else {
      setInbox(0);
    }
  }, [loadClubs]);

  useEffect(() => {
    let cancel = false;
    (async () => {
      try {
        if (token) await loadClubs(token);
      } catch (e) {
        if (!cancel) setErr(e instanceof Error ? e.message : 'Could not reach SharkGG');
      } finally {
        if (!cancel) setReady(true);
      }
    })();
    return () => {
      cancel = true;
    };
  }, [token, loadClubs]);

  function logout() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    setToken(null);
    setUser(null);
    setMe(null);
    setClubId(null);
    setClubs([]);
    setAccountOpen(false);
    setErr('');
    setReady(true);
  }

  async function login(e: FormEvent) {
    e.preventDefault();
    const gen = ++authGen.current;
    setErr('');
    try {
      const auth = await api<AuthResult>('/api/auth/login', { body: { email, password } });
      persist(auth);
      setAccountOpen(false);
      setReady(false);
      setErr('');
      await loadClubs(auth.token);
      setClubId(null);
      setMe(null);
      setReady(true);
    } catch (err2) {
      if (gen === authGen.current) setErr(err2 instanceof Error ? err2.message : 'Login failed');
    }
  }

  async function register(e: FormEvent) {
    e.preventDefault();
    const gen = ++authGen.current;
    setErr('');
    try {
      const auth = await api<AuthResult>('/api/auth/register', {
        body: { email, phoneNumber: phone, nickname, password },
      });
      persist(auth);
      setReady(false);
      setErr('');
      await loadClubs(auth.token);
      setClubId(null);
      setMe(null);
      setReady(true);
    } catch (err2) {
      if (gen === authGen.current) setErr(err2 instanceof Error ? err2.message : 'Could not create the account');
    }
  }

  async function createClub(name: string) {
    if (!token) return;
    setErr('');
    const created = await api<{ clubId: string }>('/api/clubs', { token, body: { name } });
    setClubName('');
    setAccountOpen(false);
    await loadClubs(token);
    setClubId(null);
    setMe(null);
    void created;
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
          <button className={authMode === 'register' ? 'on' : ''} type="button" onClick={() => { authGen.current += 1; setErr(''); setAuthMode('register'); }}>Create account</button>
          <button className={authMode === 'login' ? 'on' : ''} type="button" onClick={() => { authGen.current += 1; setErr(''); setAuthMode('login'); }}>Log in</button>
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
      <Home
        token={token}
        user={user}
        clubs={clubs}
        onOpen={(id) => {
          setErr('');
          void boot(token, id);
        }}
        onCreate={async (clubTitle) => {
          setErr('');
          const made = await api<{ clubId: string; displayId: string; name: string }>('/api/clubs', { token, body: { name: clubTitle } });
          await loadClubs(token);
          return made;
        }}
        onLogout={logout}
      />
    );
  }

  return (
    <>
      {screen === 'lobby' && (
        <Lobby
          token={token}
          me={me}
          tables={tables}
          inbox={inbox}
          onBell={() => setScreen('inbox')}
          onSwitch={() => { setClubId(null); setMe(null); setErr(''); }}
          onOpen={(id) => {
            setTableId(id);
            setScreen('table');
          }}
          dock={dockFor(me.role)}
          onDock={open}
          onCreateTable={() => setScreen('create-table')}
          onEditLogo={() => setScreen('edit-logo')}
          onRefresh={() => void boot(token, clubId)}
        />
      )}
      {screen === 'create-table' && (
        <CreateTableScreen
          token={token}
          clubId={clubId}
          onBack={() => setScreen('lobby')}
          onCreated={() => {
            setScreen('lobby');
            void boot(token, clubId);
          }}
        />
      )}
      {screen === 'edit-logo' && (
        <EditLogoScreen
          current={getClubLogo(clubId)}
          onBack={() => setScreen('lobby')}
          onConfirm={async (logo, file) => {
            await uploadClubLogo(token, clubId, await logoBlob(logo, file));
            setClubLogo(clubId, logo);
            await boot(token, clubId);
            setScreen('lobby');
          }}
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
            void boot(token, clubId);
          }}
          onBalance={() => void boot(token, clubId)}
        />
      )}
      {screen === 'inbox' && <Inbox token={token} clubId={clubId} role={me.role} onBack={() => setScreen('lobby')} />}
      {screen === 'members' && (
        <ClubMembers token={token} clubId={clubId} viewerRole={me.role} onBack={() => { setScreen('lobby'); void boot(token, clubId); }} />
      )}
      {screen === 'counter' && <ClubCounter token={token} clubId={clubId} role={me.role} onBack={() => { setScreen('lobby'); void boot(token, clubId); }} />}
      {screen === 'data' && (
        <ClubData token={token} clubId={clubId} role={me.role} onBack={() => setScreen('lobby')} />
      )}
      {screen === 'admin' && (
        <ClubAdmin token={token} club={me} userId={user.id} onBack={() => setScreen('lobby')} onRefresh={() => void boot(token, clubId)} onOpenData={() => setScreen('data')} onCreateTable={() => setScreen('create-table')} />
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
            <form onSubmit={(e) => { e.preventDefault(); void createClub(clubName); }}>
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
