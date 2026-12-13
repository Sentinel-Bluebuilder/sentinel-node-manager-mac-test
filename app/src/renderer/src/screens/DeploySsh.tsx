import { useState } from 'react';
import { DeploymentSidebar } from '../components/DeploymentSidebar';
import { PageHeader } from '../components/PageHeader';
import { HnsDeploySwitch } from '../components/HnsResolverControl';
import { MIcon } from '../components/MIcon';
import { useApp } from '../store/app';
import { CheckRow, DeploymentCapacity, DeploymentPricing, DeploymentProtocolPicker, deployProtocols, nodePortCount, useMultiProtocol } from '../components/DeploymentForm';
import type {
  SSHCredentials,
  SSHTestResult,
  VpnServiceType,
} from '../../../shared/types';
import { msg, rich, t } from '../i18n';

const authLabels = { password: msg('SSH Password'), key: msg('SSH Key') };

export function DeploySsh() {
  const { navigate, pushToast } = useApp();
  const [authMode, setAuthMode] = useState<'password' | 'key'>('password');
  const [form, setForm] = useState<SSHCredentials>({
    host: '',
    port: 22,
    username: 'root',
  });
  const [privateKey, setPrivateKeyRaw] = useState('');
  const [passphrase, setPassphraseRaw] = useState('');
  const [password, setPasswordRaw] = useState('');
  // Any credential/host edit invalidates the last connection test.
  const setPrivateKey = (v: string) => { setPrivateKeyRaw(v); setResult(null); };
  const setPassphrase = (v: string) => { setPassphraseRaw(v); setResult(null); };
  const setPassword = (v: string) => { setPasswordRaw(v); setResult(null); };

  const [moniker, setMoniker] = useState(
    `dvpn-${Math.random().toString(36).slice(2, 6)}`,
  );
  const [service, setService] = useState<VpnServiceType>('wireguard');
  const [services, setServices] = useState<VpnServiceType[]>(['wireguard']);
  const multiProtocol = useMultiProtocol();
  const portCount = nodePortCount(multiProtocol ? services : [service]);
  // First port of the node's 5-port block (api + service listeners).
  const [nodePort, setNodePort] = useState(41000);
  const [gigabytePrice, setGigabytePrice] = useState('0.002');
  const [hourlyPrice, setHourlyPrice] = useState('0.001');
  const [leasePrice, setLeasePrice] = useState('0.001');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [handshakeDns, setHandshakeDns] = useState(false);

  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<SSHTestResult | null>(null);
  const [deploying, setDeploying] = useState(false);

  // The node uses a block of consecutive ports starting here: 5 for one protocol, more for several.
  const nodePortValid =
    Number.isInteger(nodePort) && nodePort >= 1024 && nodePort + portCount - 1 <= 65535;
  const nodePortError = !Number.isInteger(nodePort)
    ? t('Port must be a whole number.')
    : !nodePortValid
      ? t('Port must be between 1024 and {value} (the node uses {portCount} consecutive ports).', { value: 65536 - portCount, portCount })
      : null;

  // The program rejects a zero price; there is no price cap.
  const pricesValid = Number(gigabytePrice) > 0 && Number(hourlyPrice) > 0 && (Number(leasePrice) || Number(hourlyPrice)) > 0;
  // The price warning only appears once the user has pressed Deploy with a zero price.
  const [priceWarned, setPriceWarned] = useState(false);

  const creds = (): SSHCredentials => ({
    ...form,
    port: Number(form.port) || 22,
    privateKey: authMode === 'key' ? privateKey : undefined,
    passphrase: authMode === 'key' && passphrase ? passphrase : undefined,
    password: authMode === 'password' ? password : undefined,
  });

  /** Probe the server; resolves true when SSH works. */
  const runTest = async (includeCapacity = false): Promise<boolean> => {
    setResult(null);
    setTesting(true);
    try {
      const r = await window.api.ssh.test(creds(), includeCapacity);
      setResult(r);
      if (r.ok)
        pushToast({
          title: t('SSH works'),
            body: r.capacity ? t('Connection verified. Host capacity is in the Network tab.') : t('{latencyMs}ms · {osInfo}', { latencyMs: r.latencyMs, osInfo: r.osInfo }),
          tone: 'success',
        });
      else pushToast({ title: t('SSH failed'), body: r.message, tone: 'error' });
      return r.ok;
    } catch (e) {
      setResult({ ok: false, message: (e as Error).message });
      return false;
    } finally {
      setTesting(false);
    }
  };

  const startDeploy = async () => {
    if (!pricesValid) {
      setPriceWarned(true);
      return;
    }
    setPriceWarned(false);
    // Deploy tests the connection itself when it has not been tested yet, so the user needs
    // no separate Test click; a failed probe stops here and shows why.
    if (!result?.ok && !(await runTest())) return;
    setDeploying(true);
    try {
      const { jobId } = await window.api.deploy.start({
        target: 'remote',
        moniker: moniker.trim(),
        ...deployProtocols(multiProtocol, service, services),
        port: nodePort,
        gigabytePriceDVPN: Number(gigabytePrice) || 0,
        hourlyPriceDVPN: Number(hourlyPrice) || 0,
        leaseHourlyPriceDVPN: Number(leasePrice) || Number(hourlyPrice) || 0,
        remoteUrl:
          remoteUrl
            .trim()
            .replace(/^[a-z]+:\/\//i, '')
            .replace(/\/+$/, '') || undefined,
        ssh: creds(),
        handshakeDns,
      });
      navigate({ name: 'progress', jobId, moniker: moniker.trim(), origin: 'ssh' });
    } catch (e) {
      pushToast({
        title: t('Could not start deploy'),
        body: (e as Error).message,
        tone: 'error',
      });
    } finally {
      setDeploying(false);
    }
  };

  const credentialEntered = authMode === 'key' ? privateKey.trim().length > 0 : password.length > 0;
  const loginComplete = Boolean(form.host.trim() && form.username.trim() && credentialEntered);
  const ready = loginComplete && moniker.trim().length >= 3 && nodePortValid;
  const busy = testing || deploying;
  const status = !loginComplete ? t('Enter the server login')
    : !ready ? t('Review the node settings')
    : testing ? t('Testing SSH…') : deploying ? t('Starting deployment…')
    : result?.ok ? [t('Connected'), result.osInfo, result.latencyMs !== undefined ? `${result.latencyMs} ms` : ''].filter(Boolean).join(', ')
    : result ? result.message || t('Connection failed') : t('Connection tested on deploy');

  return (
    <div className="dl-workspace dl-ssh-workspace">
      <PageHeader title={t('Deploy via SSH')} right={
        <>
          <HnsDeploySwitch checked={handshakeDns} onChange={setHandshakeDns} />
          <div className="dl-ssh-modes" aria-label={t('Deployment mode')}>
            <button type="button" className="btn btn-sm btn-primary" aria-current="page"><MIcon name="dns" size={14} />{' '}{t('Single host')}</button>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => navigate({ name: 'deploy-ssh-batch' })}><MIcon name="grid_view" size={14} />{' '}{t('Batch')}</button>
          </div>
        </>
      } />
      <div className="dl-work-columns">
        <section className="card dl-card dl-work-form dl-ssh-form">
          <div className="dl-body">
            <fieldset className="dl-ssh-controls" aria-label={t('SSH deployment')} disabled={busy}>
              <DeploymentProtocolPicker value={service} onChange={setService} {...(multiProtocol ? { values: services, onChangeValues: setServices } : {})} />
              <hr className="dl-form-divider" />
              <fieldset className="dl-connection-fields" aria-label={t('SSH connection')}>
                <div className="dl-ssh-fields">
                  <label><span className="field-label">{t('Target host')}</span>
                    <input className="field-input mono-inline" value={form.host} placeholder={t('IP address or hostname')}
                      onChange={(e) => { setForm({ ...form, host: e.target.value }); setResult(null); }} />
                  </label>
                  <label><span className="field-label">{t('SSH port')}</span>
                    <input className="field-input" type="number" value={form.port}
                      onChange={(e) => { setForm({ ...form, port: Number(e.target.value) || 22 }); setResult(null); }} />
                  </label>
                  <label><span className="field-label">{t('Username')}</span>
                    <input className="field-input mono-inline" value={form.username} placeholder="root"
                      onChange={(e) => { setForm({ ...form, username: e.target.value }); setResult(null); }} />
                  </label>
                </div>
                <div className="flex flex-col gap-1.5">
                  <div className="flex gap-2" role="group" aria-label={t('Authentication method')}>
                    {(['password', 'key'] as const).map((mode) => (
                      <button key={mode} type="button" aria-pressed={authMode === mode}
                        className={`btn flex-1 ${authMode === mode ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => { if (mode !== authMode) { setAuthMode(mode); setResult(null); } }}>
                        <MIcon name={mode === 'key' ? 'key' : 'password'} size={14} />
                        {t(authLabels[mode])}
                      </button>
                    ))}
                  </div>
                  {authMode === 'key' ? (
                    <>
                      <textarea className="field-input mono-inline text-xs" rows={2} aria-label={t('SSH private key')}
                        placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                        value={privateKey} onChange={(e) => setPrivateKey(e.target.value)} />
                      <input className="field-input" type="password" aria-label={t('Key passphrase (optional)')}
                        placeholder={t('Passphrase (optional)')} value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
                    </>
                  ) : (
                    <input className="field-input" type="password" aria-label={t(authLabels.password)} placeholder={t(authLabels.password)}
                      value={password} onChange={(e) => setPassword(e.target.value)} />
                  )}
                </div>
              </fieldset>
              <hr className="dl-form-divider" />
              <div className="dl-fields">
                <h3 className="dl-ssh-node-title col-span-full">{t('Node settings')}</h3>
                <label><span className="field-label">{t('Node name')}</span>
                  <input className="field-input mono-inline" value={moniker} onChange={(e) => setMoniker(e.target.value)} aria-invalid={moniker.trim().length < 3} />
                </label>
                <label><span className="field-label">{t('First port')}{' '}{nodePortValid && <span className="dl-hint">({nodePort}–{nodePort + portCount - 1})</span>}</span>
                  <input className="field-input" type="number" value={nodePort} onChange={(e) => setNodePort(Number(e.target.value))} aria-invalid={!nodePortValid} />
                </label>
                {moniker.trim().length < 3 && <p className="col-span-full dl-field-error">{t('Use at least three characters for the node name.')}</p>}
                {nodePortError && <p className="col-span-full dl-field-error">{nodePortError}</p>}
              </div>
              <hr className="dl-form-divider" />
              <div className="dl-pricing-group">
                <DeploymentPricing rates={[
                  { label: t('Per GB'), value: gigabytePrice, onChange: setGigabytePrice },
                  { label: t('Per hour'), value: hourlyPrice, onChange: setHourlyPrice },
                  { label: t('Lease per hour'), value: leasePrice, onChange: setLeasePrice, fallback: hourlyPrice },
                ]} />
                {priceWarned && !pricesValid && <p className="dl-field-error" role="alert">{t('All three prices must be greater than 0. The program rejects a zero price.')}</p>}
              </div>

              <hr className="dl-form-divider" />
              <details className="dl-more" open>
                <summary><MIcon name="tune" size={18} />{t('More settings')}<MIcon name="expand_more" size={18} className="dl-chevron" /></summary>
                <div className="dl-more-body">
                  <label><span className="field-label">{rich('Public host or IP <0>(optional)</0>', undefined, [<span className="dl-hint" />])}</span>
                    <input className="field-input" value={remoteUrl} onChange={(e) => setRemoteUrl(e.target.value)}
                      placeholder={form.host.trim() || t('Defaults to the SSH host')} />
                  </label>
                </div>
              </details>
            </fieldset>
          </div>
          <footer className="dl-launch">
            <div className="dl-runtime" role="status"><span className={`dl-runtime-dot${result?.ok && ready ? ' ready' : result && !result.ok ? ' offline' : ''}`} />{status}</div>
            <div className="flex items-center gap-2 ms-auto">
              <button type="button" className="btn btn-secondary" onClick={() => void runTest(true)} disabled={!loginComplete || busy}>{testing ? t('Testing…') : t('Test connection')}</button>
              <button type="button" className="btn btn-primary dl-submit" onClick={startDeploy} disabled={!ready || busy}>
                {deploying ? t('Starting…') : t('Deploy node')}<MIcon name="arrow_forward" size={14} />
              </button>
            </div>
          </footer>
        </section>
        <DeploymentSidebar mode="ssh"
          portRange={nodePortValid ? `${nodePort}–${nodePort + portCount - 1}` : null}
          publicHost={remoteUrl.trim() || form.host.trim()}>
          <section className="card dl-panel">
            <header className="dl-panel-head"><h2>{t('Server connection')}</h2></header>
            <ul className="dl-checks">
              <CheckRow icon="dns" label={t('Target server')} pass={form.host.trim() ? true : undefined}>
                {form.host.trim() ? t('{host} · port {port}', { host: form.host.trim(), port: form.port }) : t('Enter the server address.')}
              </CheckRow>
              <CheckRow icon="key" label={t('Login details')} pass={credentialEntered && form.username.trim() ? true : undefined}>
                {t('{value}{username}. Use root or a user with passwordless sudo.', { value: t(authLabels[authMode]), username: form.username.trim() && ` ${t('for {username}', { username: form.username.trim() })}` })}
              </CheckRow>
              <CheckRow icon="link" label={t('Connection test')} pass={result?.ok}>
                {testing ? t('Testing SSH…') : result?.ok ? t('SSH access verified.')
                  : result ? result.message || t('Connection failed.') : t('Test connection checks the login and reads host and Docker capacity when available.')}
              </CheckRow>
            </ul>
            {result?.capacity && <DeploymentCapacity capacity={result.capacity} />}
          </section>
        </DeploymentSidebar>
      </div>
    </div>
  );
}
