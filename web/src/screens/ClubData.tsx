import { useMemo, useState } from 'react';

import {
  CgxHead, CgxSeg, CgxShell, Empty, dayKey, money, shiftKey, tzLabel, useClubHands, useNow, type HandSummary,
} from './clubKit';

const PERIODS = ['1 Day', '7 Days', '14 Days'] as const;
type Period = (typeof PERIODS)[number];
const DAYS: Record<Period, number> = { '1 Day': 1, '7 Days': 7, '14 Days': 14 };

export interface GameRow { tableId: string; tableName: string; gameType: string; hands: number; feeCents: number; netCents: number; last: string }

export function summarize(hands: HandSummary[], staff: boolean) {
  const byTable = new Map<string, GameRow>();
  let fee = 0;
  let net = 0;
  for (const h of hands) {
    fee += h.rakeCents;
    net += h.myNetCents ?? 0;
    const row = byTable.get(h.tableId) ?? { tableId: h.tableId, tableName: h.tableName, gameType: h.gameType, hands: 0, feeCents: 0, netCents: 0, last: h.endedAt };
    row.hands += 1;
    row.feeCents += h.rakeCents;
    row.netCents += staff ? -h.rakeCents : h.myNetCents ?? 0;
    if (h.endedAt > row.last) row.last = h.endedAt;
    byTable.set(h.tableId, row);
  }
  // Staff view = all members: poker is zero-sum, so the members' combined P&L is minus the fee.
  return { games: byTable.size, fee, pnl: staff ? -fee : net, rows: [...byTable.values()].sort((a, b) => b.last.localeCompare(a.last)) };
}

function Cal() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#00c853" strokeWidth="2" aria-hidden>
      <rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" />
    </svg>
  );
}
function Excel() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden>
      <path d="M6 2h9l5 5v15H6z" fill="#1f9d55" />
      <path d="M15 2v5h5" fill="#14713c" />
      <path d="M9 11l5 7M14 11l-5 7" stroke="#fff" strokeWidth="1.8" />
    </svg>
  );
}

export function ClubData(props: { token: string; clubId: string; role: string | null; onBack: () => void }) {
  const staff = !!props.role && props.role !== 'PLAYER';
  const { hands, loading } = useClubHands(props.token, props.clubId, staff);
  const today = useNow();
  const [period, setPeriod] = useState<Period>('1 Day');
  const [end, setEnd] = useState(today);
  const n = DAYS[period];
  const start = shiftKey(end, -(n - 1));
  const inRange = useMemo(() => hands.filter((h) => { const k = dayKey(h.endedAt); return k >= start && k <= end; }), [hands, start, end]);
  const sum = useMemo(() => summarize(inRange, staff), [inRange, staff]);

  function exportCsv() {
    const head = ['Date', 'Table', 'Hand', 'Game', 'Pot', 'Fee', staff ? 'Members P&L' : 'My P&L', 'Winners'];
    const lines = inRange
      .slice()
      .sort((a, b) => a.endedAt.localeCompare(b.endedAt))
      .map((h) => [
        new Date(h.endedAt).toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem' }), h.tableName, String(h.handNumber), h.gameType,
        (h.potCents / 100).toFixed(2), (h.rakeCents / 100).toFixed(2), ((staff ? -h.rakeCents : h.myNetCents ?? 0) / 100).toFixed(2),
        h.winners.map((w) => w.nickname).join(' / '),
      ]);
    const csv = [head, ...lines].map((r) => r.map((c) => '"' + c.replace(/"/g, '""') + '"').join(',')).join('\n');
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'club-data_' + start + '_' + end + '.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  return (
    <CgxShell screen="data">
      <CgxHead title="Club Data" onBack={props.onBack} right={<button className="cgx-iconbtn" aria-label="Export CSV" onClick={exportCsv}><Excel /></button>} />
      <div className="page-pad cgx-body data">
        <div className="cgx-range">
          <button className="cgx-circ" aria-label="Previous" onClick={() => setEnd(shiftKey(end, -n))}>‹</button>
          <span className="cgx-range-pill"><Cal /> <span className="tnum">{start} ~ {end}</span></span>
          <button className="cgx-circ" aria-label="Next" disabled={end >= today} onClick={() => setEnd(shiftKey(end, n) > today ? today : shiftKey(end, n))}>›</button>
        </div>
        <div className="cgx-tz"><span>Time Zone</span> <b>{tzLabel()}</b></div>
        <CgxSeg items={PERIODS} value={period} onChange={(p) => { setPeriod(p); setEnd(today); }} />
        <div className="cgx-sum">
          <div><span>Games</span><b className="tnum">{sum.games}</b></div>
          <div><span>Profit &amp; Loss</span><b className={'tnum ' + (sum.pnl > 0 ? 'pos' : sum.pnl < 0 ? 'neg' : '')}>{sum.pnl > 0 ? "+" : ""}{money(sum.pnl)}</b></div>
          <div><span>Fee</span><b className="tnum">{money(sum.fee)}</b></div>
        </div>
        {loading ? (
          <Empty>Loading…</Empty>
        ) : sum.rows.length === 0 ? (
          <Empty>There is no game data to display.</Empty>
        ) : (
          sum.rows.map((r) => (
            <div key={r.tableId} className="cgx-game">
              <div className="cgx-game-l">
                <i className={'cgx-gt ' + (r.gameType.startsWith('PLO') ? 'plo' : 'nlh')}>{r.gameType}</i>
                <div><b>{r.tableName}</b><span className="cgx-muted">{r.hands} hands · {new Date(r.last).toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' })}</span></div>
              </div>
              <div className="cgx-game-r">
                <span className="cgx-muted">Fee <b className="tnum">{money(r.feeCents)}</b></span>
                <b className={'tnum ' + (r.netCents > 0 ? 'pos' : r.netCents < 0 ? 'neg' : '')}>{r.netCents > 0 ? '+' : ''}{money(r.netCents)}</b>
              </div>
            </div>
          ))
        )}
      </div>
    </CgxShell>
  );
}
