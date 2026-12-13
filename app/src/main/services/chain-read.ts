import { createHash } from 'node:crypto';
import { PublicKey, type AccountInfo } from '@solana/web3.js';
import { MINT, PROGRAM_ID } from './chain';
import { connection, withRetry, withRpcTimeout, RPC_QUERY_TIMEOUT_MS } from './solana-client';
import type { ChainNode, ProgramParams } from './dvpnctl';

/**
 * Display reads of the dvpn program over plain RPC: no Docker, no SSH, no key (owner, 2026-12-12).
 * READ ONLY. Everything that signs, and every read a removal or deploy decides on, stays on dvpnctl.
 * The layout is the DEPLOYED one. An account of another type, size or with values that cannot be
 * right throws `LayoutError`, so a program change shows as "could not be read", never as a wrong figure.
 */

export class LayoutError extends Error {}

const NODE_SIZE = 337;
const CONFIG_SIZE = 277;
const PROGRAM = new PublicKey(PROGRAM_ID);
const discriminator = (name: string): Buffer => createHash('sha256').update(`account:${name}`).digest().subarray(0, 8);
const NODE_DISC = discriminator('Node');
const CONFIG_DISC = discriminator('Config');

/** Cursor over account data; amounts fit a JS number (tDVPN supply is far below 2^53 base units). */
function reader(data: Buffer) {
  let at = 8;
  const step = (n: number): number => (at += n) - n;
  return {
    bytes: (n: number) => { const o = step(n); return data.subarray(o, o + n); },
    key: () => { const o = step(32); return new PublicKey(data.subarray(o, o + 32)).toBase58(); },
    u8: () => data.readUInt8(step(1)),
    u16: () => data.readUInt16LE(step(2)),
    u32: () => data.readUInt32LE(step(4)),
    u64: () => Number(data.readBigUInt64LE(step(8))),
    i64: () => Number(data.readBigInt64LE(step(8))),
  };
}

function check(data: Buffer, disc: Buffer, size: number, what: string): void {
  if (data.length !== size || !data.subarray(0, 8).equals(disc)) {
    throw new LayoutError(`The ${what} on chain has a layout this version does not know. Update the app.`);
  }
}

export function decodeNodeAccount(address: string, data: Buffer): ChainNode {
  check(data, NODE_DISC, NODE_SIZE, 'node account');
  const r = reader(data);
  const nodeIdHex = r.bytes(32).toString('hex');
  const owner = r.key();
  const status = r.u8();
  const listedAt = r.i64();
  const prices = { perGb: r.u64(), perHour: r.u64(), leasePerHour: r.u64() };
  const protocols = r.u32();
  const country = r.bytes(2).toString('latin1').replace(/\0/g, '');
  const uriLen = r.u8();
  const uri = r.bytes(128).subarray(0, uriLen).toString('utf8');
  const bond = r.u64();
  const revenue = r.u64();
  const feesAccrued = r.u64();
  const rentPayer = r.key();
  const openedAt = r.i64();
  if (status > 1 || uriLen > 128 || openedAt < 1_600_000_000 || openedAt > 4_000_000_000) {
    throw new LayoutError('The node account on chain has values this version cannot read. Update the app.');
  }
  return { address, nodeIdHex, owner, status, listedAt, prices, protocols, country, uri, bond, revenue, feesAccrued, rentPayer, openedAt };
}

export function decodeConfigAccount(data: Buffer): ProgramParams {
  check(data, CONFIG_DISC, CONFIG_SIZE, 'program settings account');
  const r = reader(data);
  r.bytes(64); // authority, pending authority
  const mint = r.key();
  r.u8(); // decimals
  const vault = r.key();
  const treasury = r.key();
  const feeBps = r.u16();
  const minNodeBond = r.u64();
  r.u64(); // provider bond
  const unbondingSeconds = r.u32();
  const channelCloseGraceSeconds = r.u32();
  r.u32(); // lease close grace
  const nodeListingTtlSeconds = r.u32();
  const paused = r.u8();
  if (mint !== MINT || feeBps > 10_000) throw new LayoutError('The program settings on chain do not match this version. Update the app.');
  return { mint, vault, treasury, feeBps, minNodeBond, unbondingSeconds, channelCloseGraceSeconds, nodeListingTtlSeconds, paused };
}

