import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';

import { api, type ClubTable } from '../api';
import { formatCents } from '../format';
import { CgxHead, CgxSheet, CgxShell, CgxTabs } from './clubKit';

/**
 * ClubGG "Create New Table" settings form (Sprint 03, NLH ring game core).
 *
 * Money is integer cents end to end: blinds, buy-in, ante and cap are built
 * from the big blind in cents with integer math only, the fee is basis points
 * (300 = 3%), and nothing is ever rounded — an option that would need a
 * fraction of a cent (e.g. 0.5 BB at 0.02/0.05) is simply not offered.
 *
 * Controls the engine doesn't play yet (Squid Game, Cucurucho, All-In or Fold,
 * Bomb Pot, Double board, Game Length, Auto Extension, Time Bank) are drawn
 * exactly like ClubGG but disabled with a "Soon" label, and never sent.
 *
 * Sprint 04 adds the PLO Game Variant (4/5/6 Cards) + Hi-Lo, and the
 * collapsible Advanced Options and Table Policies. Only what the server really
 * does is switchable: Pin to the Top, Private Game, Mandatory VPIP and the IP /
 * Chatting restrictions. The rest is shown "Soon" and sent as off (the server
 * refuses them switched on).
 */

export type FormGame = 'NLH' | 'PLO';

const GAME_LABEL: Record<FormGame, { text: string; cls: string }> = {
  NLH: { text: 'NLH', cls: 'nlh' },
  PLO: { text: 'PLO', cls: 'plo' },
};

/* ------------------------------ option data ------------------------------ */

type Tier = 'Micro' | 'Low' | 'Medium' | 'High';
const TIERS: Tier[] = ['Micro', 'Low', 'Medium', 'High'];
/** [small blind, big blind] in cents. */
const LADDERS: Record<Tier, [number, number][]> = {
  Micro: [[1, 2], [2, 5], [5, 10], [10, 20]],
  Low: [[25, 50], [50, 100], [100, 200]],
  Medium: [[200, 400], [300, 600], [500, 1000]],
  High: [[1000, 2000], [2500, 5000], [5000, 10000]],
};
/** Buy-in steps, in big blinds. */
const BUY_IN_BB = [20, 40, 50, 100, 200, 300, 400, 500];
/** Fee options in basis points: 0% … 10% in 0.5% steps. */
const FEE_BPS = Array.from({ length: 21 }, (_, i) => i * 50);
/** Ante / cap options in HALF big blinds (1 = 0.5 BB). 0 = None / No Cap. */
const ANTE_HALF_BB = [0, 1, 2, 4, 6, 8, 10];
const CAP_HALF_BB = [0, 1, 2, 4, 6, 8, 10];
type PloCards = 4 | 5 | 6;
const PLO_CARDS: PloCards[] = [4, 5, 6];
/**
 * Seat counts the server allows per game (`allowedMaxPlayersFor`): one deck
 * can't deal PLO 5 Cards to 9 players, and PLO 6 Cards is 5-max.
 */
