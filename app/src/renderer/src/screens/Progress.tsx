import { useEffect, useMemo, useRef } from 'react';
import { PageHeader } from '../components/PageHeader';
import { ProgressRing } from '../components/ProgressRing';
import { MIcon } from '../components/MIcon';
import { useApp } from '../store/app';
import type { DeployPhase } from '../../../shared/types';
import { type Msg, msg, rich, t } from '../i18n';

interface Props {
  jobId: string;
  moniker: string;
  origin?: 'local' | 'ssh';
}

const STEP_NAMES: Partial<Record<DeployPhase, Msg>> = {
  connecting: msg('SSH connection'),
  preflight: msg('Host checks'),
  'docker-check': msg('Docker engine'),
  'image-build': msg('Node image'),
  fund: msg('Node funding'),
  keygen: msg('Node setup'),
  configure: msg('Configuration & registration'),
  starting: msg('Container startup'),
  verifying: msg('Network checks'),
};

const PHASE_ORDER: DeployPhase[] = [
  'connecting',
  'docker-check',
  'preflight',
  'image-build',
  'fund',
  'keygen',
  'configure',
  'starting',
  'verifying',
  'done',
];

export function Progress({ jobId, moniker, origin }: Props) {
  const { progress, navigate, setProgress, seedAck, deployLogs, pushToast, requestSeedShow, nodes } =
    useApp();
  const logRef = useRef<HTMLPreElement | null>(null);

  const rawLines = deployLogs[jobId] ?? [];
  const lines = useMemo(() => rawLines, [rawLines]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [lines.length]);

  const isOurJob = progress && progress.jobId === jobId;
  // The main process keeps a finished job's frame for only 60 s. Without a frame
  // the screen must not look like a deploy that never started: the log tells us
  // whether this job finished, and the node list confirms it.
  const loggedOutcome = useMemo(() => {
    if (lines.some((line) => line.includes('is listed on Solana devnet'))) return 'done';
    if (lines.some((line) => line.includes('Deploy cancelled by user'))) return 'cancelled';
    if (lines.some((line) => line.includes('Deployment failed'))) return 'error';
    return undefined;
  }, [lines]);
  const expired = !isOurJob && lines.length > 0;
  const phase = isOurJob ? progress.phase : loggedOutcome;
  const percent = isOurJob ? progress.percent : phase === 'done' ? 100 : 0;
  const message = phase === 'error'
    ? t('See deployment log')
    : isOurJob
      ? progress.message
      : loggedOutcome === 'done' ? t('Node deployed')
      : loggedOutcome === 'cancelled' ? t('Cancelled')
      : expired ? t('Last update in log') : t('Preparing deployment');
  const imageStep = isOurJob && phase === 'image-build' ? progress.message : '';
  // A phase may be reported again later (e.g. a preflight line during funding), so
  // the pipeline tracks the furthest step reached and never moves backwards.
  const maxIdxRef = useRef<{ jobId: string; idx: number }>({ jobId, idx: -1 });
  if (maxIdxRef.current.jobId !== jobId) maxIdxRef.current = { jobId, idx: -1 };
  const rawIdx = phase ? PHASE_ORDER.indexOf(phase) : -1;
  if (phase !== 'error' && phase !== 'cancelled' && rawIdx > maxIdxRef.current.idx) {
    maxIdxRef.current.idx = rawIdx;
  }
  const currentIdx = phase === 'done' ? PHASE_ORDER.length - 1 : maxIdxRef.current.idx;
  const seedPending = phase === 'done' && !!progress?.mnemonicForBackup && !seedAck[jobId];

  const { clearDeployLog } = useApp.getState();

  const onCancel = async () => {
    await window.api.deploy.cancel(jobId);
    setProgress(null);
    clearDeployLog(jobId);
    navigate({ name: 'nodes' });
  };

  const onDone = () => {
    if (seedPending) {
      pushToast({
        title: t('Save your recovery phrase first'),
        body: t('Confirm you saved it, then open the node.'),
        tone: 'warn',
      });
      return;
    }
    setProgress(null);
    clearDeployLog(jobId);
    // The frame may have expired; fall back to the node this page was opened for.
    const id = progress?.nodeId ?? nodes.find((n) => n.moniker === moniker)?.id;
    if (id) navigate({ name: 'node-details', id });
    else navigate({ name: 'nodes' });
  };

  const statusTone =
    phase === 'done'
      ? 'chip-success'
      : phase === 'error'
        ? 'chip-danger'
        : phase === 'cancelled'
          ? 'chip-warn'
          : 'chip-accent';
  const statusLabel =
    phase === 'done'
      ? t('Online')
      : phase === 'error'
        ? t('Failed')
        : phase === 'cancelled'
          ? t('Cancelled')
          : expired ? t('Status unavailable') : t('In progress');

  return (
    <div className="flex flex-col gap-3">
      <PageHeader
        breadcrumb={
          <>
            {rich('Deploy <0/>', undefined, [<span className="mono-inline">{jobId.slice(0, 13)}</span>])}
          </>
        }
        title={moniker}
        right={
          <>
            <span
              className={`chip ${statusTone}`}
              style={{ padding: '6px 12px', fontSize: '12.5px', alignSelf: 'center' }}
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{
                  background:
                    phase === 'done'
                      ? 'var(--green)'
                      : phase === 'error'
                        ? 'var(--red)'
                        : phase === 'cancelled'
                          ? 'var(--yellow)'
                          : 'var(--accent)',
                }}
              />
              {statusLabel}
            </span>
            {phase === 'done' ? (
              <>
                <button
                  className="btn btn-secondary"
                  onClick={() =>
                    navigate({ name: origin === 'ssh' ? 'deploy-ssh' : 'deploy-local' })
                  }
                  title={t('Start another deployment')}
                >
                  <MIcon name="add" size={14} />
                  {t('Host another node')}
                </button>
                <button
                  className="btn btn-primary"
                  onClick={onDone}
                  aria-disabled={seedPending}
                  title={seedPending ? t('Save the recovery phrase first (dialog below)') : undefined}
                  style={seedPending ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                >
                  <MIcon name={seedPending ? 'lock' : 'arrow_forward'} size={14} />
                  {t('Open node')}
                </button>
              </>
            ) : phase === 'error' || phase === 'cancelled' ? (
              <button
                className="btn btn-secondary"
                onClick={() => {
                  setProgress(null);
                  clearDeployLog(jobId);
                  navigate({ name: 'nodes' });
                }}
              >
                <MIcon name="arrow_back" size={14} />
                {t('Back')}
              </button>
            ) : (
              <>
                <button className="btn btn-secondary" onClick={() => navigate({ name: 'overview' })}>
                  {t('Run in background')}
                </button>
                <button className="btn btn-danger" onClick={onCancel}>
                  <MIcon name="close" size={14} />
                  {t('Cancel')}
                </button>
              </>
            )}
          </>
        }
      />

      {seedPending && (
        <div
          className="flex items-center gap-3 px-4 py-3"
          style={{
            background: 'color-mix(in srgb, var(--yellow) 12%, transparent)',
            border: '1px solid color-mix(in srgb, var(--yellow) 38%, transparent)',
            borderRadius: 'var(--radius-md)',
          }}
        >
          <MIcon name="key" size={18} />
          <div className="flex-1 min-w-0">
            <div className="text-[13px] font-medium" style={{ color: 'var(--text)' }}>
              {t('Save your recovery phrase')}
            </div>
            <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              {t('It is shown once. Store it offline.')}
            </div>
          </div>
          <button
            className="btn btn-primary btn-sm flex-shrink-0"
            onClick={() => requestSeedShow(jobId)}
          >
            <MIcon name="key" size={14} />
            {t('Show recovery phrase')}
          </button>
        </div>
      )}

      {(imageStep === 'Downloading node image' || imageStep === 'Building node image') && (
        <div
          className="flex items-start gap-3 px-4 py-3"
          style={{
            background: 'color-mix(in srgb, var(--accent) 9%, transparent)',
            border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)',
            borderRadius: 'var(--radius-md)',
          }}
        >
          <MIcon name="schedule" size={18} />
          <div className="flex-1 min-w-0">
            <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              {imageStep === 'Downloading node image' ? t('The first download is about 100 MB. You can run this deployment in the background.') : t('Building from source can take 10–20 minutes. You can run this deployment in the background.')}
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-12 gap-4">
        <div className="card col-span-12 lg:col-span-4 flex flex-col">
          <div className="card-body flex flex-col items-center gap-4">
            <ProgressRing
              percent={percent}
              label={t(message)}
            />
          </div>

          <div
            className="px-[22px] py-4"
            style={{ borderTop: '1px solid var(--border)' }}
          >
            <div
              className="text-[11px] uppercase tracking-wider mb-3"
              style={{ color: 'var(--text-muted)' }}
            >
              {t('Deployment steps')}
            </div>
            <ol className="flex flex-col gap-2">
              {PHASE_ORDER.slice(0, -1).map((p, idx) => {
                // This computer is not reached over SSH; the step was ticked although it never ran.
                if (p === 'connecting' && origin === 'local') return null;
                if (p === 'docker-check' && origin === 'ssh') return null;
                const state =
                  phase === 'error' && idx === currentIdx
                    ? 'error'
                    : idx < currentIdx || phase === 'done'
                      ? 'done'
                      : idx === currentIdx
                        ? 'active'
                        : 'pending';
                const dot =
                  state === 'done'
                    ? 'var(--green)'
                    : state === 'active'
                      ? 'var(--accent)'
                      : state === 'error'
                        ? 'var(--red)'
                        : 'var(--border-strong)';
                const textColor =
                  state === 'pending' ? 'var(--text-dim)' : 'var(--text)';
                return (
                  <li key={p} className="flex items-center gap-3 text-xs">
                    <span
                      className="h-2 w-2 rounded-full flex-shrink-0"
                      style={{
                        background: dot,
                        boxShadow:
                          state === 'active' ? '0 0 0 4px var(--accent-glow)' : 'none',
                      }}
                    />
                    <span style={{ color: textColor }}>{t(STEP_NAMES[p])}</span>
                  </li>
                );
              })}
            </ol>
          </div>
        </div>

        <div className="card col-span-12 lg:col-span-8 flex flex-col min-h-0 overflow-hidden">
          <div className="card-header">
            <div className="card-title flex items-center gap-2">
              <MIcon name="terminal" size={14} />
              {t('Deployment log')}
            </div>
            <span className="mono-tag">deploy.log</span>
          </div>
          <div className="p-[22px]" style={{ height: '60vh', minHeight: 320 }}>
            <pre
              ref={logRef}
              className="h-full w-full overflow-auto text-[12px] leading-[1.65] whitespace-pre-wrap"
              style={{
                fontFamily: 'var(--font-mono)',
                background: 'var(--bg-input)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius-md)',
                color: 'var(--text-muted)',
                padding: '14px 16px',
              }}
            >
              {lines.length ? lines.join('\n') : t('[waiting for output…]')}
            </pre>
          </div>
        </div>
      </div>

    </div>
  );
}
