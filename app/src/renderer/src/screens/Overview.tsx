import { useCallback, useEffect, useMemo, useState } from 'react';
import type { NetworkSnapshot } from '../../../shared/types';
import { GetStarted } from '../components/GetStarted';
import { useApp } from '../store/app';
import { nodeHealth } from '../../../shared/node-health';
import { relativeTime } from '../lib/format';
import type { HomeData } from './overview/shared';
import { Horizon } from './overview/horizon';

// v2: older snapshots counted nodes whose listing had run out as listed.
const SNAPSHOT_KEY = 'nm.networkSnapshot.v2';

function loadSnapshot(): NetworkSnapshot | null {
  try {
    const raw = window.localStorage.getItem(SNAPSHOT_KEY);
    if (!raw) return null;
    const snap = JSON.parse(raw) as NetworkSnapshot;
    return Array.isArray(snap.nodes) && typeof snap.fetchedAt === 'number' ? snap : null;
  } catch (err) {
    console.warn('home: could not read the saved network snapshot', err);
    return null;
  }
}

function saveSnapshot(snap: NetworkSnapshot): void {
  try {
    window.localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snap));
  } catch (err) {
    console.warn('home: could not save the network snapshot', err);
  }
}

export function Overview() {
  const {
    nodes,
    events,
    wallet,
    navigate,
    refreshWallet,
    refreshNodes,
    refreshEvents,
    liveStatuses,
    refreshStatus,
  } = useApp();

  useEffect(() => {
    for (const n of nodes) {
      if (!liveStatuses[n.id]) void refreshStatus(n.id);
    }
    // Push updates via onLiveStatus keep liveStatuses fresh; we only prime
    // entries that have never been seen. Intentionally exclude liveStatuses
    // from deps — its identity changes on every push and would re-trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, refreshStatus]);

  const totals = useMemo(() => {
    let peers = 0;
    let unread = 0;
    let online = 0;
    let pending = 0;
    let traffic = 0;
    let earned: number | null = null;
    for (const n of nodes) {
      const s = liveStatuses[n.id];
      if (s && nodeHealth(n, s).state === 'online') {
        online++;
        if (s.sshDisconnected) unread++;
        peers += s.sessions;
        traffic += (s.bytesIn ?? 0) + (s.bytesOut ?? 0);
      }
      pending += s?.revenueDVPN ?? 0;
      if (s?.earnedDVPN !== undefined) earned = (earned ?? 0) + s.earnedDVPN;
    }
    const earnings = nodes.reduce((sum, n) => sum + n.balanceDVPN, 0);
    // Every online node's sessions are unreadable: the count is unknown, not 0.
    return { peers: online > 0 && unread === online ? null : peers, online, pending, traffic, earnings, earned };
  }, [nodes, liveStatuses]);

  const [lastRefreshed, setLastRefreshed] = useState<number>(() => Date.now());
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(id);
  }, []);

  // Every node on chain, for the globe and the network summary, over plain RPC. When the
  // read fails the page shows the user's own nodes alone.
  // The last good read is kept in localStorage, so the page still shows the network (with its
  // age) when no RPC answers.
  const [network, setNetwork] = useState<NetworkSnapshot | null>(loadSnapshot);
  const [networkState, setNetworkState] = useState<HomeData['networkState']>(() => (loadSnapshot() ? 'ready' : 'loading'));
  const loadNetwork = useCallback((force = false) => {
    window.api.nodes.network(force).then(
      (snap) => {
        setNetwork(snap);
        setNetworkState('ready');
        saveSnapshot(snap);
      },
      (err: unknown) => {
        console.warn('home: network read failed', err);
        setNetworkState((prev) => (prev === 'ready' ? 'ready' : 'unavailable'));
      },
    );
  }, []);
  useEffect(() => {
    loadNetwork();
  }, [loadNetwork]);

  const data: HomeData = {
    nodes,
    events,
    wallet,
    statuses: liveStatuses,
    network: network?.nodes ?? null,
    networkAt: network?.fetchedAt ?? null,
    networkState,
    ...totals,
    total: nodes.length,
    hasNodes: nodes.length > 0,
    stale: Math.floor((now - lastRefreshed) / 1000) > 90,
    updated: relativeTime(new Date(lastRefreshed).toISOString()),
    refresh: () => {
      void refreshWallet();
      void refreshNodes();
      void refreshEvents();
      for (const n of nodes) void refreshStatus(n.id);
      loadNetwork(true);
      setLastRefreshed(Date.now());
    },
    go: navigate,
  };

  return (
    <div className="flex flex-col" style={{ gap: 16, minHeight: 'calc(100vh - var(--header-h) - 42px)' }}>
      <GetStarted />

      <Horizon d={data} />
    </div>
  );
}
