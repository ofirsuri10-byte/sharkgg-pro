import { useEffect, useMemo, useRef, useState } from 'react';

import { api, uploadClubLogo, type ClubTable, type MemberClub, type PublicUser } from '../api';
import { ClubLogoView, getClubLogo, logoBlob, setClubLogo } from '../clubLogos';
import { roleBadge, roleLabel } from '../format';
import { CongratsScreen, CreateClubScreen, type CreatedClub } from './CreateClub';

export function Home(props: {
  token: string;
  user: PublicUser;
  clubs: MemberClub[];
  onOpen: (clubId: string) => void;
  onCreate: (name: string) => Promise<{ clubId: string; displayId: string; name: string }>;
  onLogout: () => void;
}) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ clubId: string; displayId: string; name: string; memberCount: number; tableCount?: number; isMember: boolean } | null>(null);
  const [searchErr, setSearchErr] = useState('');
  const [note, setNote] = useState('');
  const [view, setView] = useState<'hub' | 'create' | 'congrats'>('hub');
  const [created, setCreated] = useState<CreatedClub | null>(null);
  const [active, setActive] = useState(0);
  const carRef = useRef<HTMLDivElement>(null);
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

  // Players sitting at each club's live tables right now (real seats from the tables list).
  const [seated, setSeated] = useState<Record<string, number>>({});
  useEffect(() => {
    let live = true;
    for (const c of props.clubs) {
      void api<ClubTable[]>(`/api/clubs/${c.clubId}/tables`, { token: props.token })
        .then((rows) => {
          const n = rows.reduce((sum, t) => sum + (Number(t.seatedCount) || 0), 0);
          if (live) setSeated((prev) => ({ ...prev, [c.clubId]: n }));
        })
        .catch(() => { /* pill shows "-" until the count is known */ });
    }
    return () => { live = false; };
  }, [props.clubs, props.token]);

  function onCarouselScroll() {
    const el = carRef.current;
    if (!el) return;
    const mid = el.scrollLeft + el.clientWidth / 2;
    let best = 0;
    let bestD = Infinity;
    Array.from(el.children).forEach((node, i) => {
      const c = node as HTMLElement;
      const d = Math.abs(c.offsetLeft + c.offsetWidth / 2 - mid);
      if (d < bestD) { bestD = d; best = i; }
    });
    setActive(best);
  }

  function goCreate() { setView('create'); }

  async function confirmCreate(clubName: string, logo: string, file: Blob | null) {
    const res = await props.onCreate(clubName);
    setClubLogo(res.clubId, logo);
    // Also store it on the server (preset or upload) so every device shows it.
    // The club already exists; a failed logo upload must not undo that.
    try {
      await uploadClubLogo(props.token, res.clubId, await logoBlob(logo, file));
    } catch { /* the local copy is already saved; the owner can retry from the lobby */ }
    setCreated({ ...res, logo });
    setView('congrats');
  }

  if (view === 'create') {
    return <CreateClubScreen onBack={() => setView('hub')} onConfirm={confirmCreate} />;
  }
  if (view === 'congrats' && created) {
    return (
      <CongratsScreen
        club={created}
        master={props.user.nickname}
        onBack={() => setView('hub')}
        onEnter={() => props.onOpen(created.clubId)}
      />
    );
  }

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

      <div className="hub-body">
      {tab === 'club' ? (
        <>
          <div className="hub-carousel" ref={carRef} onScroll={onCarouselScroll}>
            {props.clubs.map((c) => (
              <div key={c.clubId} className="hub-slide club-slide-wrap">
                <ClubCard club={c} seated={seated[c.clubId]} onOpen={() => props.onOpen(c.clubId)} />
              </div>
            ))}
            <article className="hub-slide create-slide" id="create-slide">
              <div className="create-art">
                <span className="create-watermark" aria-hidden>♣</span>
                <span className="create-reflect" aria-hidden>♣</span>
                <div className="create-logo">Shark<span className="g-slash">G</span><span className="g-plain">G</span></div>
                <p>Create a club and run<br />your own poker club</p>
              </div>
              <button className="create-btn" type="button" onClick={goCreate}>
                Create Club
              </button>
            </article>
          </div>
          <div className="hub-dots">
            {props.clubs.map((c, i) => <i key={c.clubId} className={i === active ? 'on' : ''} aria-hidden />)}
            <button
              type="button"
              className={'hub-plus' + (active === props.clubs.length ? ' on' : '')}
              aria-label="Create Club"
              onClick={goCreate}
            >
              <span aria-hidden />
            </button>
          </div>
          <div className="hub-promo">
            <div className="promo-copy">
              <div className="promo-logo">Shark<span className="g-plain">G</span><span className="g-slash">G</span></div>
              <div className="promo-sub">is now on Web & Mobile</div>
              <span className="promo-pill">Web & Mobile</span>
            </div>
            <MiniTable />
          </div>
        </>
      ) : (
        <div className="hub-empty">
          <p>Membership Zone</p>
          <p className="hub-note">This area opens with a membership.</p>
        </div>
      )}

      </div>

      <nav className="hub-nav">
        <button type="button" className={'hub-side' + (tab === 'club' ? ' on' : '')} onClick={() => setTab('club')}>
          <b>♣</b>Club
        </button>
        <div className="hub-tray">
          <div className="hub-tray-bg"><div /></div>
          <div className="hub-zone">Membership Zone</div>
          <div className="hub-tray-tabs">
            <button type="button" className={tab === 'live' ? 'on' : ''} onClick={() => setTab('live')}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"><path d="M12 3.2l2.7 5.6 6.1.8-4.5 4.2 1.1 6-5.4-3-5.4 3 1.1-6L3.2 9.6l6.1-.8z" /></svg>
              Live Event
            </button>
            <button type="button" className={tab === 's1' ? 'on' : ''} onClick={() => setTab('s1')}><span className="stage-pill">1</span>Stage 1</button>
            <button type="button" className={tab === 's2' ? 'on' : ''} onClick={() => setTab('s2')}><span className="stage-pill">2</span>Stage 2</button>
            <button type="button" className={tab === 'final' ? 'on' : ''} onClick={() => setTab('final')}><span className="stage-pill">F</span>Final Stage</button>
          </div>
        </div>
        <button type="button" className="hub-side hub-me" onClick={() => setMeOpen(true)}>
          <span className="refer-badge">Refer a Friend</span>
          <span className="me-ico">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="12" cy="8" r="4" /><path d="M4 21c1-4.4 4.2-6.5 8-6.5s7 2.1 8 6.5" /></svg>
            <i className="me-dot" />
          </span>
          Me
        </button>
      </nav>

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