const SEATS_BY_GAME: Record<'NLH' | 'PLO4' | 'PLO5' | 'PLO6', number[]> = {
  NLH: [6, 9],
  PLO4: [6, 9],
  PLO5: [6],
  PLO6: [5],
};
/** Mandatory VPIP choices, percent. */
const VPIP_OPTIONS = [10, 15, 20, 25, 30, 35, 40, 45, 50];
type Restriction = 'IP' | 'GPS' | 'DEVICE' | 'CHATTING';
const RESTRICTION_TILES: { key: Restriction; label: string; soon?: boolean }[] = [
  { key: 'IP', label: 'IP' },
  { key: 'GPS', label: 'GPS', soon: true },
  { key: 'DEVICE', label: 'Device', soon: true },
  { key: 'CHATTING', label: 'Chatting' },
];
/** Explanations behind the blue info icons. */
const INFO: Record<string, { title: string; text: string }> = {
  bbj: { title: 'Bad Beat Jackpot', text: 'A strong hand that loses at showdown wins a share of the club jackpot. Coming soon.' },
  straddle: { title: 'Straddle', text: 'The player left of the big blind may post a blind raise of 2 BB before the cards are dealt. Coming soon.' },
  ev: { title: 'EV Cashout', text: 'When all-in, players can cash out their equity instead of running the board. Coming soon.' },
  recurring: { title: 'Recurring Table', text: 'The table is opened again automatically on a schedule. Coming soon.' },
  calltime: { title: 'CallTime', text: 'After the chosen time at the table, a player must leave and cash out. Coming soon.' },
  rathole: { title: 'No Rathole', text: 'A player who leaves with chips must bring back at least the same amount if they return within the chosen hours. Coming soon.' },
  ntns: { title: 'No Turn No Show', text: 'If a hand ends before the turn, the winner cannot show their cards. Coming soon.' },
};
const ACTION_TIMES = [13, 15, 18, 20, 25];
const GAME_LENGTH_HOURS = ['0.5', '1', '1.5', '2', '3', '4', '5', '6', '8', '10', '12', '18', '24'];

/** Cents for `half` half-big-blinds, or null when it isn't a whole cent (never rounded). */
function halfBbCents(bbCents: number, half: number): number | null {
  const doubled = bbCents * half;
  return doubled % 2 === 0 ? doubled / 2 : null;
}
function halfBbLabel(half: number): string {
  return half % 2 === 0 ? `${half / 2} BB` : `${(half - 1) / 2 === 0 ? '0' : (half - 1) / 2}.5 BB`;
}
/** 300 → "3%", 250 → "2.5%", 0 → "0%". Display only, integer math. */
export function feeLabel(bps: number): string {
  const whole = Math.floor(bps / 100);
  const frac = bps % 100;
  if (frac === 0) return `${whole}%`;
  return `${whole}.${String(frac).padStart(2, '0').replace(/0$/, '')}%`;
}
/** Blinds/amounts in cents → "0.01", "2". Display only. */
const amt = (cents: number) => formatCents(cents);

/* -------------------------------- screen -------------------------------- */