// ─── Reads ───

async function rpc<T>(what: string, fn: (c: Awaited<ReturnType<typeof connection>>) => Promise<T>): Promise<T> {
  const conn = await connection();
  return withRetry(() => withRpcTimeout(() => fn(conn), RPC_QUERY_TIMEOUT_MS, what), what);
}

export interface NodeRead {
  /** Null when no account exists at the address. */
  node: ChainNode | null;
  slot: number;
}

interface Waiting {
  address: string;
  resolve: (r: NodeRead) => void;
  reject: (e: unknown) => void;
}

const BATCH = 100; // getMultipleAccounts limit
let waiting: Waiting[] = [];
let timer: NodeJS.Timeout | undefined;

function flush(): void {
  timer = undefined;
  const all = waiting;
  waiting = [];
  for (let i = 0; i < all.length; i += BATCH) {
    const group = all.slice(i, i + BATCH);
    rpc('getMultipleAccounts(nodes)', (c) => c.getMultipleAccountsInfoAndContext(group.map((w) => new PublicKey(w.address)), 'confirmed')).then(
      ({ context, value }) => group.forEach((w, n) => {
        try {
          w.resolve({ node: fromInfo(w.address, value[n]), slot: context.slot });
        } catch (err) {
          w.reject(err);
        }
      }),
      (err: unknown) => group.forEach((w) => w.reject(err)),
    );
  }
}

function fromInfo(address: string, info: AccountInfo<Buffer> | null | undefined): ChainNode | null {
  if (!info) return null;
  if (!info.owner.equals(PROGRAM)) throw new LayoutError(`${address} is not a node account.`);
  return decodeNodeAccount(address, Buffer.from(info.data));
}

/** One node account. Reads asked for within 40 ms share one RPC call, so 1,000 nodes cost about 10. */
export function readNodeAccount(address: string): Promise<NodeRead> {
  new PublicKey(address); // a bad address fails its own caller, not the whole batch
  return new Promise((resolve, reject) => {
    waiting.push({ address, resolve, reject });
    timer ??= setTimeout(flush, 40);
  });
}

/** Every node account of the program. */
export async function readAllNodeAccounts(): Promise<{ nodes: ChainNode[]; unreadable: number }> {
  const rows = await rpc('getProgramAccounts(nodes)', (c) => c.getProgramAccounts(PROGRAM, { commitment: 'confirmed', filters: [{ memcmp: { offset: 0, bytes: NODE_DISC.toString('base64'), encoding: 'base64' } }] }));
  const nodes: ChainNode[] = [];
  for (const { pubkey, account } of rows) {
    try {
      nodes.push(decodeNodeAccount(pubkey.toBase58(), Buffer.from(account.data)));
    } catch (err) {
      if (!(err instanceof LayoutError)) throw err;
    }
  }
  if (rows.length > 0 && nodes.length === 0) throw new LayoutError('The node accounts on chain have a layout this version does not know. Update the app.');
  return { nodes, unreadable: rows.length - nodes.length };
}

const PARAMS_TTL_MS = 60 * 60_000;
let params: { at: number; value: ProgramParams } | undefined;

/** Program settings (bond, fee, listing length), read once an hour. */
export async function readProgramParams(): Promise<ProgramParams> {
  if (params && Date.now() - params.at < PARAMS_TTL_MS) return params.value;
  const [address] = PublicKey.findProgramAddressSync([Buffer.from('config')], PROGRAM);
  const info = await rpc('getAccountInfo(config)', (c) => c.getAccountInfo(address, 'confirmed'));
  if (!info) throw new Error('The program settings account was not found on this network.');
  params = { at: Date.now(), value: decodeConfigAccount(Buffer.from(info.data)) };
  return params.value;
}
