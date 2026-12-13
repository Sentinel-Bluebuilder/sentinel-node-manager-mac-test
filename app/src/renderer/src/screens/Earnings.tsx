import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  EARNINGS_RANGES,
  type DeployedNode,
  type EarningsExport,
  type EarningsMonth,
  type EarningsNodeRow,
  type EarningsRange,
  type EarningsSplit,
  type EarningsSummary,
  type NodeLiveStatus,
  type Payout,
} from '../../../shared/types';
import { changeAgainst, daysOnRecord, grossOf } from '../../../shared/earnings-range';
import { nodeHealth } from '../../../shared/node-health';
import { PageHeader } from '../components/PageHeader';
import { MIcon } from '../components/MIcon';
import { CountryFlag } from '../components/CountryFlag';
import { EarningsChart, seriesColor } from '../components/EarningsChart';
import { TablePager, usePager } from '../components/TablePager';
import { useApp } from '../store/app';
import { canWithdraw, claimFrom, claimableNodes, withdrawable } from '../lib/claim';
import { countryName } from '../lib/country-name';
import { fmtBytes, fmtDVPNExact, relativeTime, shortAddr } from '../lib/format';
import { StatusChip } from './Nodes';
import { type Msg, dateFormat, msg, numberFormat, t } from '../i18n';
import './nodes.css';
import './earnings.css';

/**
 * Earnings: what the nodes earned, where it came from and where the money is now.
 *
 * The page follows the money: users pay with vouchers the node holds (not collected yet), the node
 * collects them on chain (ready to withdraw), and a withdrawal moves them to the wallet (withdrawn).
 * History comes from the earnings ledger (main/services/earnings.ts), which also keeps removed nodes;
 * the two "now" figures come from the live status of each node.
 *
 * Design standard: capitals only on labels, figures in Outfit Light with the unit in the label,
 * no dot separators, one main action (Claim all).
 */

const RANGE_KEY = 'earnings.range';
const RANGE_LABEL: Record<EarningsRange, Msg> = { '24h': msg('24 hours'), '7d': msg('7 days'), '30d': msg('30 days'), '90d': msg('90 days'), all: msg('All time') };
const day = dateFormat({ day: 'numeric', month: 'short', year: 'numeric' });
const time = dateFormat({ hour: '2-digit', minute: '2-digit' });
const clock = dateFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const monthName = dateFormat({ month: 'long', year: 'numeric' });
/** A local hour of the day as a clock time; the date is irrelevant. */
const hourLabel = (hour: number): string => clock.format(new Date(2024, 0, 1, hour % 24));
const percent = numberFormat({ style: 'percent', maximumFractionDigits: 0 });
const percentFine = numberFormat({ style: 'percent', maximumFractionDigits: 1 });

function savedRange(): EarningsRange {
  try {
    const v = window.localStorage.getItem(RANGE_KEY) as EarningsRange | null;
    return v && EARNINGS_RANGES.includes(v) ? v : '30d';
  } catch (err) {
    console.warn('earnings: saved range unavailable', err);
    return '30d';
  }
}

// ─── Data ───

interface EarningsData {
  summary: EarningsSummary | null;
  rows: EarningsNodeRow[];
  payouts: Payout[];
  months: EarningsMonth[];
  state: 'loading' | 'ready' | 'error';
  reload: () => void;
}

/** The ledger's answer for a range; the last answer stays on screen while the next one loads. */
function useEarningsData(range: EarningsRange, split: EarningsSplit): EarningsData {
  const [data, setData] = useState<Omit<EarningsData, 'reload'>>({ summary: null, rows: [], payouts: [], months: [], state: 'loading' });
  const request = useRef(0);
  const reload = useCallback(() => {
    const mine = ++request.current;
    // Inside a promise, so a call that throws at once (an app started before this page existed) also ends in the error state.
    Promise.resolve()
      .then(() => Promise.all([window.api.earnings.summary({ range, split }), window.api.earnings.nodes(range), window.api.earnings.payouts(range), window.api.earnings.months()]))
      .then(
      ([summary, rows, payouts, months]) => {
        if (mine === request.current) setData({ summary, rows, payouts, months, state: 'ready' });
      },
      (err: unknown) => {
        console.warn('earnings: read failed', err);
        if (mine === request.current) setData((d) => ({ ...d, state: 'error' }));
      },
    );
  }, [range, split]);
  useEffect(() => {
    reload();
    const every = window.setInterval(reload, 60_000);
    // A withdrawal or a removal changes the payouts at once.
    let soon: number | undefined;
    const off = window.api.events.onChanged(() => {
      window.clearTimeout(soon);
      soon = window.setTimeout(reload, 600);
    });
    return () => {
      window.clearInterval(every);
      window.clearTimeout(soon);
      off();
    };
  }, [reload]);
  return { ...data, reload };
}

// ─── Small parts ───