/** ClubGG home carousel card: square club artwork, role badge + name, ID, players-now / tables pills. */
function ClubCard(props: { club: MemberClub; seated: number | undefined; onOpen: () => void }) {
  const c = props.club;
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [c.logoUri]);
  const badge = roleBadge(c.role);
  const art = c.logoUri && !broken
    ? <img className="club-art-logo" src={c.logoUri} alt="" draggable={false} onError={() => setBroken(true)} />
    : <ClubLogoView value={getClubLogo(c.clubId)} className="club-art-logo" />;
  return (
    <button className="club-slide" type="button" onClick={props.onOpen}>
      <div className="club-art">
        {art}
        <span className="club-share" aria-hidden>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 15V3M8 7l4-4 4 4" />
            <path d="M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7" />
          </svg>
        </span>
      </div>
      <div className="club-title">
        {badge && <i className={'club-role b-' + badge} title={roleLabel(c.role)}>{badge}</i>}
        <span className="club-name">{c.name}</span>
      </div>
      <div className="club-id">(ID : {c.displayId})</div>
      <div className="club-pills">
        <span className="club-pill" data-players title="Players at tables now">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="#8b9096" aria-hidden>
            <circle cx="9" cy="8" r="3.6" />
            <path d="M2.5 19.5c.5-3.6 3.2-5.6 6.5-5.6s6 2 6.5 5.6z" />
            <circle cx="17" cy="9" r="2.8" />
            <path d="M15.6 14.2c3 .2 5.3 1.9 5.9 5.3h-4.4c-.2-2-.7-3.8-1.5-5.3z" />
          </svg>
          <span className="num">{props.seated === undefined ? '-' : props.seated.toLocaleString('en-US')}</span>
        </span>
        <span className="club-pill" data-tables title="Tables">
          <svg width="18" height="16" viewBox="0 0 26 20" aria-hidden>
            <ellipse cx="13" cy="10" rx="12" ry="8.2" fill="#8b9096" />
            <ellipse cx="13" cy="10" rx="8.6" ry="5.2" fill="#f0f1f3" />
            <ellipse cx="13" cy="10" rx="6.8" ry="3.7" fill="#b4b9bf" />
          </svg>
          <span className="num">{(c.tableCount ?? 0).toLocaleString('en-US')}</span>
        </span>
      </div>
    </button>
  );
}

