import type Database from 'better-sqlite3';
import { log } from './logger';
import { getDB } from './metrics';
import { readStore } from './store';
import { readProgramParams } from './chain-read';
import { NO_LEDGER, fileReading, fileSample, fileWithdrawal, slotOf, type LedgerState } from '../../shared/earned';
import { bucketFor, bucketStart, buildBars, nextBucket, previousWindow, rangeWindow, topKeys, type SeriesPoint, type TimeWindow } from '../../shared/earnings-range';
import {
  EARNINGS_RANGES,
  EARNINGS_SPLITS,
  type AppEvent,
  type DeployedNode,
  type EarningsNodeRow,
  type EarningsQuery,
  type EarningsRange,
  type EarningsSummary,
  type NodeDeployTarget,
  type Payout,
  type PayoutKind,
  EARNINGS_EXPORTS,
  TREND_STEPS,
  type EarningsExport,
  type EarningsMonth,
} from '../../shared/types';

/**
 * The earnings ledger: what every node earned and when, and every payout to the wallet.
 *
 * The chain keeps only what a node holds NOW, so history has to be recorded as it happens: each
 * reading's increase is filed under the quarter hour it was read in (`earn_slots`). Unlike the raw
 * samples in metrics.ts, the ledger is kept when a node is removed, so totals never drop.
 *
 *   earn_slots    node, quarter hour → base units earned, bytes served, gap flag
 *   earn_state    node → running total (the EarnedState of shared/earned.ts) and last reading time
 *   earn_nodes    node → name, country, hosting, server; kept after removal
 *   earn_payouts  every transfer of earnings out of a node
 *
 * Amounts are stored in base units and returned in display tDVPN. Display only: nothing here
 * signs or decides a transaction.
 */

const BASE = 1_000_000;
const display = (base: number): number => base / BASE;

type NodeMeta = Pick<DeployedNode, 'id' | 'moniker' | 'name' | 'country' | 'target' | 'host'>;

// ─── Tables ───

let ready: Database.Database | null = null;

function db(): Database.Database | null {
  if (ready) return ready;
  const handle = getDB();
  if (!handle) return null;
  try {
    handle.exec(`
      CREATE TABLE IF NOT EXISTS earn_slots (
        node_id TEXT    NOT NULL,
        slot_ts INTEGER NOT NULL,
        earned  INTEGER NOT NULL DEFAULT 0,
        bytes   INTEGER NOT NULL DEFAULT 0,
        gap     INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, slot_ts)
      );
      CREATE INDEX IF NOT EXISTS idx_earn_slots_ts ON earn_slots(slot_ts);
      CREATE TABLE IF NOT EXISTS earn_state (
        node_id    TEXT PRIMARY KEY,
        total      INTEGER NOT NULL DEFAULT 0,
        last       INTEGER NOT NULL DEFAULT 0,
        zero_since INTEGER NOT NULL DEFAULT 0,
        last_at    INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS earn_nodes (
        node_id    TEXT PRIMARY KEY,
        moniker    TEXT NOT NULL DEFAULT '',
        country    TEXT,
        target     TEXT,
        host       TEXT,
        first_ts   INTEGER NOT NULL,
        removed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS earn_payouts (
        id      TEXT PRIMARY KEY,
        node_id TEXT    NOT NULL,
        ts      INTEGER NOT NULL,
        amount  INTEGER NOT NULL,
        tx      TEXT,
        kind    TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_earn_payouts_ts ON earn_payouts(ts);
      CREATE TABLE IF NOT EXISTS earn_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS earn_days (
        node_id TEXT NOT NULL,
        day_ts INTEGER NOT NULL,
        earned INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,
        gap INTEGER NOT NULL DEFAULT 0,
        last_slot INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, day_ts)
      );
      CREATE INDEX IF NOT EXISTS idx_earn_days_ts ON earn_days(day_ts);
      CREATE TABLE IF NOT EXISTS earn_dayhours (day_ts INTEGER NOT NULL, hour INTEGER NOT NULL, earned INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day_ts, hour));
    `);
    const columns = handle.prepare("SELECT name FROM pragma_table_info('earn_state')").all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === 'last_fees')) handle.exec('ALTER TABLE earn_state ADD COLUMN last_fees INTEGER NOT NULL DEFAULT -1');
    backfillSamples(handle);
    if (!metaGet(handle, 'first_ts_v2')) {
      // first_ts once held the node's creation time. It is the time of the first reading: the first
      // amount on record when there is one, else unknown (0) until the next reading sets it.
      handle.exec(`UPDATE earn_nodes SET first_ts = COALESCE((SELECT MIN(t) FROM (
        SELECT MIN(slot_ts) t FROM earn_slots s WHERE s.node_id = earn_nodes.node_id
        UNION ALL SELECT MIN(ts) FROM node_samples m WHERE m.node_id = earn_nodes.node_id)), 0)`);
      metaSet(handle, 'first_ts_v2', '1');
    }
    if (!daysInStep(handle)) rebuildDays(handle);
    ready = handle;
    return ready;
  } catch (err) {
    log.error('earnings ledger unavailable', { err: (err as Error).message });
    return null;
  }
}