export function CreateTableForm(props: {
  token: string;
  clubId: string;
  game: FormGame;
  onBack: () => void;
  onCreated: () => void;
}) {
  const [tab, setTab] = useState<'Ring Game' | 'SNG' | 'Tournament'>('Ring Game');
  const [title, setTitle] = useState('');
  const [tier, setTier] = useState<Tier>('Micro');
  const [level, setLevel] = useState(0);
  const [anteHalf, setAnteHalf] = useState(0);
  const [buyLo, setBuyLo] = useState(0); // index into BUY_IN_BB (20 BB)
  const [buyHi, setBuyHi] = useState(3); // 100 BB
  const [feeBps, setFeeBps] = useState(300);
  const [capHalf, setCapHalf] = useState(0);
  const [seats, setSeats] = useState(6);
  const [ploCards, setPloCards] = useState<PloCards>(4);
  const [pinned, setPinned] = useState(false);
  const [isPrivate, setIsPrivate] = useState(false);
  const [vpip, setVpip] = useState<number | null>(null);
  const [restrictions, setRestrictions] = useState<Restriction[]>([]);
  const [info, setInfo] = useState<string | null>(null);
  const [autoStart, setAutoStart] = useState(2);
  const [actionTime, setActionTime] = useState(15);
  const [sheet, setSheet] = useState<null | 'fee' | 'cap' | 'modes'>(null);
  const [open, setOpen] = useState<{ adv: boolean; pol: boolean }>({ adv: false, pol: false });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [toast, setToast] = useState('');
  const toastTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  const ladder = LADDERS[tier];
  const [sbCents, bbCents] = ladder[Math.min(level, ladder.length - 1)]!;
  const anteOptions = ANTE_HALF_BB.filter((h) => halfBbCents(bbCents, h) !== null);
  const capOptions = CAP_HALF_BB.filter((h) => halfBbCents(bbCents, h) !== null);
  const anteCents = halfBbCents(bbCents, anteHalf) ?? 0;
  const capCents = halfBbCents(bbCents, capHalf) ?? 0;
  const buyInMinCents = BUY_IN_BB[buyLo]! * bbCents;
  const buyInMaxCents = BUY_IN_BB[buyHi]! * bbCents;
  const gameType = props.game === 'PLO' ? (`PLO${ploCards}` as const) : 'NLH';
  const seatOptions = SEATS_BY_GAME[gameType];

  // A blind change can make a 0.5 BB ante/cap a fraction of a cent: step it
  // down to the nearest whole-cent option instead of rounding money.
  useEffect(() => {
    if (halfBbCents(bbCents, anteHalf) === null) setAnteHalf(anteOptions.filter((h) => h < anteHalf).pop() ?? 0);
    if (halfBbCents(bbCents, capHalf) === null) setCapHalf(capOptions.filter((h) => h < capHalf).pop() ?? 0);
  }, [bbCents]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (autoStart > seats) setAutoStart(seats);
  }, [seats, autoStart]);
  /** Pick 4 / 5 / 6 Cards and clamp Table Size to that game's seat rule in the same update. */
  function pickPloCards(n: PloCards) {
    const options = SEATS_BY_GAME[`PLO${n}`];
    setPloCards(n);
    if (!options.includes(seats)) setSeats(options.filter((x) => x <= seats).pop() ?? options[0]!);
  }

  function flash(text: string) {
    setToast(text);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 1600);
  }

  async function create() {
    if (busy) return;
    setErr('');
    setBusy(true);
    try {
      await api<ClubTable>('/api/clubs/' + props.clubId + '/tables', {
        token: props.token,
        body: {
          gameType,
          title: title.trim(),
          smallBlindCents: sbCents,
          bigBlindCents: bbCents,
          anteCents,
          buyInMinCents,
          buyInMaxCents,
          feeBps,
          feeCapCents: capCents,
          maxPlayers: seats,
          autoStartPlayers: autoStart,
          actionTime,
          gameMode: 'REGULAR',
          boards: 1,
          // Advanced Options
          pinned,
          isPrivate,
          isBadBeat: false,
          straddle: false,
          runItMultiTime: false,
          insurance: false,
          evCashout: false,
          recurring: false,
          hiLo: false,
          // Table Policies
          minVpip: vpip,
          callTimeMinutes: null,
          noRatholeHours: null,
          noTurnNoShow: false,
          buyInAuth: false,
          restrictions,
        },
      });
      props.onCreated();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not create the table');
      setBusy(false);
    }
  }

  const g = GAME_LABEL[props.game];
  return (
    <CgxShell screen="create-form">
      <CgxHead
        title={<>Create New Table - <span className={'ctf-game ' + g.cls}>{g.text}</span></>}
        onBack={props.onBack}
      />
      <CgxTabs items={['Ring Game', 'SNG', 'Tournament'] as const} value={tab} onChange={setTab} />

      {tab !== 'Ring Game' ? (
        <div className="page-pad cgx-body ctf-body">
          <div className="cgx-empty">Coming soon</div>
        </div>
      ) : (
        <div className="page-pad cgx-body ctf-body">
          {err && <p className="err">{err}</p>}

          {/* 1. Title */}
          <section className="ctf-plain">
            <label className="ctf-label" htmlFor="ctf-title">Title</label>
            <input
              id="ctf-title"
              className="ctf-input"
              placeholder="Enter table name"
              maxLength={30}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </section>

          {props.game === 'PLO' && (
            <>
              {/* PLO: Game Variant */}
              <section className="ctf-plain">
                <div className="ctf-label">Game Variant</div>
                <div className="ctf-grid3">
                  {PLO_CARDS.map((n) => (
                    <Tile key={n} on={ploCards === n} onClick={() => pickPloCards(n)}>{n} Cards</Tile>
                  ))}
                </div>
              </section>

              {/* PLO: Hi-Lo (engine split pots pending) */}
              <section className="ctf-hilo">
                <span className="ctf-label">Hi-Lo<Soon /></span>
                <Toggle label="Hi-Lo" on={false} soon onSoon={() => flash('Hi-Lo coming soon')} />
              </section>
            </>
          )}

          {/* 2. Game Mode */}
          <section className="ctf-plain">
            <div className="ctf-label">
              Game Mode
              <button className="ctf-info" aria-label="About game modes" onClick={() => setSheet('modes')}>i</button>
            </div>
            <div className="ctf-grid3">
              <Tile on>Regular</Tile>
              <Tile soon>All-In or Fold</Tile>
              <Tile soon>Bomb Pot</Tile>
              <Tile soon>Squid Game</Tile>
              <Tile soon green tag="NEW">Cucurucho</Tile>
            </div>
          </section>

          {/* 3. Boards */}
          <Card>
            <div className="ctf-title">Boards</div>
            <div className="ctf-sub">All Hands</div>
            <div className="ctf-row2">
              <Tile on>Single</Tile>
              <Tile soon>Double</Tile>
            </div>
          </Card>

          {/* 4. Blinds */}
          <Card>
            <div className="ctf-title">Blinds <em className="tnum">{amt(sbCents)} / {amt(bbCents)}</em></div>
            <div className="ctf-row4">
              {TIERS.map((t) => (
                <Tile key={t} on={tier === t} onClick={() => { setTier(t); setLevel(0); }}>{t}</Tile>
              ))}
            </div>
            <StepSlider
              label="Blinds"
              count={ladder.length}
              index={level}
              onChange={setLevel}
              valueText={`${amt(sbCents)} / ${amt(bbCents)}`}
            />
          </Card>

          {/* 5. Ante */}
          <Card row>
            <span className="ctf-rowlabel">Ante</span>
            <Stepper
              label="Ante"
              value={anteHalf === 0 ? 'None' : halfBbLabel(anteHalf)}
              canDown={anteOptions.indexOf(anteHalf) > 0}
              canUp={anteOptions.indexOf(anteHalf) < anteOptions.length - 1}
              onDown={() => setAnteHalf(anteOptions[anteOptions.indexOf(anteHalf) - 1]!)}
              onUp={() => setAnteHalf(anteOptions[anteOptions.indexOf(anteHalf) + 1]!)}
            />
          </Card>

          {/* 6. Buy-in */}
          <Card>
            <div className="ctf-title">
              Buy-in{' '}
              <em className="tnum">
                {BUY_IN_BB[buyLo]} BB / {BUY_IN_BB[buyHi]} BB ({amt(buyInMinCents)} ~ {amt(buyInMaxCents)})
              </em>
            </div>
            <RangeSlider count={BUY_IN_BB.length} lo={buyLo} hi={buyHi} onChange={(lo, hi) => { setBuyLo(lo); setBuyHi(hi); }} />
          </Card>

          {/* 7. Fee (Cap) */}
          <Card>
            <div className="ctf-title">Fee (Cap)</div>
            <div className="ctf-row2 ctf-subs">
              <span className="ctf-sub">Fee</span>
              <span className="ctf-sub">Cap</span>
            </div>
            <div className="ctf-row2">
              <Dropdown value={feeLabel(feeBps)} onClick={() => setSheet('fee')} />
              <Dropdown value={capHalf === 0 ? 'No Cap' : halfBbLabel(capHalf)} onClick={() => setSheet('cap')} />
            </div>
          </Card>

          {/* 8. Table Size */}
          <Card row>
            <span className="ctf-rowlabel">Table Size</span>
            <Stepper
              label="Table Size"
              value={`${seats} Max Tables`}
              canDown={seatOptions.indexOf(seats) > 0}
              canUp={seatOptions.indexOf(seats) < seatOptions.length - 1}
              onDown={() => setSeats(seatOptions[seatOptions.indexOf(seats) - 1]!)}
              onUp={() => setSeats(seatOptions[seatOptions.indexOf(seats) + 1]!)}
            />
          </Card>

          {/* 9. Auto Start */}
          <Card row>
            <span className="ctf-rowlabel">Auto Start</span>
            <Stepper
              label="Auto Start"
              value={`${autoStart} Players`}
              canDown={autoStart > 2}
              canUp={autoStart < seats}
              onDown={() => setAutoStart(autoStart - 1)}
              onUp={() => setAutoStart(autoStart + 1)}
            />
          </Card>

          {/* 10. Game Length (engine support pending) */}
          <Card soon>
            <div className="ctf-title">Game Length <em className="tnum">12 Hour(s)</em><Soon /></div>
            <StepSlider label="Game Length" count={GAME_LENGTH_HOURS.length} index={10} onChange={() => undefined} valueText="12 Hour(s)" disabled />
          </Card>

          {/* 11. Auto Extension (engine support pending) */}
          <Card row soon>
            <span className="ctf-rowlabel">Auto Extension<Soon /></span>
            <Stepper label="Auto Extension" value="Off" canDown={false} canUp={false} onDown={() => undefined} onUp={() => undefined} />
          </Card>

          {/* 12. Action Time */}
          <Card>
            <div className="ctf-title">Action Time</div>
            <div className="ctf-row5">
              {ACTION_TIMES.map((s) => (
                <Tile key={s} on={actionTime === s} onClick={() => setActionTime(s)}>{s} Sec</Tile>
              ))}
            </div>
          </Card>

          {/* 13. Time Bank (engine support pending: shown off) */}
          <Card soon>
            <div className="ctf-toggle-row">
              <span className="ctf-rowlabel">Time Bank<Soon /></span>
              <span className="ctf-toggle" role="switch" aria-checked="false" aria-disabled="true" aria-label="Time Bank" />
            </div>
          </Card>

          {/* 14. Advanced Options + Table Policies (collapsible) */}
          <div className="ctf-sections">
            <div className="ctf-divider" />
            <button className="ctf-collapse" aria-expanded={open.adv} onClick={() => setOpen({ ...open, adv: !open.adv })}>
              <Caret open={open.adv} /> Advanced Options
            </button>
            <Collapsible open={open.adv}>
              <ToggleCard label="Bad Beat Jackpot" info={() => setInfo('bbj')} soon onSoon={flash} />
              <ToggleCard label="Straddle" info={() => setInfo('straddle')} soon onSoon={flash} />
              <ToggleCard label="Run it Multi Time" soon onSoon={flash} />
              <ToggleCard label="All-in Insurance" soon onSoon={flash} />
              <ToggleCard label="EV Cashout" info={() => setInfo('ev')} soon onSoon={flash} />
              <ToggleCard label="Pin to the Top" on={pinned} onChange={setPinned} />
              <ToggleCard label="Private Game" on={isPrivate} onChange={setIsPrivate} />
              <ToggleCard label="Recurring Table" info={() => setInfo('recurring')} soon onSoon={flash} />
            </Collapsible>

            <div className="ctf-divider" />
            <button className="ctf-collapse" aria-expanded={open.pol} onClick={() => setOpen({ ...open, pol: !open.pol })}>
              <Caret open={open.pol} /> Table Policies
            </button>
            <Collapsible open={open.pol}>
              <ToggleCard label="Mandatory VPIP" on={vpip !== null} onChange={(v) => setVpip(v ? 20 : null)}>
                {vpip !== null && (
                  <div className="ctf-tcard-sub">
                    <span className="ctf-sub">Minimum VPIP</span>
                    <Stepper
                      label="Mandatory VPIP"
                      value={`${vpip}%`}
                      canDown={vpip > VPIP_OPTIONS[0]!}
                      canUp={vpip < VPIP_OPTIONS[VPIP_OPTIONS.length - 1]!}
                      onDown={() => setVpip(VPIP_OPTIONS[VPIP_OPTIONS.indexOf(vpip) - 1]!)}
                      onUp={() => setVpip(VPIP_OPTIONS[VPIP_OPTIONS.indexOf(vpip) + 1]!)}
                    />
                  </div>
                )}
              </ToggleCard>
              <ToggleCard label="CallTime" info={() => setInfo('calltime')} soon onSoon={flash} />
              <ToggleCard label="No Rathole" info={() => setInfo('rathole')} soon onSoon={flash} />
              <ToggleCard label="No Turn No Show" info={() => setInfo('ntns')} soon onSoon={flash} />
              <ToggleCard label="Buy-in Authorization" soon onSoon={flash} />
              <section className="ctf-card">
                <div className="ctf-title">Game Restriction</div>
                <div className="ctf-row4">
                  {RESTRICTION_TILES.map((r) => (
                    <Tile
                      key={r.key}
                      soon={r.soon}
                      on={restrictions.includes(r.key)}
                      onClick={() =>
                        setRestrictions((cur) => (cur.includes(r.key) ? cur.filter((k) => k !== r.key) : [...cur, r.key]))
                      }
                    >
                      {r.label}
                    </Tile>
                  ))}
                </div>
              </section>
            </Collapsible>
          </div>
        </div>
      )}

      <footer className="ctf-foot">
        <button className="ctf-btn outline" onClick={() => flash('Templates coming soon')}>Save Template</button>
        <button className="ctf-btn solid" disabled={busy || tab !== 'Ring Game'} onClick={() => void create()}>Create</button>
      </footer>

      {toast && <div className="lb-toast ctf-toast" role="status">{toast}</div>}

      {sheet === 'fee' && (
        <PickerSheet
          title="Fee"
          options={FEE_BPS.map((b) => ({ key: b, label: feeLabel(b) }))}
          value={feeBps}
          onPick={(b) => { setFeeBps(b); setSheet(null); }}
          onClose={() => setSheet(null)}
        />
      )}
      {sheet === 'cap' && (
        <PickerSheet
          title="Cap"
          options={capOptions.map((h) => ({ key: h, label: h === 0 ? 'No Cap' : halfBbLabel(h) }))}
          value={capHalf}
          onPick={(h) => { setCapHalf(h); setSheet(null); }}
          onClose={() => setSheet(null)}
        />
      )}
      {info && INFO[info] && (
        <CgxSheet title={INFO[info]!.title} onClose={() => setInfo(null)}>
          <p className="ctf-infotext">{INFO[info]!.text}</p>
        </CgxSheet>
      )}
      {sheet === 'modes' && (
        <CgxSheet title="Game Mode" onClose={() => setSheet(null)}>
          <dl className="ctf-modes">
            <dt>Regular</dt><dd>Standard ring game.</dd>
            <dt>All-In or Fold</dt><dd>Every decision is all-in or fold. Coming soon.</dd>
            <dt>Bomb Pot</dt><dd>Everyone antes and the hand starts on the flop. Coming soon.</dd>
            <dt>Squid Game</dt><dd>Win a hand to collect a bounty from the last players. Coming soon.</dd>
            <dt>Cucurucho</dt><dd>New ClubGG mode. Coming soon.</dd>
          </dl>
        </CgxSheet>
      )}
    </CgxShell>
  );
}

