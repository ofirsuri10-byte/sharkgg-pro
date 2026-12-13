import { useEffect, useMemo, useState } from 'react';

import type { ClubTable, Membership } from '../api';
import { countdown, formatBlinds, formatCents, formatChips } from '../format';
import { ClubLogoView, getClubLogo } from '../clubLogos';
import { Bell, CardsIcon, Chevron, CreditCoin, Logo, People, Pin, RedChip, Share } from '../icons';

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
  me: Membership;
  tables: ClubTable[];
  inbox: number;
  onBell: () => void;
  onSwitch: () => void;
  onOpen: (id: string) => void;
  dock: { key: string; label: string }[];
  onDock: (key: string) => void;
}) {
  const [tab, setTab] = useState<(typeof TABS)[number]>('All');
  const [running, setRunning] = useState(false);
  const [hideFull, setHideFull] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [filterOpen, setFilterOpen] = useState(false);
  const [blind, setBlind] = useState<number | null>(null);
  const [dockOn, setDockOn] = useState(true);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const blinds = useMemo(
    () => [...new Set(props.tables.map((t) => t.bigBlind))].sort((a, b) => a - b),
    [props.tables],
  );
  const rows = props.tables
    .filter((t) => {
      if (!matchesTab(t, tab)) return false;
      if (running && !(t.handRunning || t.seatedCount > 0)) return false;
      if (hideFull && t.seatedCount >= t.maxSeats) return false;
      if (blind != null && t.bigBlind !== blind) return false;
      return true;
    })
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const av = a.variant ? 1 : 0;
      const bv = b.variant ? 1 : 0;
      if (av !== bv) return av - bv;
      const rank = (t: ClubTable) => {
        if (!t.variant && t.gameType === 'NLH' && t.smallBlind === 1) return 0;
        if (!t.variant && t.gameType === 'PLO4') return 1;
        if (!t.variant && t.gameType === 'NLH' && t.smallBlind === 25) return 2;
        return 10 + t.bigBlind;
      };
      return rank(a) - rank(b);
    });

  const credit = props.me.creditVisible
    ? props.me.creditUnlimited
      ? 'Unlimited'
      : formatCents(props.me.creditCents)
    : null;

  return (
    <div className="shell" data-screen="lobby">
      <div className="link-bar" aria-hidden>
        <span className="ok">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#3ddc84" strokeWidth="2.4">
            <circle cx="12" cy="12" r="9" />
            <path d="M8 12.5l2.4 2.4L16.5 9" />
          </svg>
        </span>
        <span className="scan">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#3ddc84" strokeWidth="1.7">
            <circle cx="12" cy="9" r="3" />
            <path d="M6 19c1-3 3-4.5 6-4.5s5 1.5 6 4.5" />
          </svg>
        </span>
      </div>
      <header className="header">
        <button className="icon-btn" aria-label="Account" onClick={props.onSwitch}>
          <Chevron />
        </button>
        <h1>Club</h1>
        <button className="icon-btn" aria-label="Notifications" onClick={props.onBell}>
          <Bell />
        </button>
      </header>

      <div className="club-head">
        <div className="logo">
          {getClubLogo(props.me.clubId) ? <ClubLogoView value={getClubLogo(props.me.clubId)} /> : <Logo />}
        </div>
        <div>
          <div className="club-name">
            {props.me.name}
            <button
              className="icon-btn"
              style={{ width: 22, height: 22 }}
              aria-label="Share club id"
              onClick={() => void navigator.clipboard?.writeText(props.me.displayId)}
            >
              <Share />
            </button>
          </div>
          <div className="club-id">
            <span className="id-pill">ID</span>
            <span className="num" style={{ fontWeight: 400, color: '#8e8e93', fontSize: 'calc(10 * var(--u))' }}>
              {props.me.displayId}
            </span>
          </div>
          <div className="stats">
            <span>
              <People /> <b className="num">{props.me.memberCount.toLocaleString('en-US')}</b> Players
            </span>
            <span>
              <CardsIcon /> <b className="num">{props.me.tableCount.toLocaleString('en-US')}</b> Tables
            </span>
          </div>
        </div>
      </div>

      <div className="level-row">
        <div className="level-pill">
          <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden>
            <path d="M6 1l4 2v3.2c0 2.4-1.7 4-4 4.8-2.3-.8-4-2.4-4-4.8V3z" fill="#6d84d6" />
          </svg>
          Level {props.me.level}
        </div>
        {credit != null && (
          <div className="bal-pill" data-credit>
            <CreditCoin />
            <span className="num">{credit}</span>
          </div>
        )}
        <div className="bal-pill" data-chips>
          <RedChip />
          <span className="num">{formatCents(props.me.chipsCents)}</span>
        </div>
      </div>

      <div className="notice-wrap">
        <div className={collapsed ? 'notice collapsed' : 'notice'}>
          <span className="tag">Notice</span>
          <pre>{props.me.notice || 'Write about the club.'}</pre>
        </div>
        <button className="notice-tab" aria-label={collapsed ? 'Expand notice' : 'Collapse notice'} onClick={() => setCollapsed((v) => !v)}>
          {collapsed ? '▴' : '▾'}
        </button>
      </div>

      <div className="jackpot">
        <div className="bb-art">
          BAD
          <small>BEAT</small>
        </div>
        <div className="bb-amt num">{formatChips(props.me.badBeatJackpot)}</div>
      </div>

      <div className="tabs">
        {TABS.map((name) => (
          <button key={name} className={tab === name ? 'on' : ''} onClick={() => setTab(name)}>
            {name}
          </button>
        ))}
      </div>
      <div className="filters">
        <label>
          <input type="checkbox" checked={running} onChange={(e) => setRunning(e.target.checked)} />
          Running Tables
        </label>
        <label>
          <input type="checkbox" checked={hideFull} onChange={(e) => setHideFull(e.target.checked)} />
          Hide Full Tables
        </label>
        <button className="filter-btn" onClick={() => setFilterOpen(true)}>
          Filter ▾
        </button>
      </div>
      <div className="list">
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
                <div className="title">{titleOf(t)}</div>
                <div className="blinds num">{formatBlinds(t.smallBlind, t.bigBlind)}</div>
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
                <div className="amt num">{formatChips(t.buyInMin)}</div>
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

      {dockOn && (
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
      )}
      {!dockOn && (
        <button
          className="icon-btn"
          style={{
            position: 'fixed',
            right: 16,
            bottom: 22,
            width: 48,
            height: 48,
            borderRadius: 24,
            background: '#14a35c',
            zIndex: 30,
          }}
          aria-label="Open menu"
          onClick={() => setDockOn(true)}
        >
          ▦
        </button>
      )}

      {filterOpen && (
        <div className="sheet-bg" onClick={() => setFilterOpen(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2>Blind level</h2>
            <button className="row-btn" onClick={() => { setBlind(null); setFilterOpen(false); }}>
              All blinds
            </button>
            {blinds.map((bb) => (
              <button
                key={bb}
                className="row-btn"
                onClick={() => {
                  setBlind(bb);
                  setFilterOpen(false);
                }}
              >
                <span className="num">{formatChips(bb / 2)}/{formatChips(bb)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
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
