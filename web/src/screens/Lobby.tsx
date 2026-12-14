import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { api, type ClubLevel, type ClubTable, type Membership } from '../api';
import { countdown, formatBlinds, formatCents } from '../format';
import { ClubLogoView, getClubLogo } from '../clubLogos';
import { Pin } from '../icons';
import { CgxSheet, ChipC, ChipRed, NoticeSheet } from './clubKit';

const TABS = ['All', 'NLH', 'PLO', 'AoF', '6+', 'SNG', 'MTT'] as const;

function ribbonClass(t: ClubTable): string {
  if (t.variant === 'SNG' || t.variant === 'MTT' || t.variant === 'AOF') return 'tourney';
  if (t.gameType.startsWith('PLO')) return 'plo';
  return 'nlh';
}
function ribbonText(t: ClubTable): string {
  if (t.variant === 'AOF') return 'AOF';
  if (t.variant === 'SHORT') return '6+';
  if (t.variant === 'SNG') return 'SNG';
  if (t.variant === 'MTT') return 'MTT';
  if (t.gameType === 'NLH') return 'NLH';
  return 'PLO';
}
function titleOf(t: ClubTable): string {
  if (t.title) return t.title;
  if (t.variant === 'AOF') return 'AOF';
  if (t.variant === 'SHORT') return '6+ SHORT';
  if (t.variant === 'SNG') return 'SNG';
  if (t.variant === 'MTT') return 'MTT';
  if (t.gameType === 'NLH') return 'HOLDEM';
  if (t.gameType === 'PLO4') return 'OMAHA';
  if (t.gameType === 'PLO5') return 'PLO5';
  return 'PLO6';
}
function matchesTab(t: ClubTable, tab: (typeof TABS)[number]): boolean {
  if (tab === 'All') return true;
  if (tab === 'NLH') return t.gameType === 'NLH' && !t.variant;
  if (tab === 'PLO') return t.gameType.startsWith('PLO') && !t.variant;
  if (tab === 'AoF') return t.variant === 'AOF';
  if (tab === '6+') return t.variant === 'SHORT';
  if (tab === 'SNG') return t.variant === 'SNG';
  return t.variant === 'MTT';
}

