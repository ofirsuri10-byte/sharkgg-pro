import { useRef, useState } from 'react';

import { ClubLogoView, PRESETS, PresetEmblem, squareImage } from '../clubLogos';

function Back({ onClick }: { onClick: () => void }) {
  return (
    <button className="cc-back" type="button" aria-label="Back" onClick={onClick}>
      <svg width="12" height="20" viewBox="0 0 12 20" fill="none" stroke="#1a1a1a" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M10 2L2 10l8 8" />
      </svg>
    </button>
  );
}

export interface CreatedClub {
  clubId: string;
  displayId: string;
  name: string;
  /** Stored logo value: 'p:<index>' or a data: URL. */
  logo: string;
}

export function CreateClubScreen(props: {
  onBack: () => void;
  onConfirm: (name: string, logo: string, file: Blob | null) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [sel, setSel] = useState<number>(0); // 0..6 presets, -1 = uploaded image
  const [custom, setCustom] = useState<{ dataUrl: string; blob: Blob } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const ready = name.trim().length > 0 && !busy;

  async function pick(file: File | undefined) {
    if (!file) return;
    try {
      const img = await squareImage(file);
      setCustom(img);
      setSel(-1);
      setErr('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not use that image');
    }
  }

  async function confirm() {
    if (!ready) return;
    setBusy(true);
    setErr('');
    try {
      const logo = sel === -1 && custom ? custom.dataUrl : 'p:' + Math.max(0, sel);
      await props.onConfirm(name.trim(), logo, sel === -1 && custom ? custom.blob : null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not create the club');
      setBusy(false);
    }
  }

  return (
    <div className="cc-page" data-screen="create-club">
      <header className="cc-head">
        <Back onClick={props.onBack} />
        <h1>Create Club</h1>
        <span className="cc-head-gap" />
      </header>
      <div className="cc-body">
        <label className="cc-label" htmlFor="cc-name">Club Name</label>
        <input
          id="cc-name"
          className="cc-input"
          value={name}
          maxLength={30}
          placeholder="Please enter your club name."
          onChange={(e) => setName(e.target.value)}
        />
        <div className="cc-label cc-label-logo">Club Logo</div>
        <LogoGrid sel={sel} custom={custom} onSelect={setSel} onFile={(f) => void pick(f)} />
        {err && <p className="cc-err">{err}</p>}
      </div>
      <div className="cc-foot">
        <button className={'cc-confirm' + (ready ? ' ready' : '')} type="button" disabled={!ready} onClick={() => void confirm()}>
          {busy ? 'Creating…' : 'Confirm'}
        </button>
      </div>
    </div>
  );
}

/** The Create Club logo picker: "Add Image" tile + the seven glossy presets. */
export function LogoGrid(props: {
  sel: number;
  custom: { dataUrl: string } | null;
  onSelect: (i: number) => void;
  onFile: (file: File | undefined) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const { sel, custom } = props;
  return (
    <div className="cc-grid">
      <button
        type="button"
        className={'cc-tile cc-add' + (sel === -1 ? ' on' : '')}
        onClick={() => fileRef.current?.click()}
        aria-label="Add image"
      >
        {custom ? (
          <img src={custom.dataUrl} alt="" draggable={false} />
        ) : (
          <span className="cc-add-in">
            <svg width="30" height="30" viewBox="0 0 32 32" fill="none" stroke="#9aa0a6" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3.5" y="5.5" width="25" height="21" rx="4" />
              <circle cx="11" cy="13" r="2.6" />
              <path d="M4 23l7.5-7 5 4.5 4-3.5L28 22" />
            </svg>
            <em>Add Image<br />(640x640)</em>
          </span>
        )}
        {sel === -1 && <Tick />}
      </button>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          props.onFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      {PRESETS.map((p, i) => (
        <button
          key={p.name}
          type="button"
          className={'cc-tile cc-preset' + (sel === i ? ' on' : '')}
          aria-label={p.name}
          aria-pressed={sel === i}
          onClick={() => props.onSelect(i)}
        >
          <PresetEmblem index={i} />
          {sel === i && <Tick />}
        </button>
      ))}
    </div>
  );
}

/** Owner edits the club logo from the lobby: same picker as Create Club, saved to the server. */
export function EditLogoScreen(props: {
  current: string | null;
  onBack: () => void;
  onConfirm: (logo: string, file: Blob | null) => Promise<void>;
}) {
  const start = props.current && props.current.startsWith('p:') ? Number(props.current.slice(2)) || 0 : props.current?.startsWith('data:') ? -1 : 0;
  const [sel, setSel] = useState<number>(start);
  const [custom, setCustom] = useState<{ dataUrl: string; blob: Blob | null } | null>(
    props.current?.startsWith('data:') ? { dataUrl: props.current, blob: null } : null,
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function pick(file: File | undefined) {
    if (!file) return;
    try {
      const img = await squareImage(file);
      setCustom(img);
      setSel(-1);
      setErr('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not use that image');
    }
  }

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      const logo = sel === -1 && custom ? custom.dataUrl : 'p:' + Math.max(0, sel);
      await props.onConfirm(logo, sel === -1 && custom ? custom.blob : null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save the logo');
      setBusy(false);
    }
  }

  return (
    <div className="cc-page" data-screen="edit-logo">
      <header className="cc-head">
        <Back onClick={props.onBack} />
        <h1>Club Logo</h1>
        <span className="cc-head-gap" />
      </header>
      <div className="cc-body">
        <LogoGrid sel={sel} custom={custom} onSelect={setSel} onFile={(f) => void pick(f)} />
        {err && <p className="cc-err">{err}</p>}
      </div>
      <div className="cc-foot">
        <button className={'cc-confirm' + (busy ? '' : ' ready')} type="button" disabled={busy} onClick={() => void confirm()}>
          {busy ? 'Saving…' : 'Confirm'}
        </button>
      </div>
    </div>
  );
}

function Tick() {
  return (
    <span className="cc-tick" aria-hidden>
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.5 6.4l2.4 2.4 4.6-5" />
      </svg>
    </span>
  );
}

export function CongratsScreen(props: {
  club: CreatedClub;
  master: string;
  onBack: () => void;
  onEnter: () => void;
}) {
  return (
    <div className="cc-page" data-screen="congrats">
      <header className="cc-head">
        <Back onClick={props.onBack} />
        <h1>Create Club</h1>
        <span className="cc-head-gap" />
      </header>
      <div className="cgr-body">
        <h2 className="cgr-title">Congratulations!</h2>
        <p className="cgr-sub">The club has been created.<br />Invite your friends to play.</p>
        <div className="cgr-card-box">
          <div className="cgr-club-name">{props.club.name}</div>
          <div className="cgr-club-id">(ID : {props.club.displayId})</div>
          <ClubLogoView value={props.club.logo} className="cgr-logo" />
          <hr />
          <div className="cgr-master-label">Club Master</div>
          <div className="cgr-master">
            <span className="cgr-c" aria-hidden>C</span>
            <span className="cgr-master-name">{props.master}</span>
          </div>
        </div>
      </div>
      <div className="cc-foot">
        <button className="cc-confirm ready" type="button" onClick={props.onEnter}>Enter</button>
      </div>
    </div>
  );
}
