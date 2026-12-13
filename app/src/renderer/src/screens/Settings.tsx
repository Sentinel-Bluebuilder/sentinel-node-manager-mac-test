import { useEffect, useRef, useState } from 'react';
import { ChainHostCard } from '../components/ChainHostCard';
import { SavedLoginsCard } from '../components/SavedLoginsCard';
import { PageHeader } from '../components/PageHeader';
import { LanguagePicker } from '../components/LanguagePicker';
import { MIcon } from '../components/MIcon';
import { useApp, type Route } from '../store/app';
import { Switch } from '../components/Switch';
import type { AppSettings, ChainHealth } from '../../../shared/types';
import './system.css';
import './settings.css';
import { type Msg, msg, t } from '../i18n';

type SettingsSection = NonNullable<Extract<Route, { name: 'settings' }>['section']>;
const SECTIONS: { id: SettingsSection; label: Msg }[] = [
  { id: 'network', label: msg('Network') },
  { id: 'runtime', label: msg('Node runtime') },
  { id: 'app', label: msg('App preferences') },
  { id: 'servers', label: msg('Servers') },
];

export function Settings() {
  const {
    settings,
    refreshSettings,
    saveSettings,
    chainHealth,
    refreshChainHealth,
    pushToast,
    route,
  } = useApp();
  const [section, setSection] = useState<SettingsSection>(route.name === 'settings' && route.section ? route.section : 'network');
  const [draft, setDraft] = useState<AppSettings | null>(settings);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!settings) void refreshSettings();
    void refreshChainHealth();
  }, [settings, refreshSettings, refreshChainHealth]);

  useEffect(() => {
    const id = setInterval(() => {
      void refreshChainHealth();
    }, 60_000);
    return () => clearInterval(id);
  }, [refreshChainHealth]);

  // Re-sync the draft from saved settings only while nothing is being edited here,
  // so a save from another screen does not throw away unsaved changes.
  useEffect(() => {
    setDraft((d) => (d && settings && JSON.stringify(d) !== JSON.stringify(settings) && dirtyRef.current ? d : settings));
  }, [settings]);
  const dirtyRef = useRef(false);

  if (!draft) {
    return (
      <div className="sy-page">
        <PageHeader title={t('Settings')} />
        <div className="card skeleton" style={{ height: 280 }} />
      </div>
    );
  }

  const update = (patch: Partial<AppSettings>) => {
    dirtyRef.current = true;
    setDraft({ ...draft, ...patch });
  };

  const save = async () => {
    setSaving(true);
    try {
      await saveSettings(draft);
      dirtyRef.current = false;
      pushToast({ title: t('Settings saved'), tone: 'success' });
      await refreshChainHealth();
    } catch (err) {
      // The main process refuses a bad value (wrong folder, bad RPC URL) instead of storing it.
      pushToast({ title: t('Settings not saved'), body: (err as Error).message, tone: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const dirty = JSON.stringify(draft) !== JSON.stringify(settings);

  const gasPriceValid = Number.isInteger(Number(draft.priorityFeeMicroLamports)) && Number(draft.priorityFeeMicroLamports) >= 0;
  const trimmedRpc = draft.rpcUrls.map((u) => u.trim()).filter((u) => u.length > 0);
  const rpcInvalid = trimmedRpc.filter((u) => !/^https?:\/\/[^\s]+$/.test(u));
  const rpcAllValid = trimmedRpc.length > 0 && rpcInvalid.length === 0;
  const canSave = dirty && !saving && gasPriceValid && rpcAllValid;

  const checkRpc = async () => {
    setChecking(true);
    try {
      await refreshChainHealth();
    } finally {
      setChecking(false);
    }
  };

  const saveBlocked = !gasPriceValid
    ? t('The priority fee must be a whole number, 0 or more.')
    : !rpcAllValid
      ? t('Every RPC endpoint must be a web address starting with http or https.')
      : undefined;

  return (
    <div className="sy-page settings-page">
      <PageHeader
        title={t('Settings')}
        subtitle={t('How this app reaches Solana, gets the node software and behaves on this computer.')}
        right={
          <>
            {dirty && <span className="sy-tag sy-tone-yellow">{t('Not saved yet')}</span>}
            <button className="btn btn-primary" onClick={save} disabled={!canSave} title={saveBlocked}>
              <MIcon name="check" size={14} />
              {saving ? t('Saving…') : t('Save changes')}
            </button>
          </>
        }
      />

      <nav className="settings-nav" aria-label={t('Settings sections')}>
        {SECTIONS.map((item) => (
          <button key={item.id} type="button" aria-pressed={section === item.id}
            aria-controls={`settings-${item.id}`} onClick={() => setSection(item.id)}>
            {t(item.label)}
          </button>
        ))}
      </nav>
      {dirty && saveBlocked && section !== 'network' && (
        <div className="settings-validation" role="status">
          {saveBlocked}
          <button className="btn btn-secondary btn-sm" onClick={() => setSection('network')}>{t('Review network settings')}</button>
        </div>
      )}
      <div id="settings-network" className="settings-panel" hidden={section !== 'network'}>
        <section className="card sy-card sy-in">
          <div className="card-header sy-head">
            <div className="sy-head-main">
              <MIcon name="hub" size={16} />
              <h2 className="card-title">{t('Solana network')}</h2>
            </div>
            <span className="sy-tag sy-tone-accent">Solana devnet</span>
          </div>
          <RpcEndpoints
            urls={draft.rpcUrls}
            onChange={(rpcUrls) => update({ rpcUrls })}
            chainHealth={chainHealth}
            rpcAllValid={rpcAllValid}
            trimmedCount={trimmedRpc.length}
            invalidUrls={rpcInvalid}
            checking={checking}
            onCheck={() => void checkRpc()}
          />
          <div className="sy-set">
            <div className="sy-set-main">
              <div className="sy-row-title">{t('Priority fee')}</div>
              <div className={`sy-caption${gasPriceValid ? '' : ' sy-err'}`}>
                {gasPriceValid
                  ? t('Extra paid to go first, in micro-lamports per compute unit. 0 is fine on devnet.')
                  : t('Enter a whole number, 0 or more.')}
              </div>
            </div>
            <div className="sy-set-ctl">
              <input
                className={`field-input${gasPriceValid ? '' : ' sy-bad'}`}
                value={String(draft.priorityFeeMicroLamports)}
                onChange={(e) =>
                  update({ priorityFeeMicroLamports: Number(e.target.value.replace(/[^0-9]/g, '') || 0) })
                }
                aria-label={t('Priority fee in micro-lamports per compute unit')}
                aria-invalid={!gasPriceValid}
              />
            </div>
          </div>
          <div className="sy-set">
            <div className="sy-set-main">
              <div className="sy-row-title">{t('Program')}</div>
              <div className="sy-caption">{t('The Sentinel program every node is listed on.')}</div>
            </div>
            <span className="sy-mono">{t('J52dyXW3…TBXs')}</span>
          </div>
        </section>
      </div>
      <div id="settings-runtime" className="settings-panel" hidden={section !== 'runtime'}>
        <section className="card sy-card">
          <div className="card-header sy-head">
            <div className="sy-head-main">
              <MIcon name="package_2" size={16} />
              <h2 className="card-title">{t('Node software')}</h2>
            </div>
          </div>
          <div className="sy-set">
            <div className="sy-set-main">
              <div className="sy-row-title">{t('Image source')}</div>
              <div className="sy-caption">
                {draft.nodeImageSource === 'source'
                  ? t('Each server builds it from the folder below. Takes 10 to 20 minutes and needs Docker buildx.')
                  : t('Each server downloads the published version once and checks it is genuine.')}
              </div>
            </div>
            <div className="sy-seg" role="group" aria-label={t('Where the node software comes from')}>
              <button
                type="button"
                className={draft.nodeImageSource === 'prebuilt' ? 'is-on' : ''}
                aria-pressed={draft.nodeImageSource === 'prebuilt'}
                onClick={() => update({ nodeImageSource: 'prebuilt' })}
              >
                {t('Download')}
              </button>
              <button
                type="button"
                className={draft.nodeImageSource === 'source' ? 'is-on' : ''}
                aria-pressed={draft.nodeImageSource === 'source'}
                onClick={() => update({ nodeImageSource: 'source' })}
              >
                {t('Build from source')}
              </button>
            </div>
          </div>
          {draft.nodeImageSource === 'source' && (
            <div className="sy-set settings-path">
              <div className="sy-set-main">
                <div className="sy-row-title">{t('Source folder')}</div>
                <div className="sy-caption">{t('Local source tree used to build the node image.')}</div>
              </div>
              <input
                className="field-input mono-inline"
                value={draft.upstreamDir}
                onChange={(e) => update({ upstreamDir: e.target.value })}
                aria-label={t('Source folder')}
              />
            </div>
          )}
        </section>
        <section className="card sy-card">
          <div className="card-header sy-head">
            <div className="sy-head-main">
              <MIcon name="deployed_code" size={16} />
              <h2 className="card-title">{t('Docker socket')}</h2>
            </div>
            <span className="sy-tag sy-tone-off">{draft.dockerSocket.trim() ? t('Custom') : t('Automatic')}</span>
          </div>
          <div className="sy-set settings-path">
            <div className="sy-set-main">
              <div className="sy-row-title">{t('Socket path')}</div>
              <div className="sy-caption">{t('Leave empty for automatic detection. Set a path for Colima, Podman or rootless Docker.')}</div>
            </div>
            <input
              value={draft.dockerSocket}
              onChange={(e) => update({ dockerSocket: e.target.value })}
              placeholder="/var/run/docker.sock"
              className="field-input mono-inline"
              aria-label={t('Docker socket path')}
            />
          </div>
        </section>
      </div>
      <div id="settings-app" className="settings-panel" hidden={section !== 'app'}>
        <section className="card sy-card">
          <div className="card-header sy-head">
            <div className="sy-head-main">
              <MIcon name="tune" size={16} />
              <h2 className="card-title">{t('Window and shutdown')}</h2>
            </div>
          </div>
          <div className="sy-set">
            <div className="sy-set-main">
              <div className="sy-row-title">{t('Language')}</div>
              <div className="sy-caption">{t('Applies at once. The command line and logs stay in English.')}</div>
            </div>
            <LanguagePicker wide />
          </div>
          <ToggleRow
            title={t('Keep running in the tray')}
            line={t('Closing the window hides it, so the app keeps watching your nodes. Quit from the tray menu.')}
            checked={draft.minimizeToTrayOnClose}
            onChange={(v) => update({ minimizeToTrayOnClose: v })}
          />
          <ToggleRow
            title={t('Stop nodes when the app quits')}
            line={t('Off, nodes keep running in Docker and keep earning.')}
            checked={draft.stopNodesOnQuit}
            onChange={(v) => update({ stopNodesOnQuit: v })}
          />
          <ToggleRow
            title={t('Stop the CLI server when the app quits')}
            line={t('The server lets PowerShell and AI agents use this app\'s commands.')}
            checked={draft.stopCliServerOnQuit}
            onChange={(v) => update({ stopCliServerOnQuit: v })}
          />
        </section>
        <section className="card sy-card">
          <div className="card-header sy-head">
            <div className="sy-head-main">
              <MIcon name="autorenew" size={16} />
              <h2 className="card-title">{t('Background refresh')}</h2>
            </div>
          </div>
          <IntervalRow
            title={t('Wallet balance')}
            line={t('How often SOL and tDVPN balances are read.')}
            min={10}
            max={600}
            step={5}
            value={draft.walletRefreshIntervalSec}
            onChange={(v) => update({ walletRefreshIntervalSec: v })}
          />
          <IntervalRow
            title={t('Node status')}
            line={t('How often each node\'s users, earnings and reachability are read.')}
            min={15}
            max={600}
            step={5}
            value={draft.nodeRefreshIntervalSec}
            onChange={(v) => update({ nodeRefreshIntervalSec: v })}
          />
        </section>
      </div>
      <div id="settings-servers" className="settings-panel" hidden={section !== 'servers'}>
        <ChainHostCard />
        <SavedLoginsCard />
      </div>
    </div>
  );
}

function ToggleRow({
  title,
  line,
  checked,
  onChange,
}: {
  title: string;
  line: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="sy-set">
      <div className="sy-set-main">
        <div className="sy-row-title">{t(title)}</div>
        <div className="sy-caption">{t(line)}</div>
      </div>
      <Switch checked={checked} onChange={onChange} label="" title={title} />
    </div>
  );
}

function IntervalRow({
  title,
  line,
  min,
  max,
  step,
  value,
  onChange,
}: {
  title: string;
  line: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (next: number) => void;
}) {
  const clamp = (n: number) => Math.max(min, Math.min(max, Math.round(n)));
  return (
    <div className="sy-set">
      <div className="sy-set-main">
        <div className="sy-row-title">{t(title)}</div>
        <div className="sy-caption">
          {t('{line} {min} to {max} seconds.', { line: t(line), min, max })}
        </div>
      </div>
      <div className="sy-set-ctl">
        <input
          type="number"
          min={min}
          max={max}
          step={step}
          value={Number.isFinite(value) ? value : min}
          onChange={(e) => {
            const raw = Number(e.target.value);
            if (Number.isFinite(raw)) onChange(clamp(raw));
          }}
          className="field-input"
          aria-label={t('{title}, seconds', { title })}
        />
        <span className="sy-caption">{t('seconds')}</span>
      </div>
    </div>
  );
}

interface RpcEndpointsProps {
  urls: string[];
  onChange: (next: string[]) => void;
  chainHealth: ChainHealth[];
  rpcAllValid: boolean;
  trimmedCount: number;
  invalidUrls: string[];
  checking: boolean;
  onCheck: () => void;
}

function RpcEndpoints({
  urls,
  onChange,
  chainHealth,
  rpcAllValid,
  trimmedCount,
  invalidUrls,
  checking,
  onCheck,
}: RpcEndpointsProps) {
  const healthByUrl = new Map(chainHealth.map((h) => [h.rpcUrl.trim(), h]));
  const updateUrl = (idx: number, value: string) => {
    const next = [...urls];
    next[idx] = value;
    onChange(next);
  };
  const removeUrl = (idx: number) => {
    if (urls.length <= 1) return;
    onChange(urls.filter((_, i) => i !== idx));
  };
  const reachable = urls.reduce((n, u) => n + (healthByUrl.get(u.trim())?.reachable ? 1 : 0), 0);

  return (
    <div className="sy-set-block">
      <div className="sy-rpc-head">
        <div className="sy-set-main">
          <div className="sy-row-title">{t('RPC endpoints')}</div>
          <div className="sy-caption">
            {t('The servers this app talks to Solana through. It uses the first one that answers.')}
          </div>
        </div>
        <button
          className="btn btn-secondary btn-sm"
          onClick={onCheck}
          disabled={checking}
          title={t('Ask each endpoint whether it answers')}
        >
          <MIcon name="network_check" size={14} />
          {checking ? t('Checking…') : t('Check now')}
        </button>
      </div>
      <div className="sy-rpc-list">
        {urls.map((url, idx) => {
          const trimmed = url.trim();
          const valid = trimmed.length === 0 || /^https?:\/\/[^\s]+$/.test(trimmed);
          const h = healthByUrl.get(trimmed);
          const state = !trimmed
            ? { tone: 'off', text: t('Empty') }
            : !valid
              ? { tone: 'red', text: t('Not valid') }
              : !h
                ? { tone: 'off', text: t('Not checked') }
                : h.reachable
                  ? { tone: 'green', text: t('Reachable') }
                  : { tone: 'red', text: t('Down') };
          const note = !trimmed || !valid
            ? ''
            : h?.reachable
              ? t('{latencyMs} ms, slot {blockHeight}', { latencyMs: h.latencyMs, blockHeight: h.blockHeight ?? '—' })
              : h
                ? h.error ?? t('No answer')
                : '';
          return (
            <div key={idx} className="sy-rpc">
              <span className={`sy-tag sy-tone-${state.tone}`}>{t(state.text)}</span>
              <input
                className={`field-input mono-inline${valid ? '' : ' sy-bad'}`}
                value={url}
                onChange={(e) => updateUrl(idx, e.target.value)}
                placeholder="https://rpc.example.com"
                aria-label={t('RPC endpoint {idx}', { idx: idx + 1 })}
                aria-invalid={!valid}
              />
              <span className={`sy-caption sy-rpc-note${h && !h.reachable ? ' sy-err' : ''}`} title={note}>
                {note}
              </span>
              <button
                type="button"
                className="sy-icon-btn"
                onClick={() => removeUrl(idx)}
                disabled={urls.length === 1}
                title={urls.length === 1 ? t('At least one endpoint is needed') : t('Remove this endpoint')}
                aria-label={t('Remove endpoint {idx}', { idx: idx + 1 })}
                style={urls.length === 1 ? { opacity: 0.4, cursor: 'not-allowed' } : undefined}
              >
                <MIcon name="close" size={16} />
              </button>
            </div>
          );
        })}
      </div>
      <div className="sy-rpc-head">
        <div className={`sy-caption${rpcAllValid ? '' : ' sy-err'}`}>
          {!rpcAllValid
            ? trimmedCount === 0
              ? t('At least one endpoint is needed.')
              : t('An endpoint must be a web address starting with http or https.')
            : chainHealth.length > 0
              ? t('{reachable} of {urls} reachable', { reachable, urls: urls.length })
              : ''}
        </div>
        <button className="btn btn-ghost btn-sm" onClick={() => onChange([...urls, ''])}>
          <MIcon name="add" size={14} />
          {t('Add endpoint')}
        </button>
      </div>
    </div>
  );
}