/* ------------------------------- controls ------------------------------- */

function Card(props: { children: ReactNode; row?: boolean; soon?: boolean }) {
  return <section className={'ctf-card' + (props.row ? ' row' : '') + (props.soon ? ' is-soon' : '')}>{props.children}</section>;
}

function Soon() {
  return <i className="ctf-soon">Soon</i>;
}

function Tile(props: { children: ReactNode; on?: boolean; soon?: boolean; green?: boolean; tag?: string; onClick?: () => void }) {
  return (
    <button
      className={'ctf-tile' + (props.on ? ' on' : '') + (props.green ? ' green' : '') + (props.soon ? ' soon' : '')}
      disabled={props.soon}
      aria-pressed={props.on ?? false}
      onClick={props.onClick}
    >
      {props.tag && <i className="ctf-tag">{props.tag}</i>}
      {props.children}
      {props.soon && <Soon />}
    </button>
  );
}

function Toggle(props: { label: string; on: boolean; onChange?: (v: boolean) => void; soon?: boolean; onSoon?: () => void }) {
  return (
    <button
      className={'ctf-toggle' + (props.on ? ' on' : '') + (props.soon ? ' soon' : '')}
      role="switch"
      aria-checked={props.on}
      aria-disabled={props.soon || undefined}
      aria-label={props.label}
      onClick={() => (props.soon ? props.onSoon?.() : props.onChange?.(!props.on))}
    />
  );
}