function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: ReadonlyArray<readonly [T, string, number?]>; onChange: (v: T) => void }) {
  return (
    <div className="nd-hosting" role="group" aria-label={label}>
      {options.map(([key, text, count]) => (
        <button type="button" key={key} aria-pressed={value === key} onClick={() => onChange(key)}>
          {text}
          {count !== undefined && <span>{count}</span>}
        </button>
      ))}
    </div>
  );
}

function Figure({ label, value, caption, tone }: { label: string; value: string; caption: ReactNode; tone?: 'good' | 'bad' }) {
  return (
    <div className="er-kpi">
      <div className="er-label">
        {label} <span className="er-unit">(tDVPN)</span>
      </div>
      <div className="er-figure">{value}</div>
      <div className={`er-caption${tone ? ` er-${tone}` : ''}`}>{caption}</div>
    </div>
  );
}

function Skeleton({ height }: { height: number }) {
  return <div className="er-skeleton" style={{ height }} aria-hidden />;
}

// ─── Where it comes from ───

type BreakdownBy = 'hosting' | 'country' | 'server';

interface Share {
  key: string;
  label: string;
  flag?: string;
  amount: number;
}

function shares(rows: readonly Row[], by: BreakdownBy): Share[] {
  const groups = new Map<string, Share>();
  for (const r of rows) {
    if (!(r.earned > 0)) continue;
    let key: string;
    let label: string;
    let flag: string | undefined;
    if (by === 'hosting') {
      key = r.target === 'local' ? 'local' : 'cloud';
      label = key === 'local' ? t('Local') : t('Cloud');
    } else if (by === 'country') {
      key = r.country && /^[A-Z]{2}$/.test(r.country) ? r.country : '??';
      label = key === '??' ? t('Unknown') : countryName(key);
      flag = key;
    } else {
      key = r.target === 'local' ? 'local' : (r.host ?? '??');
      label = r.target === 'local' ? t('This computer') : (r.host ?? t('Unknown'));
    }
    const g = groups.get(key) ?? { key, label, flag, amount: 0 };
    g.amount += r.earned;
    groups.set(key, g);
  }
  const sorted = [...groups.values()].sort((a, b) => b.amount - a.amount || a.label.localeCompare(b.label));
  if (by === 'hosting' || sorted.length <= 6) return sorted;
  const rest = sorted.slice(5).reduce((sum, s) => sum + s.amount, 0);
  return [...sorted.slice(0, 5), { key: 'other', label: t('Other'), amount: rest }];
}

/** Earnings by local hour of day, 24 cells: when users pay. Read without hovering from the line under it. */
function BusiestHours({ hours }: { hours: readonly number[] }) {
  const top = Math.max(...hours);
  if (!(top > 0)) return null;
  const best = hours.indexOf(top);
  return (
    <div className="er-hours">
      <div className="er-hours-title">{t('Busiest hours')}</div>
      <div className="er-hours-cells" role="img" aria-label={t('Earnings by hour of the day')}>
        {hours.map((v, h) => (
          <i key={h} style={{ opacity: v > 0 ? 0.18 + 0.82 * (v / top) : 0.06 }} title={`${hourLabel(h)} – ${hourLabel(h + 1)}: ${fmtDVPNExact(v)} tDVPN`} />
        ))}
      </div>
      <div className="er-hours-axis" aria-hidden>
        {[0, 6, 12, 18].map((h) => <span key={h}>{hourLabel(h)}</span>)}
      </div>
      <p className="er-hours-note">{t('Most is earned between {from} and {to}.', { from: hourLabel(best), to: hourLabel(best + 1) })}</p>
    </div>
  );
}

