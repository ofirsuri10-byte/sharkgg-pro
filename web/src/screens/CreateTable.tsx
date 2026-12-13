import { useEffect, useRef, useState } from 'react';

import { CgxHead, CgxShell, CgxTabs, Empty } from './clubKit';
import { NlhArt, PloArt, ShortArt } from './createTableArt';
import { CreateTableForm } from './CreateTableForm';

/**
 * "Create New Table" flow. Opened from the lobby's Create New Table button
 * (Owner / Manager) and from the Club Admin "+" shortcut.
 * Step 1 is the ClubGG game-type picker (Custom / Template tabs).
 * Step 2 (`form`) is the ClubGG settings form (`CreateTableForm`).
 * 6+ Short Deck is shown but disabled ("Soon"): the engine deals no short deck yet.
 */
export type CreateGame = 'NLH' | 'PLO' | 'SHORT';
type Step = { name: 'pick' } | { name: 'form'; game: 'NLH' | 'PLO' } | { name: 'recurring' };

const GAMES: { game: CreateGame; title: string; sub: string; Art: () => JSX.Element; soon?: boolean }[] = [
  { game: 'NLH', title: 'NLH', sub: "No Limit Hold'em", Art: NlhArt },
  { game: 'PLO', title: 'PLO', sub: 'Pot Limit Omaha', Art: PloArt },
  { game: 'SHORT', title: '6+', sub: "Short Deck Hold'em", Art: ShortArt, soon: true },
];

export function CreateTableScreen(props: { token: string; clubId: string; onBack: () => void; onCreated: () => void }) {
  const [step, setStep] = useState<Step>({ name: 'pick' });
  const [tab, setTab] = useState<'Custom' | 'Template'>('Custom');
  const [toast, setToast] = useState('');
  const toastTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);
  function flash(text: string) {
    setToast(text);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 1600);
  }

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
      <CreateTableForm
        token={props.token}
        clubId={props.clubId}
        game={step.game}
        onBack={() => setStep({ name: 'pick' })}
        onCreated={props.onCreated}
      />
    );
  }

  return (
    <CgxShell screen="create-table">
      <CgxHead title="Create New Table" onBack={props.onBack} />
      <CgxTabs items={['Custom', 'Template'] as const} value={tab} onChange={setTab} />
      {tab === 'Custom' ? (
        <div className="page-pad cgx-body ctp-body">
          {GAMES.map(({ game, title, sub, Art, soon }) => (
            <button
              key={game}
              className={'ctp-card ' + game.toLowerCase() + (soon ? ' soon' : '')}
              aria-disabled={soon}
              onClick={() => (game === 'SHORT' ? flash("Short Deck Hold'em coming soon") : setStep({ name: 'form', game }))}
              aria-label={sub}
            >
              {soon && <i className="ctp-soon">Soon</i>}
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
      {toast && <div className="lb-toast" role="status">{toast}</div>}
    </CgxShell>
  );
}
