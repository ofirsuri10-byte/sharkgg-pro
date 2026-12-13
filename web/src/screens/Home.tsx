import { useEffect, useMemo, useState } from 'react';

import { api, type MemberClub, type PublicUser } from '../api';
import { roleLabel } from '../format';

export function Home(props: {
  token: string;
  user: PublicUser;
  clubs: MemberClub[];
  onOpen: (clubId: string) => void;
  onCreate: (name: string) => Promise<void>;
  onLogout: () => void;
}) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ clubId: string; displayId: string; name: string; memberCount: number; tableCount?: number; isMember: boolean } | null>(null);
  const [searchErr, setSearchErr] = useState('');
  const [note, setNote] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [createErr, setCreateErr] = useState('');
  const [meOpen, setMeOpen] = useState(false);
  const [tab, setTab] = useState<'club' | 'live' | 's1' | 's2' | 'final'>('club');

  useEffect(() => {
    const q = query.trim();
    setFound(null);
    setSearchErr('');
    setNote('');
    if (!/^\d{6}$/.test(q)) return;
    const handle = window.setTimeout(() => {
      void api<{ clubId: string; displayId: string; name: string; memberCount: number; tableCount?: number; isMember: boolean }>(
        `/api/clubs/search/${q}`,
        { token: props.token },
      )
        .then(setFound)
        .catch(() => setSearchErr('No club with that ID'));
    }, 250);
    return () => window.clearTimeout(handle);
  }, [query, props.token]);

  const local = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || /^\d{6}$/.test(q)) return props.clubs;
    return props.clubs.filter((c) => c.name.toLowerCase().includes(q) || c.displayId.includes(q));
  }, [props.clubs, query]);

  const slides = props.clubs.length + 1;

  return (
    <div className="hub" data-screen="home">
      <header className="hub-profile">
        <div className="hub-ava">
          <svg viewBox="0 0 44 44" aria-hidden>
            <circle cx="22" cy="22" r="22" fill="#1a1a1a" />
            <circle cx="22" cy="18" r="7" fill="#f0c7a0" />
            <path d="M8 38c2-8 8-12 14-12s12 4 14 12" fill="#f0c7a0" />
          </svg>
          <span className="hub-flag" aria-hidden>
            <svg viewBox="0 0 18 12">
              <rect width="18" height="12" fill="#fff" />
              <rect y="4.2" width="18" height="3.6" fill="#0038b8" />
              <path d="M9 2l.7 2h2.1l-1.7 1.2.6 2L9 6.2 7.3 7.2l.6-2L6.2 4h2.1z" fill="#0038b8" />
            </svg>
          </span>
        </div>
        <div>
          <div className="hub-name">{props.user.nickname}</div>
          <button className="hub-member" type="button">
            Get Membership <i />
          </button>
        </div>
      </header>

      <label className="hub-search">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#8e8e93" strokeWidth="2">
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-3.5-3.5" />
        </svg>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search Club"
          inputMode="text"
        />
      </label>

      {query.trim() && (
        <div className="hub-results">
          {local.map((c) => (
            <button key={c.clubId} className="hub-result" type="button" onClick={() => props.onOpen(c.clubId)}>
              <b>{c.name}</b>
              <span>ID {c.displayId} · {roleLabel(c.role)}</span>
            </button>
          ))}
          {found && !found.isMember && (
            <div className="hub-result static">
              <b>{found.name}</b>
              <span>ID {found.displayId} · {found.memberCount} players</span>
              <button
                className="hub-join"
                type="button"
                onClick={() => {
                  void api(`/api/clubs/${found.clubId}/members/requests`, {
                    token: props.token,
                    body: { message: 'Request to join' },
                  })
                    .then(() => setNote(`Request sent to ${found.name}`))
                    .catch((e: Error) => setSearchErr(e.message));
                }}
              >
                Request to Join
              </button>
            </div>
          )}
          {found?.isMember && (
            <button className="hub-result" type="button" onClick={() => props.onOpen(found.clubId)}>
              <b>{found.name}</b>
              <span>Already a member · ID {found.displayId}</span>
            </button>
          )}
          {searchErr && <p className="hub-note bad">{searchErr}</p>}
          {note && <p className="hub-note">{note}</p>}
        </div>
      )}

      {tab === 'club' ? (
        <>
          <div className="hub-carousel">
            {props.clubs.map((c) => (
              <button key={c.clubId} className="hub-slide club-slide" type="button" onClick={() => props.onOpen(c.clubId)}>
                <div className="club-art">
                  <span className="club-share" aria-hidden>↗</span>
                  <div className="club-art-name">{c.name}</div>
                  <div className="club-art-id">ID {c.displayId}</div>
                  <div className="club-art-meta">
                    {roleLabel(c.role)} · {c.memberCount} players · {c.tableCount ?? 0} tables
                  </div>
                </div>
              </button>
            ))}
            <article className="hub-slide create-slide" id="create-slide">
              <div className="create-art">
                <span className="create-watermark" aria-hidden>♣</span>
                <div className="create-logo">Shark<span>GG</span></div>
                <p>Create a club and run your own poker club</p>
              </div>
              <button className="create-btn" type="button" onClick={() => { setCreateErr(''); setCreateOpen(true); }}>
                Create Club
              </button>
            </article>
          </div>
          <div className="hub-dots" aria-hidden>
            {Array.from({ length: slides }, (_, i) => <i key={i} />)}
            <button type="button" className="hub-plus" onClick={() => setCreateOpen(true)}>+</button>
          </div>
          <div className="hub-promo">
            <div>
              <div className="promo-logo">Shark<span>GG</span></div>
              <div className="promo-sub">is now on Web & Mobile</div>
            </div>
            <div className="promo-preview" aria-hidden>
              <span />
            </div>
          </div>
        </>
      ) : (
        <div className="hub-empty">
          <p>Membership Zone</p>
          <p className="hub-note">This area opens with a membership.</p>
        </div>
      )}

      <nav className="hub-nav">
        <div className="hub-zone">Membership Zone</div>
        <div className="hub-tabs">
          <button type="button" className={tab === 'club' ? 'on' : ''} onClick={() => setTab('club')}><b>♣</b>Club</button>
          <button type="button" onClick={() => setTab('live')}><b>☆</b>Live Event</button>
          <button type="button" onClick={() => setTab('s1')}><b>1</b>Stage 1</button>
          <button type="button" onClick={() => setTab('s2')}><b>2</b>Stage 2</button>
          <button type="button" onClick={() => setTab('final')}><b>F</b>Final Stage</button>
          <button type="button" onClick={() => setMeOpen(true)}><b>○</b>Me</button>
        </div>
      </nav>

      {createOpen && (
        <div className="sheet-bg" onClick={() => setCreateOpen(false)}>
          <form
            className="sheet hub-sheet"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              setCreateErr('');
              void props.onCreate(name).then(() => {
                setName('');
                setCreateOpen(false);
              }).catch((err: Error) => setCreateErr(err.message));
            }}
          >
            <h2>Create Club</h2>
            <input className="hub-field" placeholder="Club name" value={name} onChange={(e) => setName(e.target.value)} />
            {createErr && <p className="hub-note bad">{createErr}</p>}
            <button className="create-btn" type="submit">Create Club</button>
          </form>
        </div>
      )}

      {meOpen && (
        <div className="sheet-bg" onClick={() => setMeOpen(false)}>
          <div className="sheet hub-sheet" onClick={(e) => e.stopPropagation()}>
            <h2>{props.user.nickname}</h2>
            <p className="hub-note">{props.user.email}</p>
            <button className="hub-logout" type="button" onClick={props.onLogout}>Log out</button>
          </div>
        </div>
      )}
    </div>
  );
}
