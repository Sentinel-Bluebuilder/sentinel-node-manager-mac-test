import type { AppEvent, DeployedNode, NetworkNode, NodeLiveStatus, WalletState } from '../../../../shared/types';
import type { Route } from '../../store/app';
import { MIcon } from '../../components/MIcon';
import { CountryFlag } from '../../components/CountryFlag';
import { fmtBytes, fmtDVPN, relativeTime } from '../../lib/format';
import './home.css';
import { type Msg, msg } from '../../i18n';

// ─── Data every design receives ───

export interface HomeData {
  nodes: DeployedNode[];
  events: AppEvent[];
  wallet: WalletState | null;
  statuses: Record<string, NodeLiveStatus>;
  /** Live VPN sessions across online nodes; null when none of them could be read. */
  peers: number | null;
  online: number;
  total: number;
  /** tDVPN held by the node keys. */
  earnings: number;
  /** Revenue still held on chain for the nodes. */
  pending: number;
  /** tDVPN earned by these nodes since the app first read them; null until a node's total is known. */
  earned: number | null;
  /** Bytes in + out across reachable nodes. */
  traffic: number;
  /** Every node account on chain; null until read (or when the read is not possible). */
  network: NetworkNode[] | null;
  /** Epoch ms of the chain read behind `network`; null when there is none. */
  networkAt: number | null;
  networkState: 'loading' | 'ready' | 'unavailable';
  hasNodes: boolean;
  stale: boolean;
  /** "just now", "3m ago"… */
  updated: string;
  refresh: () => void;
  go: (r: Route) => void;
}

export type Design = (props: { d: HomeData }) => JSX.Element;

// ─── Copy ───

export const HEADLINE_A = msg('Secure Bandwidth for Anyone,');
export const HEADLINE_B = msg('Anywhere in the World');
export const SUB_A = msg('Spin up nodes, sell capacity, and earn tDVPN straight from your machine.');
export const SUB_B = msg('Your keys, your hardware, your terms.');

export interface HomeAction {
  key: string;
  title: Msg;
  desc: Msg;
  icon: string;
  cmd: string;
  route: Route;
}

export const ACTIONS: HomeAction[] = [
  {
    key: 'local',
    title: msg('Deploy locally'),
    desc: msg('Run it here with Docker.'),
    icon: 'desktop_windows',
    cmd: 'deploy --local',
    route: { name: 'deploy-local' },
  },
  {
    key: 'ssh',
    title: msg('Deploy via SSH'),
    desc: msg('A VPS you rent, set up over SSH.'),
    icon: 'dns',
    cmd: 'deploy --ssh',
    route: { name: 'deploy-ssh' },
  },
  {
    key: 'batch',
    title: msg('Many cloud servers'),
    desc: msg('Up to 1,000 in one batch.'),
    icon: 'grid_view',
    cmd: 'deploy --batch',
    route: { name: 'deploy-ssh-batch' },
  },
  {
    key: 'cli',
    title: msg('Automate via CLI'),
    desc: msg('Run the app by command.'),
    icon: 'terminal',
    cmd: 'cli',
    route: { name: 'cli' },
  },
];

// ─── Network summary (globe + country table) ───

export interface CountryRow {
  cc: string;
  /** Listed nodes in this country (plus the user's own that the chain read did not return). */
  count: number;
  mine: number;
}

export interface NetworkSummary {
  /** Most nodes first. */
  countries: CountryRow[];
  /** Countries with a listed node (`countries` also holds the user's own unlisted ones, for the globe). */
  listedCountries: number;
  /** Listed nodes on chain; null when the chain read is not available. */
  listed: number | null;
  /** Node accounts on chain, listed or not. */
  accounts: number | null;
  /** The user's nodes that are listed on chain. */
  mineListed: number;
  /** Country of the user's first node that has one. */
  home?: string;
}

export function networkSummary(d: HomeData): NetworkSummary {
  const rows = new Map<string, CountryRow>();
  const bump = (cc: string, mine: boolean) => {
    if (!/^[A-Z]{2}$/.test(cc)) return;
    const r = rows.get(cc) ?? { cc, count: 0, mine: 0 };
    r.count++;
    if (mine) r.mine++;
    rows.set(cc, r);
  };
  const myKeys = new Set(d.nodes.map((n) => n.operatorAddress));
  const myPdas = new Set(d.nodes.map((n) => n.nodePda).filter((p): p is string => Boolean(p)));
  const seen = new Set<string>();
  let listed: number | null = null;
  let mineListed = 0;
  const listedIn = new Set<string>();
  if (d.network) {
    listed = 0;
    for (const n of d.network) {
      if (!n.listed) continue;
      listed++;
      const mine = myKeys.has(n.owner) || myPdas.has(n.address);
      if (mine) {
        mineListed++;
        seen.add(n.owner);
      }
      if (/^[A-Z]{2}$/.test(n.country)) listedIn.add(n.country);
      bump(n.country, mine);
    }
  }
  // The user's own nodes still show when the chain read is missing or does not list them.
  for (const n of d.nodes) {
    if (seen.has(n.operatorAddress) || !n.country) continue;
    bump(n.country.toUpperCase(), true);
  }
  return {
    countries: [...rows.values()].sort((a, b) => b.count - a.count || a.cc.localeCompare(b.cc)),
    listed,
    listedCountries: listedIn.size,
    accounts: d.network ? d.network.length : null,
    mineListed,
    home: d.nodes.find((n) => n.country)?.country?.toUpperCase(),
  };
}

// ─── Small helpers ───

export const mix = (color: string, pct: number): string =>
  `color-mix(in srgb, ${color} ${pct}%, transparent)`;

export { MIcon, CountryFlag, fmtBytes, fmtDVPN, relativeTime };
