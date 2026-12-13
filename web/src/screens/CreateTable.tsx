import { useState } from 'react';

import { api, type ClubTable } from '../api';
import { CgxHead, CgxShell, CgxTabs, Empty } from './clubKit';
import { NlhArt, PloArt, ShortArt } from './createTableArt';

/**
 * "Create New Table" flow. Opened from the lobby's Create New Table button
 * (Owner / Manager) and from the Club Admin "+" shortcut.
 * Step 1 is the ClubGG game-type picker (Custom / Template tabs).
 * Step 2 (`form`) is the table form; Sprint 03 replaces it with the full ClubGG form.
 */
export type CreateGame = 'NLH' | 'PLO' | 'SHORT';
type Step = { name: 'pick' } | { name: 'form'; game: CreateGame } | { name: 'recurring' };

const GAMES: { game: CreateGame; title: string; sub: string; Art: () => JSX.Element }[] = [
  { game: 'NLH', title: 'NLH', sub: "No Limit Hold'em", Art: NlhArt },
  { game: 'PLO', title: 'PLO', sub: 'Pot Limit Omaha', Art: PloArt },
  { game: 'SHORT', title: '6+', sub: "Short Deck Hold'em", Art: ShortArt },
];

export function CreateTableScreen(props: { token: string; clubId: string; onBack: () => void; onCreated: () => void }) {
  const [step, setStep] = useState<Step>({ name: 'pick' });
  const [tab, setTab] = useState<'Custom' | 'Template'>('Custom');
  const [err, setErr] = useState('');

  if (step.name === 'recurring') {
    return (
      <CgxShell screen="create-table">
        <CgxHead title="Recurring Management" onBack={() => setStep({ name: 'pick' })} />
        <div className="page-pad cgx-body">
          <Empty>No recurring tables.</Empty>
        </div>
      </CgxShell>
    );
  }

  if (step.name === 'form') {
    return (
      <CgxShell screen="create-table">
        <CgxHead title="Create New Table" onBack={() => { setErr(''); setStep({ name: 'pick' }); }} />
        <div className="page-pad cgx-body">
          {err && <p className="err">{err}</p>}
          <CreateTable token={props.token} clubId={props.clubId} game={step.game} onDone={props.onCreated} onErr={setErr} />
        </div>
      </CgxShell>
    );
  }

  return (
    <CgxShell screen="create-table">
      <CgxHead title="Create New Table" onBack={props.onBack} />
      <CgxTabs items={['Custom', 'Template'] as const} value={tab} onChange={setTab} />
      {tab === 'Custom' ? (
        <div className="page-pad cgx-body ctp-body">
          {GAMES.map(({ game, title, sub, Art }) => (
            <button key={game} className={'ctp-card ' + game.toLowerCase()} onClick={() => setStep({ name: 'form', game })} aria-label={sub}>
              <Art />
              <span className="ctp-text">
                <b>{title}</b>
                <span>{sub}</span>
              </span>
              <i className="ctp-go" aria-hidden="true">›</i>
            </button>
          ))}
        </div>
      ) : (
        <div className="page-pad cgx-body ctp-body">
          <Empty>No templates saved.</Empty>
        </div>
      )}
      <footer className="ctp-foot">
        <button className="ctp-recurring" onClick={() => setStep({ name: 'recurring' })}>Recurring Management</button>
      </footer>
    </CgxShell>
  );
}

function CreateTable(props: { token: string; clubId: string; game: CreateGame; onDone: () => void; onErr: (e: string) => void }) {
  const [f, setF] = useState({ gameType: props.game === 'PLO' ? 'PLO4' : 'NLH', variant: props.game === 'SHORT' ? 'SHORT' : '', smallBlind: '1', bigBlind: '2', maxPlayers: '6', buyInMin: '100', buyInMax: '400', actionTime: '15', timeBank: true, isBadBeat: false, bombPot: false, straddle: false });
  async function go() {
    props.onErr('');
    try {
      await api<ClubTable>('/api/clubs/' + props.clubId + '/tables', {
        token: props.token,
        body: {
          gameType: f.gameType, variant: f.variant || undefined, smallBlind: Number(f.smallBlind), bigBlind: Number(f.bigBlind),
          maxPlayers: Number(f.maxPlayers), buyInMin: Number(f.buyInMin), buyInMax: Number(f.buyInMax), actionTime: Number(f.actionTime),
          timeBank: f.timeBank, isBadBeat: f.isBadBeat, bombPot: f.bombPot, straddle: f.straddle, fee: 5,
        },
      });
      props.onDone();
    } catch (e) {
      props.onErr(e instanceof Error ? e.message : 'Could not create the table');
    }
  }
  const num = (k: 'smallBlind' | 'bigBlind' | 'maxPlayers' | 'buyInMin' | 'buyInMax' | 'actionTime', ph: string) => (
    <input className="cgx-input" inputMode="decimal" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} placeholder={ph} aria-label={ph} />
  );
  return (
    <>
      <div className="cgx-grid2">
        <select className="cgx-input" value={f.gameType} onChange={(e) => setF({ ...f, gameType: e.target.value })}>
          <option>NLH</option><option>PLO4</option><option>PLO5</option><option>PLO6</option>
        </select>
        <select className="cgx-input" value={f.variant} onChange={(e) => setF({ ...f, variant: e.target.value })}>
          <option value="">Cash</option><option value="AOF">AoF</option><option value="SHORT">6+</option><option value="SNG">SNG</option><option value="MTT">MTT</option>
        </select>
        {num('smallBlind', 'SB')}{num('bigBlind', 'BB')}{num('buyInMin', 'Min buy-in')}{num('buyInMax', 'Max buy-in')}{num('maxPlayers', 'Seats')}{num('actionTime', 'Action seconds')}
      </div>
      <div className="cgx-checks">
        {(['timeBank', 'isBadBeat', 'bombPot', 'straddle'] as const).map((k) => (
          <label key={k}><input type="checkbox" checked={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.checked })} /> {k === 'timeBank' ? 'Time bank' : k === 'isBadBeat' ? 'Bad beat' : k === 'bombPot' ? 'Bomb pot' : 'Straddle'}</label>
        ))}
      </div>
      <button className="cgx-big send" onClick={() => void go()}>Create New Table</button>
    </>
  );
}
