import { useState } from 'react';

import { api, type ClubTable } from '../api';
import { CgxHead, CgxShell } from './clubKit';

/**
 * "Create New Table" screen. Opened from the lobby's Create New Table button
 * (Owner / Manager) and from the Club Admin "+" shortcut.
 * Sprint 02 replaces this body with the ClubGG game-type picker.
 */
export function CreateTableScreen(props: { token: string; clubId: string; onBack: () => void; onCreated: () => void }) {
  const [err, setErr] = useState('');
  return (
    <CgxShell screen="create-table">
      <CgxHead title="Create New Table" onBack={props.onBack} />
      <div className="page-pad cgx-body">
        {err && <p className="err">{err}</p>}
        <CreateTable token={props.token} clubId={props.clubId} onDone={props.onCreated} onErr={setErr} />
      </div>
    </CgxShell>
  );
}

function CreateTable(props: { token: string; clubId: string; onDone: () => void; onErr: (e: string) => void }) {
  const [f, setF] = useState({ gameType: 'NLH', variant: '', smallBlind: '1', bigBlind: '2', maxPlayers: '6', buyInMin: '100', buyInMax: '400', actionTime: '15', timeBank: true, isBadBeat: false, bombPot: false, straddle: false });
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