function Breakdown({ rows, summary, payers }: { rows: readonly Row[]; summary: EarningsSummary; payers?: number }) {
  const [by, setBy] = useState<BreakdownBy>('hosting');
  const list = useMemo(() => shares(rows, by), [rows, by]);
  const total = list.reduce((sum, s) => sum + s.amount, 0);
  const earning = rows.filter((r) => r.earned > 0).length;
  const days = daysOnRecord(summary.start, summary.end, summary.firstAt);
  const gb = summary.bytes / 1e9;
  const gross = summary.feeBps === undefined ? undefined : grossOf(summary.earned, summary.feeBps);
  // An estimate is fair only when the record covers the range and the range is long enough to average.
  const monthly = summary.coversRange && summary.range !== '24h' && summary.earned > 0 ? (summary.earned / days) * 30 : undefined;
  return (
    <section className="card er-card" aria-labelledby="er-from-title">
      <header className="card-header er-card-h">
        <h2 className="card-title" id="er-from-title">{t('Where it comes from')}</h2>
        <Segmented label={t('Group earnings by')} value={by} onChange={setBy}
          options={[['hosting', t('Hosting')], ['country', t('Country')], ['server', t('Server')]]} />
      </header>
      <div className="er-card-b">
        {total > 0 ? (
          <ul className="er-shares">
            {list.map((s, i) => (
              <li key={s.key}>
                <span className="er-share-name" title={s.label}>
                  {s.flag !== undefined && <CountryFlag code={s.flag} />}
                  <span>{s.label}</span>
                </span>
                <span className="er-share-amount">{fmtDVPNExact(s.amount)} <small>{percent.format(s.amount / total)}</small></span>
                <span className="er-share-track" aria-hidden>
                  <i style={{ width: `${Math.max(1, (s.amount / total) * 100)}%`, background: by === 'hosting' ? seriesColor(s.key === 'cloud' ? 0 : 1) : seriesColor(0), opacity: by === 'hosting' ? 1 : Math.max(0.35, 1 - i * 0.13) }} />
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="er-none">{t('Nothing was earned in this range.')}</p>
        )}
        <dl className="er-facts">
          {gross !== undefined && summary.feeBps !== undefined && (
            <>
              <div><dt>{t('Paid by users')}</dt><dd>{fmtDVPNExact(gross)} tDVPN</dd></div>
              <div><dt>{t('Protocol fee, {rate}', { rate: percentFine.format(summary.feeBps / 10_000) })}</dt><dd>{fmtDVPNExact(gross - summary.earned)} tDVPN</dd></div>
            </>
          )}
          <div><dt>{t('Data sold')}</dt><dd>{summary.bytes > 0 ? fmtBytes(summary.bytes) : '—'}</dd></div>
          <div><dt>{t('Average per GB, after the fee')}</dt><dd>{gb >= 0.001 ? `${fmtDVPNExact(summary.earned / gb)} tDVPN` : '—'}</dd></div>
          <div><dt>{t('Average per node per day')}</dt><dd>{earning > 0 ? `${fmtDVPNExact(summary.earned / earning / days)} tDVPN` : '—'}</dd></div>
          {monthly !== undefined && <div><dt>{t('Estimate for 30 days, at the rate of this range')}</dt><dd>{t('About {amount} tDVPN', { amount: fmtDVPNExact(monthly) })}</dd></div>}
          <div><dt>{t('Users paying now')}</dt><dd>{payers === undefined ? '—' : payers}</dd></div>
          <div><dt>{t('Earned in total')}</dt><dd>{fmtDVPNExact(summary.lifetime)} tDVPN</dd></div>
          <div><dt>{t('On record since')}</dt><dd>{summary.firstAt ? day.format(summary.firstAt) : '—'}</dd></div>
        </dl>
      </div>
    </section>
  );
}

// ─── Earnings by node ───

interface Row extends EarningsNodeRow {
  /** The managed node; undefined once it is removed. */
  node?: DeployedNode;
  status?: NodeLiveStatus;
  /** Payments not collected yet, after the fee; undefined when the node could not be asked. */
  waiting?: number;
  ready: number;
  /** tDVPN per GB sold in the range; undefined under 1 MB, where the rate means nothing. */
  perGb?: number;
}

type SortKey = 'moniker' | 'earned' | 'bytes' | 'perGb' | 'waiting' | 'ready';
type NodeFilter = 'all' | 'local' | 'cloud' | 'removed' | 'idle';

/** A node that is up and earned nothing in the range: worth a look at its price or its place. */
const idle = (r: Row): boolean => Boolean(r.node && !r.node.removalStage && !(r.earned > 0) && nodeHealth(r.node, r.status).tone === 'good');

/** What a node earned across the range, as a small line. The numbers are in the other columns. */
function Trend({ values }: { values: readonly number[] }) {
  const top = Math.max(0, ...values);
  if (!(top > 0) || values.length < 2) return <span aria-hidden>—</span>;
  const W = 72;
  const H = 20;
  const points = values.map((v, i) => `${((i / (values.length - 1)) * W).toFixed(1)},${(H - 2 - (v / top) * (H - 4)).toFixed(1)}`).join(' ');
  return (
    <svg className="er-trend" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden>
      <polyline points={points} fill="none" stroke="var(--accent)" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

function buildRows(ledger: readonly EarningsNodeRow[], nodes: readonly DeployedNode[], statuses: Record<string, NodeLiveStatus>, keep: number): Row[] {
  const managed = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const out: Row[] = [];
  const add = (base: EarningsNodeRow, node?: DeployedNode) => {
    const status = node ? statuses[node.id] : undefined;
    out.push({
      ...base,
      // The store is the newest word on a managed node; the ledger is all that is left of a removed one.
      moniker: node?.moniker || node?.name || base.moniker,
      country: (node?.country ?? base.country)?.toUpperCase(),
      target: node?.target ?? base.target,
      host: node?.host ?? base.host,
      removedAt: node ? undefined : base.removedAt,
      node,
      status,
      waiting: status?.uncollectedDVPN === undefined ? undefined : status.uncollectedDVPN * keep,
      ready: node && canWithdraw(node) ? withdrawable(node, statuses) : 0,
      perGb: base.bytes >= 1_000_000 ? base.earned / (base.bytes / 1e9) : undefined,
    });
  };
  for (const r of ledger) {
    seen.add(r.nodeId);
    add(r, managed.get(r.nodeId));
  }
  // A node the ledger has no reading of yet (just deployed, or the ledger could not be opened).
  for (const n of nodes) {
    if (!seen.has(n.id)) add({ nodeId: n.id, moniker: n.moniker || n.name, earned: 0, bytes: 0, lifetime: 0, trend: [] }, n);
  }
  return out;
}

function place(r: Row): string {
  if (r.target === 'local') return t('This computer');
  return r.host ?? (r.target === 'remote' ? t('Remote server') : '');
}

function NodesCard({ rows, total, busy, onWithdraw }: { rows: readonly Row[]; total: number; busy: boolean; onWithdraw: (n: DeployedNode) => void }) {
  // Bars compare the nodes with each other: the best earner fills the track.
  const top = useMemo(() => rows.reduce((max, r) => Math.max(max, r.earned), 0), [rows]);
  const navigate = useApp((s) => s.navigate);
  const [filter, setFilter] = useState<NodeFilter>('all');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; down: boolean }>({ key: 'earned', down: true });
  const counts = useMemo(() => ({
    all: rows.length,
    local: rows.filter((r) => !r.removedAt && r.target === 'local').length,
    cloud: rows.filter((r) => !r.removedAt && r.target !== 'local').length,
    removed: rows.filter((r) => r.removedAt).length,
  }), [rows]);
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = rows.filter((r) => {
      if (filter === 'idle' ? !idle(r) : filter === 'removed' ? !r.removedAt : filter === 'local' ? r.removedAt || r.target !== 'local' : filter === 'cloud' ? r.removedAt || r.target === 'local' : false) return false;
      return !q || r.moniker.toLowerCase().includes(q) || (r.host ?? '').toLowerCase().includes(q) || (r.country ? countryName(r.country).toLowerCase().includes(q) : false);
    });
    const value = (r: Row): number | string => (sort.key === 'moniker' ? r.moniker.toLowerCase() : (r[sort.key] ?? -1));
    return list.sort((a, b) => {
      const x = value(a);
      const y = value(b);
      const order = typeof x === 'string' || typeof y === 'string' ? String(x).localeCompare(String(y)) : x - y;
      return (sort.down ? -order : order) || a.moniker.localeCompare(b.moniker);
    });
  }, [rows, filter, search, sort]);
  const idleCount = useMemo(() => rows.filter(idle).length, [rows]);
  const pager = usePager(shown.length, 'earnings.nodes.pageSize');
  const head = (key: SortKey, label: string, className = '') => (
    <th scope="col" className={className} aria-sort={sort.key === key ? (sort.down ? 'descending' : 'ascending') : 'none'}>
      <button type="button" className="er-sort" onClick={() => setSort((s) => ({ key, down: s.key === key ? !s.down : key !== 'moniker' }))}>
        {label}
        <MIcon name={sort.key === key ? (sort.down ? 'arrow_downward' : 'arrow_upward') : 'unfold_more'} size={13} />
      </button>
    </th>
  );
  return (
    <section className="card er-card" aria-labelledby="er-nodes-title">
      <header className="card-header er-card-h">
        <h2 className="card-title" id="er-nodes-title">{t('Earnings by node')}</h2>
        <div className="er-tools">
          <Segmented label={t('Filter by hosting')} value={filter} onChange={setFilter}
            options={[['all', t('All'), counts.all], ['local', t('Local'), counts.local], ['cloud', t('Cloud'), counts.cloud], ['removed', t('Removed'), counts.removed]]} />
          <div className="act-search er-search">
            <span className="act-search-ic" aria-hidden><MIcon name="search" size={16} /></span>
            <input className="field-input" value={search} onChange={(e) => setSearch(e.target.value)}
              placeholder={t('Search node, server or country')} aria-label={t('Search nodes')} />
            {search && (
              <button type="button" className="act-clear" onClick={() => setSearch('')} title={t('Clear search')} aria-label={t('Clear search')}>
                <MIcon name="close" size={14} />
              </button>
            )}
          </div>
        </div>
      </header>
      {(idleCount > 0 || filter === 'idle') && (
        <p className="er-attention">
          <MIcon name="info" size={15} />
          <span>{idleCount === 1 ? t('{count} running node earned nothing in this range.', { count: idleCount }) : t('{count} running nodes earned nothing in this range.', { count: idleCount })}</span>
          <button type="button" className="er-link" onClick={() => setFilter(filter === 'idle' ? 'all' : 'idle')}>
            {filter === 'idle' ? t('Show all nodes') : idleCount === 1 ? t('Show it') : t('Show them')}
          </button>
        </p>
      )}
      {shown.length === 0 ? (
        <p className="er-none er-none-pad">{rows.length === 0 ? t('No nodes yet.') : t('No nodes match.')}</p>
      ) : (
        <table className="tbl tbl-tall er-table">
          <thead>
            <tr>
              {head('moniker', t('Node'), 'er-l')}
              <th scope="col" className="er-l er-w-status">{t('Status')}</th>
              {head('earned', t('Earned'), 'er-r er-w-earned')}
              <th scope="col" className="er-l er-c-trend er-w-trend">{t('Trend')}</th>
              {head('bytes', t('Data sold'), 'er-r er-c-data er-w-data')}
              {head('perGb', t('Per GB'), 'er-r er-c-rate er-w-rate')}
              {head('waiting', t('Not collected yet'), 'er-r er-w-now')}
              {head('ready', t('Ready to withdraw'), 'er-r er-w-now')}
              <th scope="col" className="er-w-act"><span className="sr-only">{t('Actions')}</span></th>
            </tr>
          </thead>
          <tbody>
            {shown.slice(pager.rowStart, pager.rowEnd).map((r) => {
              const where = [r.country ? countryName(r.country) : '', place(r)].filter(Boolean).join(', ');
              const open = r.node ? () => navigate({ name: 'node-details', id: r.nodeId }) : undefined;
              return (
                <tr key={r.nodeId} onClick={open} className={open ? 'er-open' : undefined}>
                  <td className="er-l er-node">
                    {open ? (
                      // The row opens by mouse; this button is the same action for the keyboard.
                      <button type="button" className="tbl-line er-name er-name-open" title={r.moniker} aria-label={t('Open {moniker}', { moniker: r.moniker })}
                        onClick={(e) => {
                          e.stopPropagation();
                          open();
                        }}>
                        {r.moniker}
                      </button>
                    ) : (
                      <span className="tbl-line er-name" title={r.moniker}>{r.moniker}</span>
                    )}
                    <span className="tbl-sub er-where" title={where}>
                      {r.country && <CountryFlag code={r.country} />}
                      <span>{where || '—'}</span>
                    </span>
                  </td>
                  <td className="er-l">
                    {r.node ? (
                      <StatusChip health={nodeHealth(r.node, r.status)} removalStage={r.node.removalStage} unbondsAt={r.node.unbondsAt} pendingHostCleanup={r.node.pendingHostCleanup} />
                    ) : (
                      <span className="chip chip-muted" title={r.removedAt ? t('Removed {when}', { when: day.format(r.removedAt) }) : undefined}>{t('Removed')}</span>
                    )}
                  </td>
                  <td className="er-r er-amount" title={r.lastEarnedAt ? t('Last payment collected {when}', { when: relativeTime(new Date(r.lastEarnedAt).toISOString()) }) : undefined}>
                    <span className="tbl-line">{fmtDVPNExact(r.earned)}</span>
                    <span className="er-share-track" aria-hidden>
                      <i style={{ width: top > 0 && r.earned > 0 ? `${Math.max(2, (r.earned / top) * 100)}%` : 0 }} />
                    </span>
                    <span className="sr-only">{total > 0 ? t('{share} of all earnings', { share: percent.format(r.earned / total) }) : ''}</span>
                  </td>
                  <td className="er-l er-c-trend"><Trend values={r.trend} /></td>
                  <td className="er-r er-c-data">{r.bytes > 0 ? fmtBytes(r.bytes) : '—'}</td>
                  <td className="er-r er-c-rate">{r.perGb === undefined ? '—' : fmtDVPNExact(r.perGb)}</td>
                  <td className="er-r" title={r.node && r.waiting === undefined ? t('The node could not be asked. Log in to its server, or start it.') : undefined}>
                    {r.waiting === undefined ? '—' : fmtDVPNExact(r.waiting)}
                  </td>
                  <td className="er-r" title={r.status?.revenueReadAt ? t('Read {when}', { when: relativeTime(r.status.revenueReadAt) }) : undefined}>
                    {r.node && canWithdraw(r.node) ? fmtDVPNExact(r.ready) : '—'}
                  </td>
                  <td className="er-r er-act">
                    {r.node && canWithdraw(r.node) && (
                      <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !(r.ready > 0.000001)}
                        title={r.ready > 0.000001 ? t('Withdraw {amount} tDVPN to your wallet', { amount: fmtDVPNExact(r.ready) }) : t('Nothing to withdraw yet.')}
                        onClick={(e) => {
                          e.stopPropagation();
                          onWithdraw(r.node!);
                        }}>
                        {t('Withdraw')}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {shown.length > 0 && <TablePager pager={pager} allowJump />}
    </section>
  );
}

// ─── Payouts ───

/** Copies a transaction signature; the tick shows for a moment. */
function CopyHash({ hash }: { hash: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    navigator.clipboard.writeText(hash).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      },
      (err: unknown) => console.warn('earnings: copy failed', err),
    );
  };
  return (
    <button type="button" className="er-copy" onClick={copy} title={copied ? t('Copied') : t('Copy the transaction signature')}
      aria-label={t('Copy transaction signature {hash}', { hash: shortAddr(hash, 5, 4) })}>
      <MIcon name={copied ? 'check' : 'content_copy'} size={13} />
    </button>
  );
}

function MonthsTable({ months }: { months: readonly EarningsMonth[] }) {
  const pager = usePager(months.length, 'earnings.months.pageSize');
  if (months.length === 0) return <p className="er-none er-none-pad">{t('Nothing is on record yet.')}</p>;
  return (
    <>
      <p className="er-attention">{t('Amounts in tDVPN. Unpaid at the end = unpaid at the start + earned − withdrawn.')}</p>
      <table className="tbl tbl-tall er-table er-payouts">
        <thead>
          <tr>
            <th scope="col" className="er-l">{t('Month')}</th>
            <th scope="col" className="er-r">{t('Unpaid at the start')}</th>
            <th scope="col" className="er-r">{t('Earned')}</th>
            <th scope="col" className="er-r">{t('Withdrawn')}</th>
            <th scope="col" className="er-r">{t('Unpaid at the end')}</th>
            <th scope="col" className="er-r er-c-data">{t('Data sold')}</th>
            <th scope="col" className="er-r er-c-data">{t('Nodes that earned')}</th>
          </tr>
        </thead>
        <tbody>
          {months.slice(pager.rowStart, pager.rowEnd).map((m) => {
            const [year, month] = m.month.split('-').map(Number);
            return (
              <tr key={m.month}>
                <td className="er-l"><span className="tbl-line er-name">{monthName.format(new Date(year, month - 1, 1))}</span></td>
                <td className="er-r">{fmtDVPNExact(m.opening)}</td>
                <td className="er-r"><bdi dir="ltr" className="er-credit">+{fmtDVPNExact(m.earned)}</bdi></td>
                <td className="er-r" title={m.payouts === 1 ? t('{count} withdrawal', { count: m.payouts }) : t('{count} withdrawals', { count: m.payouts })}><bdi dir="ltr">{m.paid > 0 ? `−${fmtDVPNExact(m.paid)}` : fmtDVPNExact(0)}</bdi></td>
                <td className="er-r er-strong">{fmtDVPNExact(m.closing)}</td>
                <td className="er-r er-c-data">{m.bytes > 0 ? fmtBytes(m.bytes) : '—'}</td>
                <td className="er-r er-c-data">{m.nodes}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <TablePager pager={pager} />
    </>
  );
}

type HistoryTab = 'payouts' | 'months';

function HistoryCard({ payouts, months, onExport }: { payouts: readonly Payout[]; months: readonly EarningsMonth[]; onExport: (what: EarningsExport) => void }) {
  const [tab, setTab] = useState<HistoryTab>('payouts');
  const pager = usePager(payouts.length, 'earnings.payouts.pageSize');
  return (
    <section className="card er-card" aria-label={t('Earnings history')}>
      <header className="card-header er-card-h">
        <Segmented label={t('Earnings history')} value={tab} onChange={setTab}
          options={[['payouts', t('Withdrawals'), payouts.length], ['months', t('By month'), months.length]]} />
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onExport(tab)}
          disabled={tab === 'payouts' ? payouts.length === 0 : months.length === 0}>
          <MIcon name="download" size={14} />{t('Export this table')}
        </button>
      </header>
      {tab === 'months' ? <MonthsTable months={months} /> : payouts.length === 0 ? (
        <p className="er-none er-none-pad">{t('No earnings were withdrawn in this range.')}</p>
      ) : (
        <table className="tbl tbl-tall er-table er-payouts">
          <thead>
            <tr>
              <th scope="col" className="er-l er-w-date">{t('Date & time')}</th>
              <th scope="col" className="er-l">{t('Node')}</th>
              <th scope="col" className="er-l er-w-kind">{t('Kind')}</th>
              <th scope="col" className="er-r er-w-amount">{t('Amount')}</th>
              <th scope="col" className="er-l er-w-tx">{t('Transaction')}</th>
            </tr>
          </thead>
          <tbody>
            {payouts.slice(pager.rowStart, pager.rowEnd).map((p) => (
              <tr key={p.id}>
                <td className="er-l">
                  <time dateTime={new Date(p.at).toISOString()}>
                    <span className="tbl-line">{day.format(p.at)}</span>
                    <span className="tbl-sub">{time.format(p.at)}</span>
                  </time>
                </td>
                <td className="er-l"><span className="tbl-line er-name" title={p.moniker}>{p.moniker}</span></td>
                <td className="er-l">{p.kind === 'sweep' ? t('Returned when the node was removed') : t('Withdrawal')}</td>
                <td className="er-r"><bdi dir="ltr" className="er-credit">+{fmtDVPNExact(p.amount)}</bdi> <small>tDVPN</small></td>
                <td className="er-l">
                  {p.txHash ? (
                    <span className="er-tx-cell">
                      <a className="er-tx" title={p.txHash} href={`https://explorer.solana.com/tx/${encodeURIComponent(p.txHash)}?cluster=devnet`} target="_blank" rel="noreferrer"
                        aria-label={t('View transaction {hash} on Solana Explorer', { hash: shortAddr(p.txHash, 5, 4) })}>
                        <span>{shortAddr(p.txHash, 5, 4)}</span><MIcon name="open_in_new" size={13} />
                      </a>
                      <CopyHash hash={p.txHash} />
                    </span>
                  ) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {tab === 'payouts' && payouts.length > 0 && <TablePager pager={pager} />}
    </section>
  );
}

// ─── Page ───

export function Earnings() {
  const { nodes, liveStatuses, refreshStatus, refreshNodes, navigate, pushToast } = useApp();
  const [range, setRangeState] = useState<EarningsRange>(savedRange);
  const [split, setSplit] = useState<EarningsSplit>('hosting');
  const [busy, setBusy] = useState(false);
  const { summary, rows: ledger, payouts, months, state, reload } = useEarningsData(range, split);

  const setRange = (next: EarningsRange) => {
    setRangeState(next);
    try {
      window.localStorage.setItem(RANGE_KEY, next);
    } catch (err) {
      console.warn('earnings: could not save the range', err);
    }
  };

  // The live status carries what is at the nodes now; it is pushed once a minute, and read here for
  // nodes this window has not seen yet.
  const ids = useMemo(() => nodes.map((n) => n.id).sort().join(','), [nodes]);
  useEffect(() => {
    const seen = useApp.getState().liveStatuses;
    for (const id of ids.split(',').filter(Boolean)) {
      if (!seen[id]) void refreshStatus(id).catch((err: unknown) => console.warn('earnings: status read failed', id, err));
    }
  }, [ids, refreshStatus]);

  /** The share of a payment the node keeps; 1 while the fee rate is unknown. */
  const keep = summary?.feeBps === undefined ? 1 : 1 - summary.feeBps / 10_000;
  const rows = useMemo(() => buildRows(ledger, nodes, liveStatuses, keep), [ledger, nodes, liveStatuses, keep]);
  const now = useMemo(() => {
    const active = nodes.filter((n) => n.registeredOnChain && !n.removalStage);
    const asked = active.filter((n) => liveStatuses[n.id]?.uncollectedDVPN !== undefined);
    return {
      active: active.length,
      asked: asked.length,
      payers: asked.length ? asked.reduce((sum, n) => sum + (liveStatuses[n.id]?.payers ?? 0), 0) : undefined,
      waiting: asked.reduce((sum, n) => sum + (liveStatuses[n.id]?.uncollectedDVPN ?? 0), 0) * keep,
      ready: nodes.filter(canWithdraw).reduce((sum, n) => sum + withdrawable(n, liveStatuses), 0),
      holding: nodes.filter((n) => canWithdraw(n) && withdrawable(n, liveStatuses) > 0.000001).length,
      remembered: nodes.some((n) => liveStatuses[n.id]?.revenueReadAt),
    };
  }, [nodes, liveStatuses, keep]);
  const claimable = useMemo(() => claimableNodes(nodes, liveStatuses), [nodes, liveStatuses]);
  const claimTotal = claimable.reduce((sum, n) => sum + withdrawable(n, liveStatuses), 0);

  const withdraw = async (targets: readonly DeployedNode[]) => {
    setBusy(true);
    try {
      if (await claimFrom(targets)) reload();
    } finally {
      setBusy(false);
    }
  };

  const refresh = () => {
    reload();
    void refreshNodes();
    for (const n of nodes) void refreshStatus(n.id).catch((err: unknown) => console.warn('earnings: status read failed', n.id, err));
  };

  const exportCsv = async (what: EarningsExport = 'earnings') => {
    try {
      const res = await window.api.earnings.exportCsv(range, what);
      if (res.ok) pushToast({ title: t('Earnings exported'), body: res.path, tone: 'success' });
      else if (!res.cancelled) pushToast({ title: t('Could not export the earnings'), body: res.error, tone: 'error' });
    } catch (err) {
      pushToast({ title: t('Could not export the earnings'), body: (err as Error).message, tone: 'error' });
    }
  };

  const header = (
    <PageHeader title={t('Earnings')} right={<>
      <Segmented label={t('Time range')} value={range} onChange={setRange} options={EARNINGS_RANGES.map((r) => [r, t(RANGE_LABEL[r])] as const)} />
      <button type="button" className="btn btn-secondary" onClick={refresh} title={t('Read the nodes and the chain again')}>
        <MIcon name="refresh" size={15} />{t('Refresh')}
      </button>
      <button type="button" className="btn btn-secondary" onClick={() => void exportCsv()} title={t('Save earnings per node per day as a CSV file')}>
        <MIcon name="download" size={15} />{t('Export CSV')}
      </button>
      {/* With no nodes the page's one main action is Deploy node. */}
      {nodes.length > 0 && (
        <button type="button" className="btn btn-primary" disabled={busy || claimable.length === 0} onClick={() => void withdraw(claimable)}
          title={claimable.length === 0 ? t('Nothing to withdraw yet.') : undefined}>
          <MIcon name={busy ? 'hourglass_top' : 'payments'} size={15} />
          {busy ? t('Withdrawing…') : claimable.length ? t('Claim all ({totalClaimable})', { totalClaimable: fmtDVPNExact(claimTotal) }) : t('Claim all')}
        </button>
      )}
    </>} />
  );

  if (!summary) {
    return (
      <div className="er-page">
        {header}
        {state === 'error' ? (
          <div className="card">
            <div className="empty-state">
              <MIcon name="error" size={24} />
              <div className="empty-state-title">{t('The earnings could not be read')}</div>
              <button type="button" className="btn btn-secondary" onClick={reload}>{t('Retry')}</button>
            </div>
          </div>
        ) : (
          <>
            <Skeleton height={104} />
            <Skeleton height={320} />
            <Skeleton height={240} />
          </>
        )}
      </div>
    );
  }

  if (nodes.length === 0 && rows.length === 0 && payouts.length === 0 && !(summary.lifetime > 0)) {
    return (
      <div className="er-page">
        {header}
        <div className="card">
          <div className="empty-state">
            <span className="er-empty-icon"><MIcon name="paid" size={24} /></span>
            <div className="empty-state-title">{t('No earnings yet')}</div>
            <div className="empty-state-body">{t('Deploy a node to start earning tDVPN. What it earns is recorded here from its first payment.')}</div>
            <button type="button" className="btn btn-primary" onClick={() => navigate({ name: 'deploy-local' })}>{t('Deploy node')}</button>
          </div>
        </div>
      </div>
    );
  }

  const change = changeAgainst(summary.earned, summary.previousEarned);
  const earnedCaption =
    change === undefined
      ? summary.previousEarned === 0 && summary.earned > 0
        ? t('Nothing in the period before')
        : summary.firstAt
          ? t('On record since {date}', { date: day.format(summary.firstAt) })
          : t('No reading yet')
      : Math.abs(change) < 0.005
        ? t('Same as the period before')
        : change > 0
          ? t('{change} more than the period before', { change: percent.format(change) })
          : t('{change} less than the period before', { change: percent.format(-change) });

  return (
    <div className="er-page">
      {header}

      {state === 'error' && (
        <p className="er-stale" role="status">
          <MIcon name="error" size={15} />
          <span>{summary.updatedAt ? t('The earnings could not be read again. These figures are from {when}.', { when: relativeTime(new Date(summary.updatedAt).toISOString()) }) : t('The earnings could not be read again. These figures may be old.')}</span>
          <button type="button" className="er-link" onClick={reload}>{t('Retry')}</button>
        </p>
      )}

      <section className="er-strip" aria-label={t('Earnings summary')}>
        <Figure label={t('Earned')} value={fmtDVPNExact(summary.earned)} caption={earnedCaption} tone={change === undefined || Math.abs(change) < 0.005 ? undefined : change > 0 ? 'good' : 'bad'} />
        <Figure label={t('Not collected yet')} value={now.asked > 0 ? fmtDVPNExact(now.waiting) : '—'}
          caption={now.active === 0 ? t('No running nodes') : now.asked === now.active ? (summary.feeBps === undefined ? t('Paid by users, before the protocol fee') : t('Paid by users, still at the nodes')) : t('{unread} of {active} nodes could not be asked', { unread: now.active - now.asked, active: now.active })} />
        <Figure label={t('Ready to withdraw')} value={nodes.length ? fmtDVPNExact(now.ready) : '—'}
          caption={now.remembered ? t('Solana could not be read, last known value') : now.holding === 0 ? t('Nothing to withdraw yet.') : now.holding === 1 ? t('On {count} node', { count: now.holding }) : t('On {count} nodes', { count: now.holding })} />
        <Figure label={t('Withdrawn')} value={fmtDVPNExact(summary.paid)}
          caption={summary.payouts === 1 ? t('{count} withdrawal', { count: summary.payouts }) : t('{count} withdrawals', { count: summary.payouts })} />
      </section>

      <div className="er-grid">
        <section className="card er-card" aria-labelledby="er-chart-title">
          <header className="card-header er-card-h">
            <h2 className="card-title" id="er-chart-title">{t('Earnings over time')}</h2>
            <Segmented label={t('Split the chart by')} value={split} onChange={setSplit}
              options={[['hosting', t('Hosting')], ['country', t('Country')], ['none', t('Total')]]} />
          </header>
          <div className="er-card-b">
            <EarningsChart summary={summary} note={summary.updatedAt ? t('Updated {when}', { when: relativeTime(new Date(summary.updatedAt).toISOString()) }) : undefined} />
          </div>
          <BusiestHours hours={summary.hours} />
        </section>
        <Breakdown rows={rows} summary={summary} payers={now.payers} />
      </div>

      <NodesCard rows={rows} total={summary.earned} busy={busy} onWithdraw={(n) => void withdraw([n])} />
      <HistoryCard payouts={payouts} months={months} onExport={(what) => void exportCsv(what)} />
    </div>
  );
}
