import type { DeployedNode, NodeLiveStatus } from '../../../shared/types';
import { useApp } from '../store/app';
import { fmtDVPN, fmtDVPNExact } from './format';
import { t } from '../i18n';

// ─── Withdrawing earnings to the wallet (My Nodes and Earnings share this) ───

type Statuses = Record<string, NodeLiveStatus | undefined>;

/** tDVPN already on the node key plus revenue still held on chain (a withdrawal moves the revenue to the key first). */
export const withdrawable = (node: DeployedNode, statuses: Statuses): number => node.balanceDVPN + (statuses[node.id]?.revenueDVPN ?? 0);

/**
 * Earnings can be withdrawn from a node that is registered and not on its way out: a node being
 * removed returns its funds (and its bond) through the removal, one still deploying holds its funding.
 */
export const canWithdraw = (node: DeployedNode): boolean => node.registeredOnChain && !node.removalStage;

/** Nodes with something to withdraw. */
export const claimableNodes = (nodes: readonly DeployedNode[], statuses: Statuses): DeployedNode[] =>
  nodes.filter((n) => canWithdraw(n) && withdrawable(n, statuses) > 0.000001);

/**
 * Ask, then withdraw from each node in turn and report. One at a time: every withdrawal signs and
 * sends on the same RPC pool, and parallel sends would pile onto one RPC node.
 * Resolves false when the user declined or there was nothing to withdraw.
 */
export async function claimFrom(targets: readonly DeployedNode[]): Promise<boolean> {
  const { confirm, pushToast, dismissToast, refreshNodes, refreshStatus, liveStatuses } = useApp.getState();
  if (targets.length === 0) return false;
  const total = targets.reduce((sum, n) => sum + withdrawable(n, liveStatuses), 0);
  const ok = await confirm({
    title: targets.length === 1 ? t('Withdraw rewards from {claimable} node?', { claimable: targets.length }) : t('Withdraw rewards from {claimable} nodes?', { claimable: targets.length }),
    body: t('Sends {totalClaimable} tDVPN to your wallet. Each node keeps a small amount for network fees.', { totalClaimable: fmtDVPNExact(total) }),
    tone: 'info',
    confirmLabel: t('Withdraw {totalClaimable} tDVPN', { totalClaimable: fmtDVPNExact(total) }),
  });
  if (!ok) return false;

  const progressId = pushToast({
    title: targets.length === 1 ? t('Withdrawing from {claimable} node…', { claimable: targets.length }) : t('Withdrawing from {claimable} nodes…', { claimable: targets.length }),
    tone: 'info',
    durationMs: 120_000,
  });
  let claimed = 0;
  let claimedAmount = 0;
  const failures: { moniker: string; error: string }[] = [];
  for (const node of targets) {
    try {
      const res = await window.api.nodes.withdraw({ nodeId: node.id });
      if (res.ok) {
        claimed += 1;
        claimedAmount += withdrawable(node, liveStatuses);
      } else {
        failures.push({ moniker: node.moniker, error: res.error ?? 'unknown' });
      }
    } catch (err) {
      failures.push({ moniker: node.moniker, error: (err as Error).message });
    }
  }
  dismissToast(progressId);
  if (failures.length === 0) {
    pushToast({
      title: claimed === 1 ? t('Withdrew about {claimedAmount} tDVPN from {claimed} node', { claimedAmount: fmtDVPN(claimedAmount), claimed }) : t('Withdrew about {claimedAmount} tDVPN from {claimed} nodes', { claimedAmount: fmtDVPN(claimedAmount), claimed }),
      tone: 'success',
    });
  } else {
    pushToast({
      title: t('Withdrew from {claimed}, {failures} failed', { claimed, failures: failures.length }),
      body: `${failures[0].moniker}: ${failures[0].error.slice(0, 140)}`,
      tone: claimed > 0 ? 'warn' : 'error',
    });
  }
  await refreshNodes();
  // The on-chain revenue is read with the status: without this the row keeps the amount just withdrawn.
  await Promise.all(targets.map((n) => refreshStatus(n.id).catch((err: unknown) => console.warn('status refresh after withdrawal failed', n.id, err))));
  return true;
}
