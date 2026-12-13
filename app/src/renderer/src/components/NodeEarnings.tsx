import { useEffect, useState } from 'react';
import type { EarningsRange, EarningsSummary } from '../../../shared/types';
import { EarningsChart } from './EarningsChart';
import { t } from '../i18n';

// ─── One node's earnings over time (the node page) ───

export function NodeEarnings({ nodeId, range }: { nodeId: string; range: EarningsRange }) {
  const [summary, setSummary] = useState<EarningsSummary | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const load = () =>
      window.api.earnings.summary({ range, split: 'none', nodeId }).then(
        (s) => {
          if (!live) return;
          setSummary(s);
          setFailed(false);
        },
        (err: unknown) => {
          console.warn('node earnings: read failed', err);
          if (live) setFailed(true);
        },
      );
    void load();
    const every = window.setInterval(() => void load(), 60_000);
    return () => {
      live = false;
      window.clearInterval(every);
    };
  }, [nodeId, range]);
  if (!summary) return <div className="node-usage-empty">{failed ? t('The earnings could not be read') : t('Loading…')}</div>;
  return <EarningsChart summary={summary} height={132} />;
}
