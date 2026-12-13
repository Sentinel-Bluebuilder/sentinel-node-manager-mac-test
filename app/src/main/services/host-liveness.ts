// ─── Server liveness (Q0598) ───
// See node-manager.ts liveStatus: a server that did not answer over SSH is remembered for a
// minute, so status answers 'not live' at once and chain commands skip it. Its own module so it
// can be tested without node-manager's Electron/Docker imports.
import { log } from './logger';
import { listingState } from '../../shared/node-health';
import type { NodeLiveStatus } from '../../shared/types';

export const HOST_DOWN_TTL_MS = 60_000;
/** Hard limit for the node probe on its server; a probe that never settles counts as down. */
export const HOST_PROBE_TIMEOUT_MS = 90_000;
interface HostDown {
  at: number;
  message: string;
  /** Its ports were asked too and neither answers. False = only SSH failed, so its nodes may be up. */
  proven: boolean;
}
const hostsDown = new Map<string, HostDown>();

export function noteHostDown(host: string, message: string, proven = false): void {
  if (!hostsDown.has(host)) log.info('server does not answer', { host, proven, err: message.slice(0, 200) });
  hostsDown.set(host, { at: Date.now(), message, proven });
}

export function noteHostUp(host: string): void {
  if (hostsDown.delete(host)) log.info('server answers again', { host });
}

/** The recent "does not answer" for this server, or undefined once it is older than HOST_DOWN_TTL_MS. */
export function hostDownNow(host: string | undefined): HostDown | undefined {
  if (!host) return undefined;
  const h = hostsDown.get(host);
  if (!h) return undefined;
  if (Date.now() - h.at > HOST_DOWN_TTL_MS) return undefined; // stale: probe again (kept until noteHostUp)
  return h;
}

export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} does not answer over SSH (no reply in ${Math.round(ms / 1000)} s)`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Whether one status answer proves a node is not live (Q0598/Q0602). Only a real answer counts:
 * the node or its server was checked and is not up, or the chain was read and the node is delisted,
 * expired or gone. A chain read that failed (an RPC 429 at app start, a
 * node with no SSH session) is unknown: the node keeps its state. rc12 marked three healthy nodes
 * not live on one 429.
 */
export function provesNotLive(status: Pick<NodeLiveStatus, 'reachable' | 'answers' | 'serverDown' | 'chainStatus' | 'listingExpiresAt'>): boolean {
  if (status.reachable) return false;
  if (status.serverDown || status.answers === false) return true;
  return listingState(status) === 'not-listed';
}

// ─── Direct port check ───
// A server node with no SSH login saved (after a restart, before Reconnect) could not be checked at
// all: every answer was "unknown", so a node whose server was deleted read "online" for as long as
// its chain listing lasted (24 h). Its public port answers or it does not, with no login needed.

export const PORT_PROBE_TIMEOUT_MS = 5_000;

/** Whether host:port accepts a TCP connection within `ms`. Refused, unreachable or silent = false. */
export async function portAnswers(host: string, port: number, ms = PORT_PROBE_TIMEOUT_MS): Promise<boolean> {
  const net = await import('node:net');
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (ok: boolean, why?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (!ok) log.debug('node port does not answer', { host, port, why });
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false, `no answer in ${Math.round(ms / 1000)} s`), ms);
    socket.once('connect', () => finish(true));
    socket.once('error', (err) => finish(false, err.message));
  });
}

/**
 * What a server node's ports say when SSH cannot be used (no login, or the login failed):
 *   node-up     the node's own port accepts a connection
 *   node-down   the server is on (its SSH port answers) but the node is not
 *   server-down neither answers
 *   unknown     the server is on and the app does not know the node's port
 * The node port is asked twice: one lost connection must not mark a node down. A silent port says
 * nothing about the OTHER nodes on that server, so only 'server-down' may be remembered per host.
 */
export async function probePorts(
  o: { host: string; nodePort?: number; sshPort?: number },
  ask: (host: string, port: number) => Promise<boolean> = portAnswers,
): Promise<'node-up' | 'node-down' | 'server-down' | 'unknown'> {
  if (o.nodePort && ((await ask(o.host, o.nodePort)) || (await ask(o.host, o.nodePort)))) return 'node-up';
  if (await ask(o.host, o.sshPort || 22)) return o.nodePort ? 'node-down' : 'unknown';
  return 'server-down';
}

// ─── This computer's own connection ───
// With this computer offline every server "does not answer". That is about this computer, not the
// servers: nothing may be marked down until something on the internet was seen answering.
const INTERNET_SEEN_TTL_MS = 60_000;
let internetSeenAt = 0;

export function noteInternetSeen(): void {
  internetSeenAt = Date.now();
}

export function internetSeenRecently(): boolean {
  return Date.now() - internetSeenAt < INTERNET_SEEN_TTL_MS;
}

/** An RPC that refused or throttled the request still proves this computer is online. */
export function errorProvesInternet(message: string): boolean {
  return /\b(4\d\d|5\d\d)\b.*(Too Many|Forbidden|Unauthorized|Server Error|Unavailable|Gateway)|Too many requests|rate limit/i.test(message);
}