/** ClubGG toggle card: label (+ blue info icon) on the left, switch on the right. */
function ToggleCard(props: {
  label: string;
  on?: boolean;
  onChange?: (v: boolean) => void;
  info?: () => void;
  soon?: boolean;
  onSoon?: (text: string) => void;
  children?: ReactNode;
}) {
  return (
    <section className={'ctf-tcard' + (props.soon ? ' is-soon' : '')}>
      <div className="ctf-tcard-row">
        <span className="ctf-tlabel">
          {props.label}
          {props.info && <button className="ctf-info" aria-label={`About ${props.label}`} onClick={props.info}>i</button>}
          {props.soon && <Soon />}
        </span>
        <Toggle
          label={props.label}
          on={props.on ?? false}
          onChange={props.onChange}
          soon={props.soon}
          onSoon={() => props.onSoon?.(`${props.label} coming soon`)}
        />
      </div>
      {props.children}
    </section>
  );
}

/** Height-animated section (grid 0fr → 1fr), content stays mounted for a smooth close. */
function Collapsible(props: { open: boolean; children: ReactNode }) {
  return (
    <div className={'ctf-collapsible' + (props.open ? ' open' : '')} aria-hidden={!props.open}>
      <div className="ctf-collapsible-in">
        <div className="ctf-panel">{props.children}</div>
      </div>
    </div>
  );
}