const metaGet = (handle: Database.Database, key: string): string | undefined =>
  (handle.prepare('SELECT value FROM earn_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;

const metaSet = (handle: Database.Database, key: string, value: string): void => {
  handle.prepare('INSERT OR REPLACE INTO earn_meta (key, value) VALUES (?, ?)').run(key, value);
};

// ─── Writes ───

const SLOT_ADD = `INSERT INTO earn_slots (node_id, slot_ts, earned, bytes, gap) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(node_id, slot_ts) DO UPDATE SET earned = earned + excluded.earned, bytes = bytes + excluded.bytes, gap = MAX(gap, excluded.gap)`;
const DAY_ADD = `INSERT INTO earn_days (node_id, day_ts, earned, bytes, gap, last_slot) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(node_id, day_ts) DO UPDATE SET earned = earned + excluded.earned, bytes = bytes + excluded.bytes, gap = MAX(gap, excluded.gap), last_slot = MAX(last_slot, excluded.last_slot)`;
const HOUR_ADD = 'INSERT INTO earn_dayhours (day_ts, hour, earned) VALUES (?, ?, ?) ON CONFLICT(day_ts, hour) DO UPDATE SET earned = earned + excluded.earned';

/**
 * One amount into the ledger. The quarter hours are the record; the same amount also goes into the
 * totals per local day (earn_days, earn_dayhours), which long ranges are read from: a fleet of a
 * thousand nodes files millions of quarter hours in a few months. Call inside a transaction.
 */
function addSlot(handle: Database.Database, nodeId: string, slot: number, earned: number, bytes: number, gap: boolean): void {
  const day = bucketStart(slot, 'day');
  handle.prepare(SLOT_ADD).run(nodeId, slot, earned, bytes, gap ? 1 : 0);
  handle.prepare(DAY_ADD).run(nodeId, day, earned, bytes, gap ? 1 : 0, earned > 0 ? slot : 0);
  if (earned > 0) handle.prepare(HOUR_ADD).run(day, new Date(slot).getHours(), earned);
}

const timeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || String(new Date().getTimezoneOffset());

/** The day totals were built in this time zone and add up to the quarter hours. */
function daysInStep(handle: Database.Database): boolean {
  if (metaGet(handle, 'days_zone') !== timeZone()) return false;
  const sum = (table: string): { e: number; b: number } =>
    handle.prepare(`SELECT COALESCE(SUM(earned), 0) e, COALESCE(SUM(bytes), 0) b FROM ${table}`).get() as { e: number; b: number };
  const [slots, days] = [sum('earn_slots'), sum('earn_days')];
  return slots.e === days.e && slots.b === days.b;
}

/** Build the day totals again from the quarter hours: first run, or the computer moved to another time zone. */
function rebuildDays(handle: Database.Database): void {
  type Day = { e: number; b: number; g: number; last: number };
  const nodes = new Map<string, Map<number, Day>>();
  const hours = new Map<number, number[]>();
  const where = new Map<number, { day: number; hour: number }>();
  const slots = handle.prepare('SELECT node_id id, slot_ts ts, earned e, bytes b, gap g FROM earn_slots').iterate() as IterableIterator<{ id: string; ts: number; e: number; b: number; g: number }>;
  for (const r of slots) {
    let at = where.get(r.ts);
    if (!at) where.set(r.ts, (at = { day: bucketStart(r.ts, 'day'), hour: new Date(r.ts).getHours() }));
    let days = nodes.get(r.id);
    if (!days) nodes.set(r.id, (days = new Map()));
    let d = days.get(at.day);
    if (!d) days.set(at.day, (d = { e: 0, b: 0, g: 0, last: 0 }));
    d.e += r.e;
    d.b += r.b;
    d.g = Math.max(d.g, r.g);
    if (r.e > 0) {
      d.last = Math.max(d.last, r.ts);
      let h = hours.get(at.day);
      if (!h) hours.set(at.day, (h = NO_HOURS()));
      h[at.hour] += r.e;
    }
  }
  handle.transaction(() => {
    handle.exec('DELETE FROM earn_days; DELETE FROM earn_dayhours;');
    const day = handle.prepare('INSERT INTO earn_days (node_id, day_ts, earned, bytes, gap, last_slot) VALUES (?, ?, ?, ?, ?, ?)');
    for (const [id, days] of nodes) for (const [ts, d] of days) day.run(id, ts, d.e, d.b, d.g, d.last);
    const hour = handle.prepare('INSERT INTO earn_dayhours (day_ts, hour, earned) VALUES (?, ?, ?)');
    for (const [ts, h] of hours) h.forEach((e, i) => e > 0 && hour.run(ts, i, e));
    metaSet(handle, 'days_zone', timeZone());
  })();
  if (nodes.size) log.info('earnings day totals built', { nodes: nodes.size });
}

/** For tests that fill the quarter hours directly. */
export function rebuildEarningsDays(): void {
  const handle = db();
  if (handle) rebuildDays(handle);
}

const NO_HOURS = (): number[] => Array.from({ length: 24 }, () => 0);

const STATE_SAVE = 'INSERT OR REPLACE INTO earn_state (node_id, total, last, zero_since, last_at, last_fees) VALUES (?, ?, ?, ?, ?, ?)';
const saveState = (handle: Database.Database, nodeId: string, s: LedgerState): void => {
  handle.prepare(STATE_SAVE).run(nodeId, s.total, s.last, s.zeroSince ? 1 : 0, s.lastAt, s.fees);
};

/** The chain slot of the newest reading filed per node: an answer from a lagging RPC server is older and is dropped. */
const lastSlots = new Map<string, number>();
/** Nodes whose first reading time is already on record (this run). */
const firstSeen = new Set<string>();
/** Nodes removed in this run, and when: a status check still in flight must not bring them back. */
const removedNow = new Map<string, number>();
/** A check that was running when its node was removed ends within this time. A reading after it means the node was added again. */
const LATE_CHECK_MS = 3 * 60_000;
/** The program's fee rate, once read. */
let feeRateBps: number | undefined;

/** The program's fee rate in basis points, as last read from the chain. */
export function noteFeeRate(bps: number): void {
  if (Number.isFinite(bps) && bps >= 0) feeRateBps = bps;
}

const states = new Map<string, { state: LedgerState; savedAt: number }>();
const knownMeta = new Map<string, string>();
/** A reading that changes nothing is saved at most this often; its time is only needed to spot a gap after a restart. */
const IDLE_SAVE_MS = 10 * 60_000;

function loadState(handle: Database.Database, nodeId: string): LedgerState {
  const cached = states.get(nodeId);
  if (cached) return cached.state;
  const r = handle.prepare('SELECT total, last, zero_since z, last_at a, last_fees f FROM earn_state WHERE node_id = ?').get(nodeId) as
    | { total: number; last: number; z: number; a: number; f: number }
    | undefined;
  const state: LedgerState = r ? { total: r.total, last: r.last, zeroSince: Boolean(r.z), lastAt: r.a, fees: r.f } : NO_LEDGER;
  states.set(nodeId, { state, savedAt: r ? r.a : 0 });
  return state;
}

function saveNode(handle: Database.Database, node: NodeMeta, ts: number): void {
  const moniker = node.moniker || node.name || '';
  const sig = [moniker, node.country ?? '', node.target, node.host ?? ''].join('\u0000');
  if (knownMeta.get(node.id) === sig) return;
  handle
    .prepare(
      `INSERT INTO earn_nodes (node_id, moniker, country, target, host, first_ts) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET moniker = excluded.moniker, country = excluded.country, target = excluded.target, host = excluded.host`,
    )
    .run(node.id, moniker, node.country?.toUpperCase() ?? null, node.target, node.host ?? null, ts);
  knownMeta.set(node.id, sig);
}

/**
 * File a reading of the node's on-chain revenue (base units), taken now. Returns everything the
 * node has earned on record, in base units; undefined when the ledger is unavailable. Safe to call
 * from every status check: the same value twice adds nothing.
 */
export function recordReading(node: NodeMeta, ts: number, revenue: number, read: { slot?: number; fees?: number; raiseOnly?: boolean } = {}): number | undefined {
  const handle = db();
  if (!handle) return undefined;
  try {
    const before = loadState(handle, node.id);
    const removedAt = removedNow.get(node.id);
    if (removedAt !== undefined) {
      // Removed while this check was running: the removal filed the last reading itself.
      if (ts - removedAt < LATE_CHECK_MS) return before.total;
      // Read again long after: the node was added back under the same id (Reconnect server).
      removedNow.delete(node.id);
      handle.prepare('UPDATE earn_nodes SET removed_at = NULL WHERE node_id = ?').run(node.id);
    }
    // A reading with no chain slot (taken through the node image) cannot be told from an old answer when it is lower.
    if (read.raiseOnly && revenue < before.last) return before.total;
    if (read.slot !== undefined) {
      const newest = lastSlots.get(node.id);
      // An older view of the chain than one already filed: counting it would add a withdrawn amount again.
      if (newest !== undefined && read.slot < newest) return before.total;
      lastSlots.set(node.id, read.slot);
    }
    const { state, entry } = fileReading(before, ts, revenue, { fees: read.fees, feeBps: feeRateBps });
    const changed = state.total !== before.total || state.last !== before.last || state.zeroSince !== before.zeroSince || state.fees !== before.fees;
    const savedAt = states.get(node.id)?.savedAt ?? 0;
    if (changed || ts - savedAt > IDLE_SAVE_MS) {
      handle.transaction(() => {
        saveNode(handle, node, ts);
        if (!firstSeen.has(node.id)) {
          handle.prepare('UPDATE earn_nodes SET first_ts = ? WHERE node_id = ? AND first_ts = 0').run(ts, node.id);
          firstSeen.add(node.id);
        }
        if (entry) addSlot(handle, node.id, entry.slot, entry.earned, 0, entry.gap);
        saveState(handle, node.id, state);
      })();
      states.set(node.id, { state, savedAt: ts });
    } else {
      states.set(node.id, { state, savedAt });
    }
    return state.total;
  } catch (err) {
    log.debug('earnings reading not saved', { id: node.id, err: (err as Error).message });
    return undefined;
  }
}

/**
 * This app just withdrew the node's revenue (all of it: the program pays out the whole amount). The
 * next reading then starts from zero, so earnings collected since are counted and the withdrawn amount is not. Readings
 * of the chain as it was up to `slot` are dropped from here on: they still show the old amount.
 */
export function recordWithdrawal(nodeId: string, slot?: number): void {
  const handle = db();
  if (!handle) return;
  try {
    const state = fileWithdrawal(loadState(handle, nodeId));
    saveState(handle, nodeId, state);
    states.set(nodeId, { state, savedAt: Date.now() });
    if (slot !== undefined) lastSlots.set(nodeId, Math.max(lastSlots.get(nodeId) ?? 0, slot + 1));
  } catch (err) {
    log.warn('withdrawal not filed in the earnings ledger', { id: nodeId, err: (err as Error).message });
  }
}

/** Everything the node has earned on record, in base units, without a new reading. */
export function lifetimeEarned(nodeId: string): number | undefined {
  const handle = db();
  if (!handle) return undefined;
  try {
    return loadState(handle, nodeId).total;
  } catch (err) {
    log.debug('earnings total not read', { id: nodeId, err: (err as Error).message });
    return undefined;
  }
}

/** Earned on record and not yet paid out, in display tDVPN; undefined when the ledger is unavailable. */
export function unpaidEarned(nodeId: string): number | undefined {
  const handle = db();
  if (!handle) return undefined;
  try {
    const paid = (handle.prepare('SELECT COALESCE(SUM(amount), 0) a FROM earn_payouts WHERE node_id = ?').get(nodeId) as { a: number }).a;
    return Math.max(0, display(loadState(handle, nodeId).total - paid));
  } catch (err) {
    log.debug('unpaid earnings not read', { id: nodeId, err: (err as Error).message });
    return undefined;
  }
}

/** Bytes the node served since the last poll. */
export function recordTraffic(nodeId: string, ts: number, bytes: number): void {
  if (!(bytes > 0)) return;
  const handle = db();
  if (!handle) return;
  try {
    handle.transaction(() => addSlot(handle, nodeId, slotOf(ts), 0, Math.round(bytes), false))();
  } catch (err) {
    log.debug('earnings traffic not saved', { id: nodeId, err: (err as Error).message });
  }
}

export interface PayoutRecord {
  /** Stable id: recording the same payout twice keeps one row. */
  id: string;
  node: NodeMeta;
  at: number;
  /** Display tDVPN. */
  amountDVPN: number;
  txHash?: string;
  kind: PayoutKind;
}

/** Earnings that left a node: a withdrawal, or the part of a removal sweep beyond the bond. */
export function recordPayout(p: PayoutRecord): void {
  if (!(p.amountDVPN > 0)) return;
  const handle = db();
  if (!handle) return;
  try {
    handle.transaction(() => {
      if (!handle.prepare('SELECT 1 FROM earn_nodes WHERE node_id = ?').get(p.node.id)) saveNode(handle, p.node, p.at);
      handle
        .prepare('INSERT OR IGNORE INTO earn_payouts (id, node_id, ts, amount, tx, kind) VALUES (?, ?, ?, ?, ?, ?)')
        .run(p.id, p.node.id, p.at, Math.round(p.amountDVPN * BASE), p.txHash ?? null, p.kind);
    })();
  } catch (err) {
    log.warn('payout not recorded', { id: p.node.id, err: (err as Error).message });
  }
}

/** The node left this app. Its ledger stays; only the record of when it left is added. */
export function markRemoved(nodeId: string, at = Date.now()): void {
  removedNow.set(nodeId, at);
  states.delete(nodeId);
  knownMeta.delete(nodeId);
  const handle = db();
  if (!handle) return;
  try {
    handle.prepare('UPDATE earn_nodes SET removed_at = ? WHERE node_id = ? AND removed_at IS NULL').run(at, nodeId);
  } catch (err) {
    log.debug('earnings removal not saved', { id: nodeId, err: (err as Error).message });
  }
}

// ─── One-time import of what was recorded before the ledger existed ───

/** The raw samples of metrics.ts, folded the way readings are filed now. Runs once. */
function backfillSamples(handle: Database.Database): void {
  if (metaGet(handle, 'samples_imported')) return;
  // One node at a time: sqlite cannot write while a read of the same connection is still open.
  const ids = (handle.prepare('SELECT DISTINCT node_id id FROM node_samples').all() as Array<{ id: string }>).map((r) => r.id);
  const samples = handle.prepare('SELECT ts, earnings_udvpn e, transfer_in i, transfer_out o FROM node_samples WHERE node_id = ? ORDER BY ts');
  let nodes = 0;
  handle.transaction(() => {
    for (const id of ids) {
      const rows = samples.all(id) as Array<{ ts: number; e: number; i: number | null; o: number | null }>;
      if (!rows.length) continue;
      let state = NO_LEDGER;
      for (const r of rows) {
        const filed = fileSample(state, r.ts, r.e);
        state = filed.state;
        const bytes = (r.i ?? 0) + (r.o ?? 0);
        if (filed.entry || bytes > 0) addSlot(handle, id, filed.entry?.slot ?? slotOf(r.ts), filed.entry?.earned ?? 0, bytes, Boolean(filed.entry?.gap));
      }
      saveState(handle, id, state);
      handle.prepare('INSERT OR IGNORE INTO earn_nodes (node_id, first_ts) VALUES (?, ?)').run(id, rows[0].ts);
      nodes++;
    }
    metaSet(handle, 'samples_imported', String(Date.now()));
  })();
  if (nodes) log.info('earnings ledger built from saved samples', { nodes });
}

const titleMoniker = (e: AppEvent): string =>
  /^Revenue withdrawn from (.+)$/.exec(e.title)?.[1] ?? /^Swept (.+)'s key back to the wallet$/.exec(e.title)?.[1] ?? '';

let prepared: Promise<void> | undefined;

/**
 * Names of the nodes in the store, and the payouts the event log still holds. The node part runs at
 * every start (names change); the payouts are imported once.
 */
export function prepareEarnings(): Promise<void> {
  prepared ??= (async () => {
    const handle = db();
    if (!handle) return;
    try {
      const store = await readStore();
      const importPayouts = !metaGet(handle, 'events_imported');
      handle.transaction(() => {
        const managed = new Set(store.nodes.map((n) => n.id));
        // The time of the first reading is not known yet (0): a node's creation time is not when it was first read.
        for (const n of store.nodes) saveNode(handle, n, 0);
        const back = handle.prepare('UPDATE earn_nodes SET removed_at = NULL WHERE node_id = ? AND removed_at IS NOT NULL');
        for (const id of managed) if (!removedNow.has(id)) back.run(id);
        // On record but no longer in the app (its samples were imported after it was removed): it is a removed node.
        const open = handle.prepare('SELECT node_id id FROM earn_nodes WHERE removed_at IS NULL').all() as Array<{ id: string }>;
        const gone = handle.prepare('UPDATE earn_nodes SET removed_at = COALESCE((SELECT NULLIF(last_at, 0) FROM earn_state st WHERE st.node_id = earn_nodes.node_id), ?) WHERE node_id = ?');
        for (const { id } of open) if (!managed.has(id)) gone.run(Date.now(), id);
        if (!importPayouts) return;
        // Nodes with nothing on record: removed before the ledger existed.
        const unknown = new Set<string>();
        const bonded = new Set(store.events.filter((e) => e.kind === 'bond-withdrawn' && e.relatedNodeId).map((e) => e.relatedNodeId!));
        const unpaid = handle.prepare('SELECT COALESCE((SELECT total FROM earn_state WHERE node_id = ?), 0) - COALESCE((SELECT SUM(amount) FROM earn_payouts WHERE node_id = ?), 0) u');
        // Oldest first, so each payout is held to what the node had earned and not yet paid at that point.
        const events = [...store.events].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
        for (const e of events) {
          const kind: PayoutKind | undefined = e.kind === 'withdraw-sent' ? 'withdraw' : e.kind === 'funds-swept' ? 'sweep' : undefined;
          if (!kind || !e.relatedNodeId || !(e.amountDVPN && e.amountDVPN > 0)) continue;
          const at = Date.parse(e.timestamp);
          const wanted = Math.round(e.amountDVPN * BASE);
          if (!managed.has(e.relatedNodeId) && (unknown.has(e.relatedNodeId) || !handle.prepare('SELECT 1 FROM earn_state WHERE node_id = ?').get(e.relatedNodeId))) {
            // A revenue withdrawal of a node that was never read: the withdrawal is the only proof of
            // what it earned, so the same amount goes on record as earned at that moment (a striped bar).
            unknown.add(e.relatedNodeId);
            // A sweep also brings back funding (a failed deploy). It is earnings only when the node's bond came
            // back too: the node was registered, and the event's amount is already what was swept beyond the bond.
            if (kind === 'withdraw' || bonded.has(e.relatedNodeId)) {
              const s = loadState(handle, e.relatedNodeId);
              const state: LedgerState = { ...s, total: s.total + wanted, lastAt: Math.max(s.lastAt, at) };
              addSlot(handle, e.relatedNodeId, slotOf(at), wanted, 0, true);
              saveState(handle, e.relatedNodeId, state);
              states.set(e.relatedNodeId, { state, savedAt: Date.now() });
            }
          }
          if (!managed.has(e.relatedNodeId)) {
            // A node removed before the ledger existed: its name is only in the event's title.
            handle
              .prepare('INSERT OR IGNORE INTO earn_nodes (node_id, moniker, first_ts, removed_at) VALUES (?, ?, ?, ?)')
              .run(e.relatedNodeId, titleMoniker(e), 0, at);
          }
          // A node key can also hold funding that came back; only what the ledger has as earned and unpaid is a payout.
          // A sweep counts only for a node that earned.
          if (kind === 'sweep' && !(loadState(handle, e.relatedNodeId).total > 0)) continue;
          const amount = Math.min(wanted, (unpaid.get(e.relatedNodeId, e.relatedNodeId) as { u: number }).u);
          if (!(amount > 0)) continue;
          // The same id a live payout gets (its transaction), so one payout is never kept twice.
          handle
            .prepare('INSERT OR IGNORE INTO earn_payouts (id, node_id, ts, amount, tx, kind) VALUES (?, ?, ?, ?, ?, ?)')
            .run(e.txHash ?? e.id, e.relatedNodeId, at, amount, e.txHash ?? null, kind);
        }
        metaSet(handle, 'events_imported', String(Date.now()));
      })();
    } catch (err) {
      prepared = undefined;
      log.warn('earnings ledger could not be prepared', { err: (err as Error).message });
    }
  })();
  return prepared;
}

// ─── Reads ───

const KEY_SQL: Record<NonNullable<EarningsQuery['split']>, string> = {
  hosting: "CASE WHEN n.target = 'local' THEN 'local' ELSE 'cloud' END",
  country: "COALESCE(NULLIF(n.country, ''), '??')",
  none: "'all'",
};

function firstRecorded(handle: Database.Database, nodeId?: string): number | undefined {
  const r = handle
    .prepare(`SELECT MIN(first_ts) t FROM earn_nodes WHERE first_ts > 0${nodeId ? ' AND node_id = ?' : ''}`)
    .get(...(nodeId ? [nodeId] : [])) as { t: number | null };
  return r.t ?? undefined;
}

/**
 * A long window cut at local midnights: the whole days in the middle are read from the day totals,
 * the two ends from the quarter hours. Undefined for a short window, which is read from the quarter hours.
 */
function cut(w: TimeWindow): { head: TimeWindow; days: TimeWindow; tail: TimeWindow } | undefined {
  const first = bucketStart(w.start, 'day') === w.start ? w.start : nextBucket(w.start, 'day');
  const last = bucketStart(w.end, 'day');
  if (last - first < 2 * 86_400_000) return undefined;
  return { head: { start: w.start, end: first }, days: { start: first, end: last }, tail: { start: last, end: w.end } };
}

function sumIn(handle: Database.Database, w: TimeWindow, nodeId?: string): { earned: number; bytes: number } {
  const from = (table: string, column: string, x: TimeWindow): { e: number; b: number } =>
    handle
      .prepare(`SELECT COALESCE(SUM(earned), 0) e, COALESCE(SUM(bytes), 0) b FROM ${table} WHERE ${column} >= ? AND ${column} < ?${nodeId ? ' AND node_id = ?' : ''}`)
      .get(x.start, x.end, ...(nodeId ? [nodeId] : [])) as { e: number; b: number };
  const parts = nodeId ? undefined : cut(w);
  const sums = parts ? [from('earn_slots', 'slot_ts', parts.head), from('earn_days', 'day_ts', parts.days), from('earn_slots', 'slot_ts', parts.tail)] : [from('earn_slots', 'slot_ts', w)];
  return { earned: sums.reduce((a, r) => a + r.e, 0), bytes: sums.reduce((a, r) => a + r.b, 0) };
}

const EMPTY = (range: EarningsRange, now: number): EarningsSummary => ({
  hours: NO_HOURS(),
  coversRange: false,
  range, start: now, end: now, bucket: 'day', keys: [], bars: [], earned: 0, bytes: 0, paid: 0, payouts: 0, lifetime: 0,
});

/** Totals and chart bars of a range. `now` is a parameter so tests can fix the clock. */
export function earningsSummary(q: EarningsQuery, now = Date.now()): EarningsSummary {
  const handle = db();
  if (!handle) return EMPTY(q.range, now);
  const split = q.split ?? 'hosting';
  const one = q.nodeId ? [q.nodeId] : [];
  const firstAt = firstRecorded(handle, q.nodeId);
  const firstEarning = (handle
    .prepare(`SELECT MIN(slot_ts) t FROM earn_slots WHERE earned > 0${q.nodeId ? ' AND node_id = ?' : ''}`)
    .get(...one) as { t: number | null }).t ?? undefined;
  const window = rangeWindow(q.range, now, firstEarning ?? firstAt);
  const bucket = bucketFor(window);

  type Point = { ts: number; k: string; e: number; g: number };
  const read = (table: string, column: string, w: TimeWindow): Point[] =>
    handle
      .prepare(
        `SELECT s.${column} ts, ${KEY_SQL[split]} k, SUM(s.earned) e, MAX(s.gap) g
         FROM ${table} s LEFT JOIN earn_nodes n ON n.node_id = s.node_id
         WHERE s.${column} >= ? AND s.${column} < ? AND s.earned > 0${q.nodeId ? ' AND s.node_id = ?' : ''}
         GROUP BY s.${column}, k`,
      )
      .all(w.start, w.end, ...one) as Point[];
  // One node is a few thousand quarter hours at most; the fleet is read by day where the window allows.
  const parts = q.nodeId ? undefined : cut(window);
  const ends = parts ? [...read('earn_slots', 'slot_ts', parts.head), ...read('earn_slots', 'slot_ts', parts.tail)] : read('earn_slots', 'slot_ts', window);
  const rows = parts ? [...ends, ...read('earn_days', 'day_ts', parts.days)] : ends;

  let keys: string[];
  let fold = (k: string): string => k;
  if (split === 'hosting') keys = ['cloud', 'local'];
  else if (split === 'none') keys = ['all'];
  else {
    const totals = new Map<string, number>();
    for (const r of rows) totals.set(r.k, (totals.get(r.k) ?? 0) + r.e);
    ({ keys, fold } = topKeys(totals));
  }
  const points: SeriesPoint[] = rows.map((r) => ({ ts: r.ts, key: fold(r.k), amount: display(r.e), gap: Boolean(r.g) }));

  // All time: everything on record, also data served before the first payment (the chart starts at that payment).
  const inRange = sumIn(handle, q.range === 'all' ? { start: 0, end: window.end } : window, q.nodeId);
  const before = previousWindow(q.range, now);
  // Compared only when the whole earlier period was being recorded; otherwise the change would be made up.
  const previousEarned = before && firstAt !== undefined && firstAt <= before.start ? display(sumIn(handle, before, q.nodeId).earned) : undefined;
  const paid = handle
    .prepare(`SELECT COALESCE(SUM(amount), 0) a, COUNT(*) c FROM earn_payouts WHERE ts >= ? AND ts < ?${q.nodeId ? ' AND node_id = ?' : ''}`)
    .get(q.range === 'all' ? 0 : window.start, window.end + 1, ...one) as { a: number; c: number };
  const state = handle.prepare(`SELECT COALESCE(SUM(total), 0) t, MAX(last_at) u FROM earn_state${q.nodeId ? ' WHERE node_id = ?' : ''}`).get(...one) as { t: number; u: number | null };
  const lifetime = state.t;
  const hours = NO_HOURS();
  for (const r of ends) hours[new Date(r.ts).getHours()] += r.e;
  if (parts) {
    const whole = handle.prepare('SELECT hour h, SUM(earned) e FROM earn_dayhours WHERE day_ts >= ? AND day_ts < ? GROUP BY hour').all(parts.days.start, parts.days.end) as Array<{ h: number; e: number }>;
    for (const r of whole) hours[r.h] += r.e;
  }

  return {
    range: q.range,
    start: window.start,
    end: window.end,
    bucket,
    keys,
    bars: buildBars(points, keys, window, bucket),
    earned: display(inRange.earned),
    previousEarned,
    bytes: inRange.bytes,
    paid: display(paid.a),
    payouts: paid.c,
    lifetime: display(lifetime),
    firstAt,
    updatedAt: state.u || undefined,
    hours: hours.map(display),
    coversRange: q.range === 'all' ? firstAt !== undefined : firstAt !== undefined && firstAt <= window.start,
  };
}

/** One row per node on record, removed ones included, with what it earned in the range. */
export function earningsByNode(range: EarningsRange, now = Date.now()): EarningsNodeRow[] {
  const handle = db();
  if (!handle) return [];
  const window = rangeWindow(range, now, 0);
  const rows = handle
    .prepare(
      `SELECT n.node_id id, n.moniker, n.country, n.target, n.host, n.removed_at removedAt, COALESCE(st.total, 0) lifetime
       FROM earn_nodes n LEFT JOIN earn_state st ON st.node_id = n.node_id`,
    )
    .all() as Array<{ id: string; moniker: string; country: string | null; target: string | null; host: string | null; removedAt: number | null; lifetime: number }>;
  const last = new Map(
    (handle.prepare('SELECT node_id id, MAX(last_slot) t FROM earn_days WHERE last_slot > 0 GROUP BY node_id').all() as Array<{ id: string; t: number }>).map((r) => [r.id, r.t]),
  );
  // The trend line: the range cut into equal steps. Each amount is read once and counts for the node's total too.
  const firstSlot = (handle.prepare('SELECT MIN(slot_ts) t FROM earn_slots WHERE earned > 0').get() as { t: number | null }).t;
  const from = range === 'all' ? (firstSlot ?? window.start) : window.start;
  // A real number, so the database divides without rounding down first.
  const step = Math.max(1, (window.end - from) / TREND_STEPS) + 1e-9;
  const sums = new Map<string, { earned: number; bytes: number; trend: number[] }>();
  const add = (table: string, column: string, w: TimeWindow): void => {
    // Added up by the database, one row per node and step, so a large fleet is not walked row by row here.
    const found = handle
      .prepare(
        `SELECT node_id id, MAX(0, MIN(${TREND_STEPS - 1}, CAST((${column} - ?) / ? AS INTEGER))) k, SUM(earned) e, SUM(bytes) b
         FROM ${table} WHERE ${column} >= ? AND ${column} < ? GROUP BY node_id, k`,
      )
      .all(from, step, w.start, w.end) as Array<{ id: string; k: number; e: number; b: number }>;
    for (const r of found) {
      let sum = sums.get(r.id);
      if (!sum) sums.set(r.id, (sum = { earned: 0, bytes: 0, trend: Array.from({ length: TREND_STEPS }, () => 0) }));
      sum.earned += r.e;
      sum.bytes += r.b;
      sum.trend[r.k] += r.e;
    }
  };
  const parts = cut(window);
  if (parts) {
    add('earn_slots', 'slot_ts', parts.head);
    add('earn_days', 'day_ts', parts.days);
    add('earn_slots', 'slot_ts', parts.tail);
  } else add('earn_slots', 'slot_ts', window);
  return rows
    // A removed node with nothing on record (a failed deploy, a node from before the ledger) is not a row.
    .filter((r) => r.removedAt === null || r.lifetime > 0)
    .map((r) => ({
      nodeId: r.id,
      moniker: r.moniker || `${r.id.slice(0, 8)}`,
      country: r.country ?? undefined,
      target: (r.target === 'local' || r.target === 'remote' ? r.target : undefined) as NodeDeployTarget | undefined,
      host: r.host ?? undefined,
      removedAt: r.removedAt ?? undefined,
      earned: display(sums.get(r.id)?.earned ?? 0),
      bytes: sums.get(r.id)?.bytes ?? 0,
      lifetime: display(r.lifetime),
      lastEarnedAt: last.get(r.id),
      trend: (sums.get(r.id)?.trend ?? Array.from({ length: TREND_STEPS }, () => 0)).map(display),
    }));
}

/** The whole record by calendar month in local time, newest first. */
export function earningsMonths(): EarningsMonth[] {
  const handle = db();
  if (!handle) return [];
  const MONTH = "strftime('%Y-%m', %s / 1000, 'unixepoch', 'localtime')";
  const months = new Map<string, EarningsMonth>();
  const at = (month: string): EarningsMonth => {
    let m = months.get(month);
    if (!m) months.set(month, (m = { month, earned: 0, bytes: 0, paid: 0, payouts: 0, nodes: 0, opening: 0, closing: 0 }));
    return m;
  };
  // Added up per day by the database (a short list), then per month here; the nodes that earned are counted per month.
  const days = handle.prepare('SELECT day_ts t, SUM(earned) e, SUM(bytes) b FROM earn_days GROUP BY day_ts ORDER BY day_ts').all() as Array<{ t: number; e: number; b: number }>;
  const monthOf = (ts: number): string => localDay(ts).slice(0, 7);
  const spans = new Map<string, { e: number; b: number; from: number; to: number }>();
  for (const d of days) {
    const m = monthOf(d.t);
    const span = spans.get(m);
    if (span) Object.assign(span, { e: span.e + d.e, b: span.b + d.b, to: d.t });
    else spans.set(m, { e: d.e, b: d.b, from: d.t, to: d.t });
  }
  const earners = handle.prepare('SELECT COUNT(DISTINCT node_id) n FROM earn_days WHERE day_ts >= ? AND day_ts <= ? AND earned > 0');
  // Base units while adding up, so the running balance has no rounding in it.
  const base = new Map<string, { e: number; p: number }>();
  for (const [m, v] of spans) {
    Object.assign(at(m), { earned: display(v.e), bytes: v.b, nodes: (earners.get(v.from, v.to) as { n: number }).n });
    base.set(m, { e: v.e, p: 0 });
  }
  const paid = handle.prepare(`SELECT ${MONTH.replace('%s', 'ts')} m, SUM(amount) a, COUNT(*) c FROM earn_payouts GROUP BY m`).all() as Array<{ m: string; a: number; c: number }>;
  for (const r of paid) {
    Object.assign(at(r.m), { paid: display(r.a), payouts: r.c });
    base.set(r.m, { e: base.get(r.m)?.e ?? 0, p: r.a });
  }
  // The statement: what was unpaid when each month began and ended, oldest month first.
  let unpaid = 0;
  for (const m of [...months.values()].sort((a, b) => a.month.localeCompare(b.month))) {
    const b = base.get(m.month) ?? { e: 0, p: 0 };
    m.opening = display(unpaid);
    unpaid += b.e - b.p;
    m.closing = display(unpaid);
  }
  return [...months.values()].filter((m) => m.earned > 0 || m.bytes > 0 || m.payouts > 0).sort((a, b) => b.month.localeCompare(a.month));
}

/** Payouts of a range, newest first. */
export function payoutList(range: EarningsRange, now = Date.now()): Payout[] {
  const handle = db();
  if (!handle) return [];
  const window = rangeWindow(range, now, 0);
  const rows = handle
    .prepare(
      `SELECT p.id, p.node_id nodeId, COALESCE(n.moniker, '') moniker, p.ts at, p.amount, p.tx, p.kind
       FROM earn_payouts p LEFT JOIN earn_nodes n ON n.node_id = p.node_id
       WHERE p.ts >= ? AND p.ts <= ? ORDER BY p.ts DESC`,
    )
    .all(window.start, window.end) as Array<{ id: string; nodeId: string; moniker: string; at: number; amount: number; tx: string | null; kind: string }>;
  return rows.map((r) => ({
    id: r.id,
    nodeId: r.nodeId,
    moniker: r.moniker || r.nodeId.slice(0, 8),
    at: r.at,
    amount: display(r.amount),
    txHash: r.tx ?? undefined,
    kind: r.kind === 'sweep' ? 'sweep' : 'withdraw',
  }));
}

// ─── What the window and the CLI call ───

/** A range as typed by a caller; anything else is refused. */
export function earningsRange(v: unknown): EarningsRange {
  if (!EARNINGS_RANGES.includes(v as EarningsRange)) throw new Error(`The range must be one of ${EARNINGS_RANGES.join(' | ')}.`);
  return v as EarningsRange;
}

export function earningsQuery(v: unknown): EarningsQuery {
  const q = (v ?? {}) as Record<string, unknown>;
  if (q.split !== undefined && !EARNINGS_SPLITS.includes(q.split as never)) throw new Error(`The split must be one of ${EARNINGS_SPLITS.join(' | ')}.`);
  if (q.nodeId !== undefined && (typeof q.nodeId !== 'string' || !/^[0-9a-f-]{36}$/i.test(q.nodeId))) throw new Error('Invalid node id.');
  return { range: earningsRange(q.range), split: q.split as EarningsQuery['split'], nodeId: q.nodeId as string | undefined };
}

/** The summary, with the program's fee rate when Solana can be read (the totals do not need it). */
export async function readEarnings(q: EarningsQuery): Promise<EarningsSummary> {
  await prepareEarnings();
  const summary = earningsSummary(q);
  try {
    summary.feeBps = (await readProgramParams()).feeBps;
    noteFeeRate(summary.feeBps);
  } catch (err) {
    log.debug('fee rate not read; earnings shown without it', { err: (err as Error).message });
  }
  return summary;
}

export async function readEarningsNodes(range: EarningsRange): Promise<EarningsNodeRow[]> {
  await prepareEarnings();
  return earningsByNode(range);
}

export async function readPayouts(range: EarningsRange): Promise<Payout[]> {
  await prepareEarnings();
  return payoutList(range);
}

export async function readEarningsMonths(): Promise<EarningsMonth[]> {
  await prepareEarnings();
  return earningsMonths();
}

/** Which table to export, as typed by a caller; anything else is refused. */
export function earningsExport(v: unknown): EarningsExport {
  if (typeof v === 'string' && (EARNINGS_EXPORTS as readonly string[]).includes(v)) return v as EarningsExport;
  throw new Error(`export must be one of ${EARNINGS_EXPORTS.join(' | ')}`);
}

/** The CSV of one of the page's tables. */
export async function exportCsv(what: EarningsExport, range: EarningsRange): Promise<string> {
  await prepareEarnings();
  return what === 'payouts' ? payoutsCsv(range) : what === 'months' ? monthsCsv() : earningsCsv(range);
}

// ─── Export ───

const cell = (v: string | number | undefined): string => {
  const s = v === undefined ? '' : String(v);
  // A leading = + - @ would run as a formula when the file is opened in a spreadsheet.
  const safe = /^[=+\-@]/.test(s) && typeof v === 'string' ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

const localDay = (ts: number): string => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Earnings per node per local day, as CSV. */
export function earningsCsv(range: EarningsRange, now = Date.now()): string {
  const handle = db();
  const lines = [['date', 'node', 'hosting', 'country', 'server', 'earned_tdvpn', 'data_bytes'].join(',')];
  if (!handle) return `${lines[0]}\n`;
  const window = rangeWindow(range, now, 0);
  type Row = { id: string; ts: number; e: number; b: number; moniker: string | null; country: string | null; target: string | null; host: string | null };
  const read = (table: string, column: string, w: TimeWindow): IterableIterator<Row> =>
    handle
      .prepare(
        `SELECT s.node_id id, s.${column} ts, s.earned e, s.bytes b, n.moniker, n.country, n.target, n.host
         FROM ${table} s LEFT JOIN earn_nodes n ON n.node_id = s.node_id
         WHERE s.${column} >= ? AND s.${column} < ? ORDER BY s.${column}, s.node_id`,
      )
      .iterate(w.start, w.end) as IterableIterator<Row>;
  const days = new Map<string, { day: string; r: Row; e: number; b: number }>();
  const names = new Map<number, string>();
  const fold = (rows: IterableIterator<Row>): void => {
    for (const r of rows) {
      let day = names.get(r.ts);
      if (!day) names.set(r.ts, (day = localDay(bucketStart(r.ts, 'day'))));
      const key = `${day}\u0000${r.id}`;
      const row = days.get(key);
      if (row) {
        row.e += r.e;
        row.b += r.b;
      } else days.set(key, { day, r, e: r.e, b: r.b });
    }
  };
  const parts = cut(window);
  if (parts) {
    fold(read('earn_slots', 'slot_ts', parts.head));
    fold(read('earn_days', 'day_ts', parts.days));
    fold(read('earn_slots', 'slot_ts', parts.tail));
  } else fold(read('earn_slots', 'slot_ts', window));
  for (const { day, r, e, b } of days.values()) {
    lines.push([day, cell(r.moniker || r.id.slice(0, 8)), r.target === 'local' ? 'local' : 'cloud', cell(r.country ?? ''), cell(r.host ?? ''), display(e).toFixed(6), b].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** Payouts as CSV. */
export function payoutsCsv(range: EarningsRange, now = Date.now()): string {
  const lines = [['time', 'node', 'kind', 'amount_tdvpn', 'transaction'].join(',')];
  for (const p of payoutList(range, now)) {
    lines.push([new Date(p.at).toISOString(), cell(p.moniker), p.kind, p.amount.toFixed(6), cell(p.txHash ?? '')].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** The monthly statement as CSV. */
export function monthsCsv(): string {
  const lines = [['month', 'unpaid_at_start_tdvpn', 'earned_tdvpn', 'withdrawn_tdvpn', 'unpaid_at_end_tdvpn', 'withdrawals', 'data_bytes', 'nodes_earning'].join(',')];
  for (const m of earningsMonths()) lines.push([m.month, m.opening.toFixed(6), m.earned.toFixed(6), m.paid.toFixed(6), m.closing.toFixed(6), m.payouts, m.bytes, m.nodes].join(','));
  return `${lines.join('\n')}\n`;
}
