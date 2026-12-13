// ─── Node health: the one answer to "is this node up?" ───
// Every screen, the CLI and the banner read this. Each used to decide for itself, so one node could
// read "Error" in My Nodes, "Offline" on Overview and "Not connected" on its own page.
import type { DeployedNode, NodeLiveStatus } from './types';

export type NodeHealthState =
  | 'removing'
  | 'closed'
  | 'deploy-failed'
  | 'stopped'
  | 'starting'
  | 'online'
  | 'server-down'
  | 'node-down'
  | 'not-listed'
  | 'checking'
  | 'unknown';

export type NodeHealthTone = 'good' | 'busy' | 'bad' | 'neutral';

export interface NodeHealth {
  state: NodeHealthState;
  label: string;
  tone: NodeHealthTone;
  /** One or two plain sentences: what it means and what to do. */
  detail: string;
}

type HealthNode = Pick<DeployedNode, 'status' | 'removalStage' | 'registeredOnChain' | 'startedAt' | 'target' | 'host'>;
type HealthLive = Pick<NodeLiveStatus, 'answers' | 'serverDown' | 'chainStatus' | 'listingExpiresAt' | 'error' | 'configChange'>;

/** A node answers within about two minutes of starting; past five, "Starting" would mislead. */
export const STARTING_GRACE_MS = 5 * 60_000;

function justStarted(startedAt: string | undefined, now: number): boolean {
  const t = startedAt ? Date.parse(startedAt) : NaN;
  return Number.isFinite(t) && now - t < STARTING_GRACE_MS;
}

/**
 * What the chain says about the listing: 'listed', 'not-listed' (delisted, expired, closed), or
 * undefined when it was not read. A failed read is never "not listed".
 */
export function listingState(live: Pick<NodeLiveStatus, 'chainStatus' | 'listingExpiresAt'> | undefined, now = Date.now()): 'listed' | 'not-listed' | undefined {
  if (!live?.chainStatus) return undefined;
  if (live.chainStatus !== 'listed') return 'not-listed';
  if (live.listingExpiresAt && Date.parse(live.listingExpiresAt) <= now) return 'not-listed';
  return 'listed';
}

export function nodeHealth(node: HealthNode, live: HealthLive | undefined, now = Date.now()): NodeHealth {
  const h = (state: NodeHealthState, label: string, tone: NodeHealthTone, detail: string): NodeHealth => ({ state, label, tone, detail });
  const server = node.host ? `The server ${node.host}` : 'The server';

  if (node.removalStage) return h('removing', 'Removing', 'busy', 'The node is being removed.');
  // Closed outside this app (or by an older version): the bond is gone from the program and Start cannot work.
  if (node.registeredOnChain && live?.chainStatus === 'not-found' && !justStarted(node.startedAt, now))
    return h('closed', 'Closed', 'neutral', 'This node was closed on chain, so it cannot run or earn any more. Remove it to clear it from your list.');
  if (node.status === 'error' && !node.registeredOnChain)
    return h('deploy-failed', 'Deploy failed', 'bad', 'This node was never finished. Remove it to get its funds back.');
  if (node.status === 'offline') return h('stopped', 'Stopped', 'neutral', 'You stopped this node. Press Start to run it again.');
  if (live?.configChange) return h('starting', 'Starting', 'busy', `${live.configChange} is running. The node comes back by itself.`);
  if (!live) return node.status === 'loading' ? h('starting', 'Starting', 'busy', 'The node is starting. This usually takes one to two minutes.') : h('checking', 'Checking', 'neutral', 'Checking whether the node is up.');

  if (live.answers === true) {
    if (listingState(live, now) !== 'not-listed') {
      return h('online', 'Online', 'good', live.chainStatus ? 'The node is running and listed, so users can find it.' : 'The node is running. Its listing could not be read just now.');
    }
    if (justStarted(node.startedAt, now)) return h('starting', 'Starting', 'busy', 'The node is running and is being listed. This usually takes one to two minutes.');
    return h('not-listed', 'Not listed', 'busy', 'The node is running, but users cannot find it because its listing ended. Restart it to list it again.');
  }
  if (live.serverDown) return h('server-down', 'Server down', 'bad', `${server} does not answer. It may be switched off or deleted. Turn it back on, or remove this node to get its bond back.`);
  if (live.answers === false) {
    if (justStarted(node.startedAt, now)) return h('starting', 'Starting', 'busy', 'The node just started. It usually answers within two minutes.');
    return node.target === 'local'
      ? h('node-down', 'Node down', 'bad', `${live.error ?? 'The node is not running on this computer.'} Press Restart to run it again.`)
      : h('node-down', 'Node down', 'bad', `${server} is on, but this node does not answer. Restart the node, or check that its ports are open.`);
  }
  if (node.status === 'loading') return h('starting', 'Starting', 'busy', 'The node is starting. This usually takes one to two minutes.');
  return h('unknown', "Can't check", 'neutral', live.error ?? 'The node could not be checked just now. The app tries again every minute.');
}

/** Servers behind a set of nodes, split by what the user can do about them. */
export interface ServerAttention<N> {
  /** Servers that answer, but the app has no login for: logging in again is the fix. */
  login: { hosts: string[]; nodes: number };
  /** Servers that do not answer: a login cannot help. */
  down: { hosts: string[]; nodes: N[] };
}

export function serverAttention<N extends HealthNode & { id: string }>(
  nodes: N[],
  statuses: Record<string, (HealthLive & Pick<NodeLiveStatus, 'sshDisconnected'>) | undefined>,
): ServerAttention<N> {
  const login = new Set<string>();
  const down = new Set<string>();
  let loginNodes = 0;
  const downNodes: N[] = [];
  for (const n of nodes) {
    const live = statuses[n.id];
    if (n.target !== 'remote' || !n.host || !live) continue; // not checked yet: claim nothing
    const host = n.host.toLowerCase();
    if (live.serverDown) {
      // Stopped by the user, or already being removed: nothing new to tell.
      if (nodeHealth(n, live).state !== 'server-down') continue;
      down.add(host);
      downNodes.push(n);
    } else if (live.sshDisconnected) {
      login.add(host);
      loginNodes += 1;
    }
  }
  return { login: { hosts: [...login], nodes: loginNodes }, down: { hosts: [...down], nodes: downNodes } };
}