function Stepper(props: { label: string; value: string; canDown: boolean; canUp: boolean; onDown: () => void; onUp: () => void }) {
  return (
    <div className="ctf-stepper">
      <button className="ctf-round" aria-label={`Decrease ${props.label}`} disabled={!props.canDown} onClick={props.onDown}>−</button>
      <span className="ctf-pill tnum" aria-live="polite">{props.value}</span>
      <button className="ctf-round" aria-label={`Increase ${props.label}`} disabled={!props.canUp} onClick={props.onUp}>+</button>
    </div>
  );
}

function Dropdown(props: { value: string; onClick: () => void }) {
  return (
    <button className="ctf-drop" onClick={props.onClick}>
      <span className="tnum">{props.value}</span>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.4" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
    </button>
  );
}

function Caret(props: { open: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.4" aria-hidden style={props.open ? undefined : { transform: 'rotate(0deg)' }}>
      <path d={props.open ? 'M6 15l6-6 6 6' : 'M6 9l6 6 6-6'} />
    </svg>
  );
}

function PickerSheet<K extends number>(props: {
  title: string;
  options: { key: K; label: string }[];
  value: K;
  onPick: (k: K) => void;
  onClose: () => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('.on')?.scrollIntoView({ block: 'center' });
  }, []);
  return (
    <CgxSheet title={props.title} onClose={props.onClose}>
      <div className="ctf-pick" ref={listRef}>
        {props.options.map((o) => (
          <button key={o.key} className={'tnum' + (o.key === props.value ? ' on' : '')} onClick={() => props.onPick(o.key)}>
            {o.label}
          </button>
        ))}
      </div>
    </CgxSheet>
  );
}