export function Lobby(props: {
  token: string;
  me: Membership;
  tables: ClubTable[];
  inbox: number;
  onBell: () => void;
  onSwitch: () => void;
  onOpen: (id: string) => void;
  dock: { key: string; label: string }[];
  onDock: (key: string) => void;
  onCreateTable: () => void;
  onEditLogo: () => void;
  onRefresh: () => void;
}) {
  const { me } = props;
  const [tab, setTab] = useState<(typeof TABS)[number]>('All');
  const [running, setRunning] = useState(false);
  const [hideFull, setHideFull] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [filterOpen, setFilterOpen] = useState(false);
  const [blind, setBlind] = useState<string | null>(null);
  const [size, setSize] = useState<number | null>(null);
  const [dockOn, setDockOn] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [levels, setLevels] = useState<ClubLevel[]>([]);
  const [logoBroken, setLogoBroken] = useState(false);
  const [toast, setToast] = useState('');
  const toastTimer = useRef<number>(0);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  useEffect(() => {
    let cancel = false;
    void api<ClubLevel[]>('/api/clubs/levels', { token: props.token })
      .then((l) => { if (!cancel) setLevels(l); })
      .catch(() => undefined);
    return () => { cancel = true; };
  }, [props.token]);
  useEffect(() => setLogoBroken(false), [me.logoUri]);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  const isOwner = me.role === 'OWNER';
  const isStaff = me.role === 'OWNER' || me.role === 'MASTER';
  const levelInfo = levels.find((l) => l.level === me.level);
  const levelText = (levelInfo ? levelInfo.monthlyPriceCents === 0 : me.level === 1) ? 'Free Level' : 'Level ' + me.level;

  /** Distinct blind levels (cents), as real "SB/BB" pairs. */
  const blinds = useMemo(() => {
    const byKey = new Map<string, { sb: number; bb: number }>();
    for (const t of props.tables) byKey.set(`${t.smallBlindCents}/${t.bigBlindCents}`, { sb: t.smallBlindCents, bb: t.bigBlindCents });
    return [...byKey.entries()].sort((a, b) => a[1].bb - b[1].bb || a[1].sb - b[1].sb);
  }, [props.tables]);
  const sizes = useMemo(
    () => [...new Set(props.tables.map((t) => t.maxSeats))].sort((a, b) => a - b),
    [props.tables],
  );
  const rows = props.tables
    .filter((t) => {
      if (!matchesTab(t, tab)) return false;
      if (running && !(t.handRunning || t.seatedCount > 0)) return false;
      if (hideFull && t.seatedCount >= t.maxSeats) return false;
      if (blind != null && `${t.smallBlindCents}/${t.bigBlindCents}` !== blind) return false;
      if (size != null && t.maxSeats !== size) return false;
      return true;
    })
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const av = a.variant ? 1 : 0;
      const bv = b.variant ? 1 : 0;
      if (av !== bv) return av - bv;
      const rank = (t: ClubTable) => {
        if (!t.variant && t.gameType === 'NLH' && t.smallBlindCents === 100) return 0;
        if (!t.variant && t.gameType === 'PLO4') return 1;
        if (!t.variant && t.gameType === 'NLH' && t.smallBlindCents === 2500) return 2;
        return 10 + t.bigBlindCents / 100;
      };
      return rank(a) - rank(b);
    });

  const credit = me.creditVisible
    ? me.creditUnlimited
      ? 'Unlimited'
      : formatCents(me.creditCents)
    : null;

  function flash(text: string) {
    setToast(text);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 1600);
  }
  async function share() {
    const ok = await copyText(me.displayId);
    flash(ok ? 'Copied' : 'Club ID: ' + me.displayId);
  }

  const localLogo = getClubLogo(me.clubId);
  let logo: ReactNode;
  if (me.logoUri && !logoBroken) {
    logo = <img src={me.logoUri} alt="" draggable={false} onError={() => setLogoBroken(true)} />;
  } else if (localLogo) {
    logo = <ClubLogoView value={localLogo} />;
  } else {
    logo = <span className="lb-emblem" aria-hidden>♣</span>;
  }

  return (
    <div className="shell" data-screen="lobby">
      <header className="lb-head">
        <button className="lb-hbtn" aria-label="Back" onClick={props.onSwitch}>
          <svg width="12" height="20" viewBox="0 0 12 20" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10 2L2 10l8 8" />
          </svg>
        </button>
        <h1>Club</h1>
        <button className="lb-hbtn" aria-label="Notifications" onClick={props.onBell}>
          <BellSolid />
          {props.inbox > 0 && <i className="lb-dot" />}
        </button>
      </header>

      <section className="lb-info">
        <div className="lb-logo-col">
          <div className="lb-logo">
            {logo}
            {isOwner && (
              <button className="lb-pen lb-pen-logo" aria-label="Edit club logo" onClick={props.onEditLogo}>
                <Pencil />
              </button>
            )}
          </div>
          <div className="lb-level">
            <LevelHex />
            <span>{levelText}</span>
          </div>
        </div>
        <div className="lb-meta">
          <div className="lb-row1">
            <span className="lb-name" dir="auto">{me.name}</span>
            <button className="lb-share" aria-label="Share club ID" onClick={() => void share()}>
              <ShareNodes />
            </button>
          </div>
          <div className="lb-id">
            <span className="lb-idpill">ID</span>
            <span className="num">{me.displayId}</span>
          </div>
          <div className="lb-counts">
            <span><b className="num">{me.memberCount.toLocaleString('en-US')}</b> Players</span>
            <span><b className="num">{me.tableCount.toLocaleString('en-US')}</b> Tables</span>
          </div>
          {/* ClubGG: two equal-width pills, icon at the left, value right-aligned. */}
          <div className="lb-pills">
            {credit != null && (
              <div className="lb-pill lb-credit" data-credit>
                <ChipC size={18} />
                <span className="num">{credit}</span>
              </div>
            )}
            <div className="lb-pill lb-bal" data-chips>
              <ChipRed size={18} />
              <span className="num">{formatCents(me.chipsCents)}</span>
            </div>
          </div>
        </div>
      </section>

      <section className="lb-notice">
        <div className="lb-notice-row">
          <span className="lb-notice-label">Notice</span>
          {isOwner && (
            <button className="lb-pen" aria-label="Edit notice" onClick={() => setNoticeOpen(true)}>
              <Pencil />
            </button>
          )}
        </div>
        <div className={'lb-notice-box' + (expanded ? ' open' : '') + (me.notice ? '' : ' empty')} dir="auto">
          {me.notice || 'Write about the club.'}
        </div>
        <button className="lb-notice-tab" aria-label={expanded ? 'Collapse notice' : 'Expand notice'} onClick={() => setExpanded((v) => !v)}>
          <svg width="10" height="6" viewBox="0 0 10 6" aria-hidden style={expanded ? { transform: 'rotate(180deg)' } : undefined}>
            <path d="M0 0h10L5 6z" fill="#fff" />
          </svg>
        </button>
      </section>

      <nav className="lb-tabs">
        {TABS.map((name) => (
          <button key={name} className={tab === name ? 'on' : ''} onClick={() => setTab(name)}>
            <span>{name}</span>
          </button>
        ))}
      </nav>
      <div className="lb-filters">
        <label className="lb-check">
          <input type="checkbox" checked={running} onChange={(e) => setRunning(e.target.checked)} />
          <i aria-hidden />
          Running Tables
        </label>
        <label className="lb-check">
          <input type="checkbox" checked={hideFull} onChange={(e) => setHideFull(e.target.checked)} />
          <i aria-hidden />
          Hide Full Tables
        </label>
        <button className={'lb-filter' + (blind != null || size != null ? ' active' : '')} onClick={() => setFilterOpen(true)}>
          <Funnel />
          Filter
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#a0a3a8" strokeWidth="2.6" strokeLinecap="round" aria-hidden>
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
      </div>
      <div className="list">
        {isStaff && (
          <button className="lb-create" onClick={props.onCreateTable}>
            Create New Table
          </button>
        )}
        {rows.map((t) => {
          const pct = t.maxSeats ? t.seatedCount / t.maxSeats : 0;
          const c = 2 * Math.PI * 18;
          return (
            <button key={t.id} className="tcard" onClick={() => props.onOpen(t.id)}>
              {t.pinned && <Pin />}
              <div className={`ribbon ${ribbonClass(t)}`}>
                <span>{ribbonText(t)}</span>
              </div>
              <div className="ring">
                <svg viewBox="0 0 42 42">
                  <circle cx="21" cy="21" r="18" fill="none" stroke="#3a3a3c" strokeWidth="4" />
                  <circle
                    cx="21"
                    cy="21"
                    r="18"
                    fill="none"
                    stroke="#5ec981"
                    strokeWidth="4"
                    strokeLinecap="round"
                    strokeDasharray={`${c * pct} ${c}`}
                  />
                </svg>
                <b className="num">
                  {t.seatedCount}/{t.maxSeats}
                </b>
              </div>
              <div className="tmeta">
                <div className="title">
                  {titleOf(t)}
                  {t.isPrivate && (
                    <svg className="lock" width="11" height="12" viewBox="0 0 12 14" aria-label="Private game" role="img">
                      <rect x="1" y="6" width="10" height="7.5" rx="1.5" fill="#c9ccd1" />
                      <path d="M3.3 6V4.3a2.7 2.7 0 0 1 5.4 0V6" fill="none" stroke="#c9ccd1" strokeWidth="1.6" />
                    </svg>
                  )}
                </div>
                <div className="blinds num">{formatBlinds(t.smallBlindCents, t.bigBlindCents)}</div>
                <div className="timer">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#9a9a9e" strokeWidth="1.8">
                    <circle cx="12" cy="13" r="7" />
                    <path d="M12 10v4l2 1M9 4h6" />
                  </svg>
                  {countdown(t.sessionEndsAt, now)}
                </div>
              </div>
              <div className="tbuy">
                <div className="lbl">Buy-in</div>
                <div className="amt num">{formatCents(t.buyInMinCents)}</div>
                <div className="badges">
                  {t.minVpip != null && <span className="vpip">VPIP {t.minVpip}%</span>}
                  {t.timeBank && (
                    <span className="clock" aria-label="Time bank">
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2">
                        <circle cx="12" cy="13" r="7" />
                        <path d="M12 10v4l2 1" />
                      </svg>
                    </span>
                  )}
                  {t.isBadBeat && (
                    <span className="bb-mini">
                      BAD
                      <br />
                      BEAT
                    </span>
                  )}
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {dockOn ? (
        <nav className="dock" data-dock>
          {props.dock.map((item) => (
            <button key={item.key} onClick={() => props.onDock(item.key)}>
              {item.key === 'inbox' && props.inbox > 0 && <i className="dot" />}
              <DockGlyph name={item.key} />
              {item.label}
            </button>
          ))}
          <button className="x" aria-label="Close menu" onClick={() => setDockOn(false)}>
            ×
          </button>
        </nav>
      ) : (
        <button className="lb-fab" aria-label="Open menu" onClick={() => setDockOn(true)}>
          <span />
          <span />
          <span />
        </button>
      )}

      {toast && <div className="lb-toast" role="status">{toast}</div>}

      {noticeOpen && (
        <NoticeSheet
          token={props.token}
          clubId={me.clubId}
          title="Notice"
          initial={me.notice}
          onClose={() => setNoticeOpen(false)}
          onSaved={props.onRefresh}
        />
      )}

      {filterOpen && (
        <CgxSheet title="Filter" onClose={() => setFilterOpen(false)}>
          <div className="lb-fsec">Blinds</div>
          <div className="lb-opts">
            <button className={'lb-opt' + (blind == null ? ' on' : '')} onClick={() => setBlind(null)}>All</button>
            {blinds.map(([key, { sb, bb }]) => (
              <button key={key} className={'lb-opt num' + (blind === key ? ' on' : '')} onClick={() => setBlind(key)}>
                {formatBlinds(sb, bb)}
              </button>
            ))}
          </div>
          <div className="lb-fsec">Table Size</div>
          <div className="lb-opts">
            <button className={'lb-opt' + (size == null ? ' on' : '')} onClick={() => setSize(null)}>All</button>
            {sizes.map((n) => (
              <button key={n} className={'lb-opt num' + (size === n ? ' on' : '')} onClick={() => setSize(n)}>
                {n}
              </button>
            ))}
          </div>
          <button className="cgx-big send" onClick={() => setFilterOpen(false)}>Confirm</button>
        </CgxSheet>
      )}
    </div>
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function BellSolid() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="#fff" aria-hidden>
      <path d="M12 2.5a1.4 1.4 0 011.4 1.4v.6A6.3 6.3 0 0118.3 11v4.2l1.8 2.2a.9.9 0 01-.7 1.5H4.6a.9.9 0 01-.7-1.5l1.8-2.2V11a6.3 6.3 0 014.9-6.5v-.6A1.4 1.4 0 0112 2.5zM9.4 20h5.2a2.6 2.6 0 01-5.2 0z" />
    </svg>
  );
}

function Pencil() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="#fff" aria-hidden>
      <path d="M3 17.3V21h3.7L17.8 9.9l-3.7-3.7L3 17.3zM20.7 7c.4-.4.4-1 0-1.4l-2.3-2.3c-.4-.4-1-.4-1.4 0l-1.8 1.8 3.7 3.7L20.7 7z" />
    </svg>
  );
}

function ShareNodes() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="#8e9299" aria-hidden>
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4" stroke="#8e9299" strokeWidth="1.8" />
    </svg>
  );
}

