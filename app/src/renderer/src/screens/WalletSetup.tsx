import { useEffect, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { MIcon } from '../components/MIcon';
import { QRCode } from '../components/QRCode';
import { useApp } from '../store/app';
import { fmtDVPN, shortAddr } from '../lib/format';
import { pickCheckPositions, wrongPhraseWords } from '../../../shared/phrase-check';
import { fixed, rich, t } from '../i18n';

export function WalletSetup() {
  const { wallet, setWallet, refreshWallet, navigate, pushToast, confirm, chainHealth } = useApp();
  const rpcDown = chainHealth.length > 0 && chainHealth.every((h) => !h.reachable);

  // Creating, restoring or importing replaces the wallet secret on disk. Never silently.
  const confirmReplace = async (): Promise<boolean> => {
    if (!wallet?.address) return true;
    return confirm({
      title: t('Replace the current wallet?'),
      body: (wallet.secretKind === 'keyfile' ? t('The wallet {address} ({balanceDVPN} tDVPN, {balanceSOL} SOL) will be removed from this device. Only its key file can restore it. Type REPLACE to continue.', { address: wallet.address, balanceDVPN: wallet.balanceDVPN, balanceSOL: fixed(wallet.balanceSOL ?? 0, 4) }) : t('The wallet {address} ({balanceDVPN} tDVPN, {balanceSOL} SOL) will be removed from this device. Only its recovery phrase can restore it. Type REPLACE to continue.', { address: wallet.address, balanceDVPN: wallet.balanceDVPN, balanceSOL: fixed(wallet.balanceSOL ?? 0, 4) })),
      tone: 'danger',
      confirmLabel: t('Replace wallet'),
      requireType: 'REPLACE',
    });
  };
  const [mode, setMode] = useState<'choose' | 'restore' | 'reveal' | 'funded'>(
    wallet?.address ? 'funded' : 'choose',
  );
  const [mnemonic, setMnemonic] = useState('');
  const [freshMnemonic, setFreshMnemonic] = useState<string | null>(null);
  const [confirmedBackup, setConfirmedBackup] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chainError, setChainError] = useState<string | null>(null);

  const doCreate = async () => {
    setError(null);
    if (!(await confirmReplace())) return;
    setBusy(true);
    try {
      const res = await window.api.wallet.create();
      setWallet(res.wallet);
      setFreshMnemonic(res.mnemonic);
      setMode('reveal');
      pushToast({
        title: t('Wallet created'),
        body: t('Save your recovery phrase first.'),
        tone: 'success',
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const mnemonicWordCount = mnemonic.trim().split(/\s+/).filter(Boolean).length;
  const validBip39Lengths = [12, 15, 18, 21, 24];
  const mnemonicLengthOk = validBip39Lengths.includes(mnemonicWordCount);

  const doRestore = async () => {
    setError(null);
    if (!mnemonicLengthOk) {
      setError(
        t('A phrase has 12, 15, 18, 21 or 24 words. You entered {mnemonicWordCount}.', { mnemonicWordCount }),
      );
      return;
    }
    if (!(await confirmReplace())) return;
    setBusy(true);
    try {
      const w = await window.api.wallet.restore(mnemonic.trim());
      setWallet(w);
      setMode('funded');
      pushToast({
        title: t('Wallet restored'),
        body: shortAddr(w.address, 10, 6),
        tone: 'success',
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // Import a solana-keygen key file (64-byte JSON). The file's text goes to the
  // main process, which encrypts it with the OS keychain before writing anything.
  const doImportKeyFile = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    if (file.size > 4096) {
      setError(t('That file is too large to be a key file.'));
      return;
    }
    if (!(await confirmReplace())) return;
    setBusy(true);
    try {
      const w = await window.api.wallet.importKey(await file.text());
      setWallet(w);
      setMode('funded');
      pushToast({ title: t('Wallet imported from key file'), body: shortAddr(w.address, 10, 6), tone: 'success' });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // The funded view needs a wallet. Logging out while this screen is still mounted (right after
  // Create → Continue) used to leave it on 'funded' with no wallet, which renders nothing.
  useEffect(() => {
    if (mode === 'funded' && !wallet?.address) setMode('choose');
  }, [mode, wallet?.address]);

  const doRefresh = async () => {
    setRefreshing(true);
    setChainError(null);
    try {
      await refreshWallet();
    } catch (e) {
      setChainError((e as Error).message);
    } finally {
      setRefreshing(false);
    }
  };

  // Probe chain on entry to the funded view so a balance of 0 with a
  // dead RPC surfaces as "chain unreachable" instead of "wallet empty".
  useEffect(() => {
    if (mode !== 'funded' || !wallet?.address) return;
    let cancelled = false;
    (async () => {
      try {
        await refreshWallet();
        if (!cancelled) setChainError(null);
      } catch (e) {
        if (!cancelled) setChainError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, wallet?.address]);

  const copyAddress = async () => {
    if (!wallet?.address) return;
    await navigator.clipboard.writeText(wallet.address);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className="flex flex-col gap-5 max-w-4xl mx-auto w-full pb-6">
      <PageHeader
        title={t('Wallet setup')}
        subtitle={t('Your recovery phrase or key file is encrypted and stays on this device.')}
      />

      {mode === 'choose' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <ChoiceCard
            icon="add_circle"
            title={t('Create new wallet')}
            desc={t('Get a new 24-word recovery phrase. It is shown once, so write it down.')}
            cta={busy ? t('Working…') : t('Create wallet')}
            ctaIcon="arrow_forward"
            busy={busy}
            onClick={doCreate}
            tone="accent"
          />
          <ChoiceCard
            icon="restore"
            title={t('Restore existing wallet')}
            desc={t('Use a 12 to 24 word recovery phrase, or import a Solana key file.')}
            cta={t('Restore wallet')}
            ctaIcon="arrow_forward"
            busy={false}
            onClick={() => setMode('restore')}
            secondary
            tone="muted"
          />
          {error && <div className="md:col-span-2 callout callout-danger">{error}</div>}
        </div>
      )}

      {mode === 'restore' && (
        <div className="card">
          <div className="card-header">
            <div className="card-title">{t('Restore from recovery phrase or key file')}</div>
          </div>
          <div className="card-body flex flex-col gap-3">
            <p className="text-sm leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              {t('Paste your recovery phrase. It is encrypted at once and never saved as plain text.')}
            </p>
            <textarea
              value={mnemonic}
              onChange={(e) => setMnemonic(e.target.value)}
              rows={4}
              placeholder={t('tribe solution puppy eager nasty lonely …')}
              className="field-input mono-inline text-sm"
              style={{ lineHeight: 1.7 }}
              aria-invalid={mnemonicWordCount > 0 && !mnemonicLengthOk}
            />
            <div
              className="flex items-center justify-between text-[11px]"
              style={{ color: 'var(--text-dim)' }}
            >
              <span>
                {mnemonicWordCount === 0
                  ? t('Awaiting input')
                  : mnemonicLengthOk
                  ? t('{mnemonicWordCount} words, valid length', { mnemonicWordCount })
                  : t('{mnemonicWordCount} words. Needs 12, 15, 18, 21 or 24.', { mnemonicWordCount })}
              </span>
              <span>{t('BIP-39')}</span>
            </div>
            <div
              className="flex items-center justify-between gap-3 px-3 py-2.5"
              style={{ background: 'var(--bg-input)', border: '1px dashed var(--border)', borderRadius: 'var(--radius-md)' }}
            >
              <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                {rich('Or import a <0>Solana key file</0>.', undefined, [<b />])}
              </span>
              <label className="btn btn-secondary btn-sm cursor-pointer">
                <MIcon name="upload_file" size={14} />
                {t('Choose key file')}
                <input
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  disabled={busy}
                  onChange={(e) => void doImportKeyFile(e.target.files?.[0])}
                />
              </label>
            </div>
            {error && <div className="callout callout-danger text-xs">{error}</div>}
            <div className="flex gap-2 justify-end">
              <button
                className="btn btn-secondary"
                onClick={() => setMode('choose')}
                disabled={busy}
              >
                {t('Back')}
              </button>
              <button
                className="btn btn-primary"
                onClick={doRestore}
                disabled={busy || !mnemonicLengthOk}
              >
                {busy ? t('Restoring…') : t('Restore wallet')}
                <MIcon name="arrow_forward" size={14} />
              </button>
            </div>
          </div>
        </div>
      )}

      {mode === 'reveal' && freshMnemonic && (
        <MnemonicReveal
          mnemonic={freshMnemonic}
          copied={copied}
          onCopy={async () => {
            await navigator.clipboard.writeText(freshMnemonic);
            setCopied(true);
            setTimeout(() => setCopied(false), 1400);
          }}
          confirmedBackup={confirmedBackup}
          onConfirm={(v) => setConfirmedBackup(v)}
          onContinue={() => {
            setFreshMnemonic(null);
            setMode('funded');
          }}
        />
      )}

      {mode === 'funded' && wallet?.address && (
        <>
          <div className="card">
            <div className="card-header">
              <div className="card-title">{t('Funding status')}</div>
              <span className="chip chip-success">
                <MIcon name="verified" size={12} />
                {t('Ready')}
              </span>
            </div>
            <div className="card-body flex flex-col gap-4">
              <div className="flex flex-col sm:flex-row items-start sm:items-center gap-4">
                <QRCode value={wallet.address} size={104} />
                <div className="flex-1 min-w-0 w-full">
                  <div
                    className="text-[11px] uppercase tracking-wider mb-1"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    {t('Wallet address')}
                  </div>
                  <div
                    className="mono-inline text-[13px] break-all leading-relaxed"
                    style={{ color: 'var(--text)' }}
                  >
                    {wallet.address}
                  </div>
                  <div
                    className="mt-2 flex items-center gap-3 text-[11px]"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    <span>{shortAddr(wallet.address, 10, 8)}</span>
                    <button
                      onClick={copyAddress}
                      className="flex items-center gap-1"
                      style={{ color: 'var(--accent)' }}
                    >
                      <MIcon name="content_copy" size={12} />
                      {copied ? t('Copied') : t('Copy')}
                    </button>
                  </div>
                </div>
              </div>
              {(chainError || rpcDown) && (
                <div className="callout callout-danger text-xs flex items-start gap-2">
                  <MIcon name="cloud_off" size={14} />
                  <div className="flex-1">
                    <div className="font-medium">{t('Cannot reach Solana devnet')}</div>
                    <div style={{ color: 'var(--text-muted)' }}>
                      {t('The balance may be out of date. No endpoint answered')}
                      {chainError ? <>: <span className="mono-inline">{chainError}</span></> : t('. Check Settings.')}
                    </div>
                  </div>
                </div>
              )}
              <div className="grid grid-cols-2 gap-6">
                <div>
                  <div
                    className="text-[11px] uppercase tracking-wider"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    {t('Current balance')}
                  </div>
                  <div
                    className="mt-1 text-2xl font-medium"
                    style={{ color: 'var(--text)' }}
                  >
                    {fmtDVPN(wallet.balanceDVPN)}{' '}
                    <span className="text-lg" style={{ color: 'var(--text-muted)' }}>
                      tDVPN
                    </span>
                    <span className="text-sm ms-2" style={{ color: 'var(--text-muted)' }}>
                      {t('and {balanceSOL} SOL', { balanceSOL: fixed(wallet.balanceSOL ?? 0, 4) })}
                    </span>
                  </div>
                </div>
                <div>
                  <div
                    className="text-[11px] uppercase tracking-wider"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    {t('Recommended for deploy')}
                  </div>
                  <div
                    className="mt-1 text-2xl font-medium"
                    style={{ color: 'var(--text)' }}
                  >
                    {rich('1 tDVPN + 0.06 SOL <0>per node</0>', undefined, [<span className="text-lg" style={{ color: 'var(--text-muted)' }} />])}
                  </div>
                </div>
              </div>
              <div
                className="text-xs leading-relaxed px-3 py-2.5"
                style={{
                  background: 'var(--bg-input)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-md)',
                  color: 'var(--text-muted)',
                }}
              >
                {rich('<0>How it works.</0> This wallet funds each new node (a 1 tDVPN bond plus SOL for fees) and receives what your nodes earn. Each node has its own key, backed up encrypted in this app.', undefined, [<b style={{ color: 'var(--text)' }} />])}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between">
            <button
              className="btn btn-ghost"
              onClick={() => setMode('choose')}
            >
              <MIcon name="arrow_back" size={14} />
              {t('Back to selection')}
            </button>
            <div className="flex gap-2">
              <button
                className="btn btn-secondary"
                onClick={doRefresh}
                disabled={refreshing}
              >
                <MIcon name="refresh" size={14} />
                {refreshing ? t('Querying chain…') : t('Refresh balance')}
              </button>
              <button
                className="btn btn-primary"
                onClick={() => navigate({ name: 'overview' })}
              >
                {t('Proceed to dashboard')}
                <MIcon name="arrow_forward" size={14} />
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function MnemonicReveal({
  mnemonic,
  copied,
  onCopy,
  confirmedBackup,
  onConfirm,
  onContinue,
}: {
  mnemonic: string;
  copied: boolean;
  onCopy: () => void | Promise<void>;
  confirmedBackup: boolean;
  onConfirm: (v: boolean) => void;
  onContinue: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const words = mnemonic.trim().split(/\s+/);
  // Q0297: Continue opens a check of a few words by position; a wrong or empty word keeps the card open.
  // Hooks: data-phrase-word="N" (tile), data-phrase-check, data-phrase-ask="N" (input, 1-based),
  // data-phrase-check-submit, data-phrase-wrong (error). The words are not in the DOM while the check shows.
  const [checking, setChecking] = useState(false);
  const [positions, setPositions] = useState<number[]>([]);
  const [answers, setAnswers] = useState<string[]>([]);
  const [wrong, setWrong] = useState<number[]>([]);

  if (checking) {
    return (
      <div className="card" data-phrase-check>
        <div className="card-header">
          <div className="card-title">{t('Check your recovery phrase')}</div>
        </div>
        <div className="card-body flex flex-col gap-4">
          <p className="text-sm leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            {t('Enter these words from your written copy to confirm it is correct.')}
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {positions.map((p, i) => (
              <div key={p}>
                <label className="field-label" htmlFor={`pw${p}`}>{t('Word {p}', { p: p + 1 })}</label>
                <input
                  id={`pw${p}`}
                  data-phrase-ask={p + 1}
                  aria-label={t('Word {p}', { p: p + 1 })}
                  className="field-input mono-inline"
                  aria-invalid={wrong.includes(p)}
                  value={answers[i] ?? ''}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(e) => {
                    const next = [...answers];
                    next[i] = e.target.value;
                    setAnswers(next);
                    setWrong([]);
                  }}
                />
              </div>
            ))}
          </div>
          {wrong.length > 0 && (
            <div className="callout callout-danger text-xs" role="alert" data-phrase-wrong={wrong.map((p) => p + 1).join(',')}>
              {wrong.length === 1 ? t('Word {value} does not match. Check your copy, or show the phrase again.', { value: wrong[0] + 1 }) : t('Words {wrong} do not match. Check your copy, or show the phrase again.', { wrong: wrong.map((p) => p + 1).join(', ') })}
            </div>
          )}
          <div className="flex gap-2 justify-end">
            <button className="btn btn-secondary" onClick={() => { setChecking(false); setWrong([]); }}>
              {t('Show the phrase again')}
            </button>
            <button
              className="btn btn-primary"
              data-phrase-check-submit
              onClick={() => {
                const bad = wrongPhraseWords(mnemonic, positions, answers);
                if (bad.length) setWrong(bad);
                else onContinue();
              }}
            >
              {t('Check')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="card"
      style={{
        borderColor: 'color-mix(in srgb, var(--yellow) 45%, var(--border))',
      }}
    >
      <div className="card-header">
        <div
          className="card-title flex items-center gap-2"
          style={{ color: 'var(--yellow)' }}
        >
          <MIcon name="warning" size={18} />
          {t('Record your recovery phrase')}
        </div>
        <span
          className="text-[11px] uppercase tracking-wider px-2 py-1 rounded"
          style={{
            background: 'color-mix(in srgb, var(--yellow) 14%, transparent)',
            border: '1px solid color-mix(in srgb, var(--yellow) 35%, transparent)',
            color: 'var(--yellow)',
          }}
        >
          {t('Displayed only once')}
        </span>
      </div>
      <div className="card-body flex flex-col gap-4">
        <p className="text-sm leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          {t('Write these {words} words down in order. Anyone with them can spend your funds. They are shown once.', { words: words.length })}
        </p>

        <div className="relative">
          <div
            className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2"
            style={{
              background: 'var(--bg-input)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius-md)',
              padding: '14px',
              filter: revealed ? 'none' : 'blur(8px)',
              transition: 'filter 200ms ease',
              userSelect: revealed ? 'auto' : 'none',
              pointerEvents: revealed ? 'auto' : 'none',
            }}
          >
            {words.map((word, i) => (
              <div
                key={`${i}-${word}`}
                data-phrase-word={i + 1}
                className="flex items-center gap-2 px-2.5 py-2"
                style={{
                  background: 'var(--bg-card)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-sm, 8px)',
                }}
              >
                <span
                  className="tabular-nums text-[11px] font-medium"
                  style={{ color: 'var(--text-dim)', minWidth: '1.5rem' }}
                >
                  {String(i + 1).padStart(2, '0')}
                </span>
                <span
                  className="font-mono text-[13px] truncate"
                  style={{ color: 'var(--text)' }}
                >
                  {word}
                </span>
              </div>
            ))}
          </div>

          {!revealed && (
            <button
              type="button"
              onClick={() => setRevealed(true)}
              className="absolute inset-0 flex flex-col items-center justify-center gap-2"
              style={{
                background: 'color-mix(in srgb, var(--bg) 55%, transparent)',
                borderRadius: 'var(--radius-md)',
                color: 'var(--text)',
              }}
            >
              <MIcon name="visibility" size={22} />
              <span className="text-sm font-medium">{t('Click to reveal phrase')}</span>
              <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {t('Make sure no one can see your screen')}
              </span>
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            className="btn btn-secondary text-xs"
            onClick={() => void onCopy()}
            disabled={!revealed}
          >
            <MIcon name="content_copy" size={14} />
            {copied ? t('Copied') : t('Copy phrase')}
          </button>
          {revealed && (
            <button
              className="btn btn-ghost text-xs"
              onClick={() => setRevealed(false)}
              title={t('Hide the phrase')}
            >
              <MIcon name="visibility_off" size={14} />
              {t('Hide')}
            </button>
          )}
          <span
            className="text-[11px] ms-auto"
            style={{ color: 'var(--text-dim)' }}
          >
            {t('{words} words, BIP-39', { words: words.length })}
          </span>
        </div>

        <label
          className="flex items-start gap-2 text-sm cursor-pointer select-none"
          style={{ color: 'var(--text)' }}
        >
          <input
            type="checkbox"
            checked={confirmedBackup}
            onChange={(e) => onConfirm(e.target.checked)}
            className="h-4 w-4 mt-0.5 flex-shrink-0"
          />
          <span className="leading-snug">
            {t('I saved my recovery phrase. Without it, the wallet cannot be recovered.')}
          </span>
        </label>

        <div className="flex justify-end">
          <button
            className="btn btn-primary"
            disabled={!confirmedBackup}
            onClick={() => {
              if (!positions.length) setPositions(pickCheckPositions(words.length));
              setAnswers([]);
              setChecking(true);
            }}
          >
            {t('Continue')}
            <MIcon name="arrow_forward" size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}

function ChoiceCard({
  icon,
  title,
  desc,
  cta,
  ctaIcon,
  onClick,
  busy,
  secondary,
  tone = 'accent',
}: {
  icon: string;
  title: string;
  desc: string;
  cta: string;
  ctaIcon: string;
  onClick: () => void;
  busy: boolean;
  secondary?: boolean;
  tone?: 'accent' | 'muted';
}) {
  const isAccent = tone === 'accent';
  const tileBg = isAccent
    ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
    : 'color-mix(in srgb, var(--text-muted) 10%, transparent)';
  const tileBorder = isAccent
    ? '1px solid color-mix(in srgb, var(--accent) 35%, transparent)'
    : '1px solid var(--border)';
  const tileColor = isAccent ? 'var(--accent)' : 'var(--text-muted)';
  return (
    <div className="card flex flex-col h-full">
      <div className="card-body flex flex-col items-center text-center flex-1 gap-5 p-8">
        <div
          className="rounded-2xl grid place-items-center"
          style={{
            height: 88,
            width: 88,
            background: tileBg,
            border: tileBorder,
            color: tileColor,
          }}
        >
          <MIcon name={icon} size={44} />
        </div>
        <div className="flex flex-col gap-2 items-center">
          <div className="text-xl font-medium leading-tight" style={{ color: 'var(--text)' }}>
            {title}
          </div>
          <p className="text-sm leading-relaxed max-w-xs" style={{ color: 'var(--text-muted)' }}>
            {desc}
          </p>
        </div>
        <div className="flex-1" />
        <button
          onClick={onClick}
          disabled={busy}
          className={`btn ${secondary ? 'btn-secondary' : 'btn-primary'} w-full`}
        >
          <MIcon name={ctaIcon} size={14} />
          {cta}
        </button>
      </div>
    </div>
  );
}