/** Index of the step nearest to `clientX` on `track`. */
function stepAt(track: HTMLElement, clientX: number, count: number): number {
  const r = track.getBoundingClientRect();
  const f = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  return Math.round(f * (count - 1));
}
const pct = (i: number, count: number) => (count > 1 ? (i / (count - 1)) * 100 : 0);

function StepSlider(props: { label: string; count: number; index: number; onChange: (i: number) => void; valueText: string; disabled?: boolean }) {
  const track = useRef<HTMLDivElement>(null);
  const move = (e: PointerEvent) => {
    if (props.disabled || !track.current) return;
    const i = stepAt(track.current, e.clientX, props.count);
    if (i !== props.index) props.onChange(i);
  };
  const key = (e: KeyboardEvent) => {
    if (props.disabled) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') props.onChange(Math.min(props.count - 1, props.index + 1));
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') props.onChange(Math.max(0, props.index - 1));
  };
  return (
    <div
      className={'ctf-slider' + (props.disabled ? ' disabled' : '')}
      ref={track}
      onPointerDown={(e) => { if (props.disabled) return; e.currentTarget.setPointerCapture(e.pointerId); move(e); }}
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e); }}
    >
      <div className="ctf-track" />
      {/* The fill starts at the very left edge of the track (which overhangs the knob range by half a knob). */}
      <div className="ctf-fill" style={{ left: -13, width: `calc(${pct(props.index, props.count)}% + 13px)` }} />
      <div
        className="ctf-knob"
        style={{ left: `${pct(props.index, props.count)}%` }}
        role="slider"
        tabIndex={props.disabled ? -1 : 0}
        aria-label={props.label}
        aria-valuemin={0}
        aria-valuemax={props.count - 1}
        aria-valuenow={props.index}
        aria-valuetext={props.valueText}
        aria-disabled={props.disabled}
        onKeyDown={key}
      />
    </div>
  );
}