function MiniTable() {
  return (
    <svg className="promo-table" viewBox="0 0 132 84" aria-hidden role="img">
      <defs>
        <linearGradient id="mtBezel" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#3a3f43" />
          <stop offset="1" stopColor="#101213" />
        </linearGradient>
        <radialGradient id="mtFelt" cx="50%" cy="55%" r="65%">
          <stop offset="0" stopColor="#2f7a2a" />
          <stop offset="1" stopColor="#164713" />
        </radialGradient>
      </defs>
      <rect x="1" y="1" width="130" height="82" rx="9" fill="url(#mtBezel)" />
      <rect x="4" y="4" width="124" height="76" rx="7" fill="#15181a" />
      <rect x="4" y="4" width="124" height="9" rx="4" fill="#202427" />
      <circle cx="10" cy="8.5" r="1.4" fill="#7ec8ff" />
      <rect x="95" y="7" width="26" height="3" rx="1.5" fill="#3a3f43" />
      <ellipse cx="66" cy="47" rx="48" ry="29" fill="#2b2f32" />
      <ellipse cx="66" cy="47" rx="44" ry="25.5" fill="url(#mtFelt)" />
      <ellipse cx="66" cy="47" rx="38" ry="21" fill="none" stroke="rgba(255,255,255,.14)" strokeWidth=".6" />
      <rect x="49" y="38" width="7.2" height="10" rx="1" fill="#fff" />
      <rect x="57.6" y="38" width="7.2" height="10" rx="1" fill="#fff" />
      <rect x="66.2" y="38" width="7.2" height="10" rx="1" fill="#fff" />
      <rect x="74.8" y="38" width="7.2" height="10" rx="1" fill="#fff" />
      <text x="52.6" y="45.6" textAnchor="middle" fontSize="6" fontWeight="700" fill="#1a1a1a" fontFamily="Roboto,sans-serif">A</text>
      <text x="61.2" y="45.6" textAnchor="middle" fontSize="6" fontWeight="700" fill="#c8102e" fontFamily="Roboto,sans-serif">K</text>
      <text x="69.8" y="45.6" textAnchor="middle" fontSize="6" fontWeight="700" fill="#1a1a1a" fontFamily="Roboto,sans-serif">7</text>
      <text x="78.4" y="45.6" textAnchor="middle" fontSize="6" fontWeight="700" fill="#c8102e" fontFamily="Roboto,sans-serif">Q</text>
      <rect x="55" y="54" width="22" height="4.6" rx="2.3" fill="rgba(0,0,0,.38)" />
      {[[66, 17], [30, 30], [102, 30], [28, 62], [104, 62], [66, 77]].map(([x, y], i) => (
        <g key={i}>
          <circle cx={x} cy={y} r="5.4" fill="#e8e8e8" />
          <circle cx={x} cy={y} r="4.2" fill={['#e8944d', '#5aa0e8', '#9b6fd6', '#d65a6a', '#4cc08a', '#e8c04d'][i]} />
          <rect x={(x as number) - 7} y={(y as number) + 5} width="14" height="4.2" rx="1.6" fill="#24282b" />
          <rect x={(x as number) - 4.5} y={(y as number) + 6.2} width="9" height="1.6" rx=".8" fill="#4fc3f7" />
        </g>
      ))}
    </svg>
  );
}