function LevelHex() {
  return (
    <svg className="lb-hex" width="16" height="18" viewBox="0 0 22 24" aria-hidden>
      <defs>
        <linearGradient id="lbHexG" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f4f6f8" />
          <stop offset="0.5" stopColor="#b9c0c8" />
          <stop offset="1" stopColor="#7d8690" />
        </linearGradient>
      </defs>
      <path d="M11 1l9.5 5.5v11L11 23 1.5 17.5v-11z" fill="url(#lbHexG)" stroke="#5e6670" strokeWidth="1" />
      <path d="M11 6l5.2 3v6L11 18l-5.2-3V9z" fill="#8f98a2" stroke="#eef1f4" strokeWidth=".8" />
    </svg>
  );
}

function Funnel() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="#a0a3a8" aria-hidden>
      <path d="M3 4h18l-7 8.5V19l-4 2v-8.5z" />
    </svg>
  );
}

function DockGlyph({ name }: { name: string }) {
  const common = { width: 18, height: 18, fill: 'none', stroke: '#fff', strokeWidth: 1.7 };
  if (name === 'inbox') {
    return (
      <svg {...common} viewBox="0 0 24 24">
        <rect x="4" y="5" width="16" height="14" rx="2" />
        <path d="M4 13h4l2 2h4l2-2h4" />
      </svg>
    );
  }
  if (name === 'members') {
    return (
      <svg {...common} viewBox="0 0 24 24">
        <circle cx="9" cy="9" r="3" />
        <circle cx="16" cy="10" r="2.2" />
        <path d="M3.5 19c.7-3 3-4.5 5.5-4.5s4.8 1.5 5.5 4.5M14 14.6c1.8.2 3.2 1.2 4 3.4" />
      </svg>
    );
  }
  if (name === 'counter') {
    return (
      <svg {...common} viewBox="0 0 24 24">
        <circle cx="12" cy="12" r="8" />
        <path d="M12 8v8M9.5 10.5c.6-1 3.4-1 4 1s-3.2 1.6-2.6 2.8 3.6.8 4.2-.2" />
      </svg>
    );
  }
  if (name === 'data') {
    return (
      <svg {...common} viewBox="0 0 24 24">
        <path d="M5 19V10M10 19V6M15 19v-7M20 19V8" />
      </svg>
    );
  }
  return (
    <svg {...common} viewBox="0 0 24 24">
      <circle cx="12" cy="9" r="3" />
      <path d="M6 19c.8-3 2.8-4.5 6-4.5s5.2 1.5 6 4.5" />
      <circle cx="18" cy="7" r="2" />
    </svg>
  );
}