function RangeSlider(props: { count: number; lo: number; hi: number; onChange: (lo: number, hi: number) => void }) {
  const track = useRef<HTMLDivElement>(null);
  const grab = useRef<'lo' | 'hi'>('lo');
  const move = (e: PointerEvent) => {
    if (!track.current) return;
    const i = stepAt(track.current, e.clientX, props.count);
    if (grab.current === 'lo') props.onChange(Math.min(i, props.hi), props.hi);
    else props.onChange(props.lo, Math.max(i, props.lo));
  };
  const key = (which: 'lo' | 'hi') => (e: KeyboardEvent) => {
    const d = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
    if (!d) return;
    if (which === 'lo') props.onChange(Math.max(0, Math.min(props.hi, props.lo + d)), props.hi);
    else props.onChange(props.lo, Math.min(props.count - 1, Math.max(props.lo, props.hi + d)));
  };
  const knob = (which: 'lo' | 'hi', i: number) => (
    <div
      className="ctf-knob"
      style={{ left: `${pct(i, props.count)}%`, zIndex: which === grab.current ? 3 : 2 }}
      role="slider"
      tabIndex={0}
      aria-label={which === 'lo' ? 'Minimum buy-in' : 'Maximum buy-in'}
      aria-valuemin={0}
      aria-valuemax={props.count - 1}
      aria-valuenow={i}
      aria-valuetext={`${BUY_IN_BB[i]} BB`}
      onKeyDown={key(which)}
    />
  );
  return (
    <div
      className="ctf-slider"
      ref={track}
      onPointerDown={(e) => {
        if (!track.current) return;
        const i = stepAt(track.current, e.clientX, props.count);
        // Grab the nearer knob; on a tie, the one that can still move that way.
        const dLo = Math.abs(i - props.lo);
        const dHi = Math.abs(i - props.hi);
        grab.current = dLo < dHi ? 'lo' : dHi < dLo ? 'hi' : i < props.lo ? 'lo' : 'hi';
        e.currentTarget.setPointerCapture(e.pointerId);
        move(e);
      }}
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e); }}
    >
      <div className="ctf-track" />
      <div className="ctf-fill" style={{ left: `${pct(props.lo, props.count)}%`, width: `${pct(props.hi, props.count) - pct(props.lo, props.count)}%` }} />
      {knob('lo', props.lo)}
      {knob('hi', props.hi)}
    </div>
  );
}
