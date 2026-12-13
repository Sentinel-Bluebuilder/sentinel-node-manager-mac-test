// node finish.mjs close        start closing / close every test channel of both test wallets
// node finish.mjs leftovers    nodes.cleanHostLeftovers for real: only our removed node's folder may go
// node finish.mjs return       close what has matured, then send everything back
// The app sweeps only channels it opened itself, and these were opened on machines that no longer exist.
// Both wallets belong to this test alone, so every channel they own is handed to the app's own list.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const { connectCli, sleep } = await import(pathToFileURL(path.join(process.env.SRC, 'scripts/e2e/nm032/nm032-cli.mjs')));
const BACK_TO = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj';
const PROGRAM = 'J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs';
const CHANNEL_SIZE = 299;
const OWNER_AT = 40;
const WALLETS = [
  { address: process.env.ADDRESS_1, file: process.env.KEYFILE_1 },
  { address: process.env.ADDRESS_2, file: process.env.KEYFILE_2 },
];
const LEFTOVER = { id: 'ba0722ac-7fcf-4022-8f1d-111269212d68', owner: 'DAymrRcYNY7ALUEaJ7oRNz19dY3itgxN9rpihC3YEfeB' };
const STORE = path.join(os.homedir(), 'Library/Application Support/sentinel-node-manager-solana/store.json');
const log = (m) => console.log(`${new Date().toISOString()}  ${m}`);
const hide = (s) => String(s).replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '<server>');

let cli;
async function run(line, ms = 180_000) {
  const r = await cli.run(line, ms);
  const text = String(r.ok ? r.text : r.error);
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  const ok = r.ok && json?.ok !== false;
  log(hide(`> ${line.replace(/file \S+/g, 'file ***')}  ok=${ok}  ${text.replace(/\s+/g, ' ').slice(0, 900)}`));
  return { ok, json, text };
}

async function rpc(method, params) {
  for (let i = 0; ; i += 1) {
    const res = await fetch('https://api.devnet.solana.com', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const r = await res.json();
    if (!r.error) return r.result;
    if (i === 5) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
    await sleep(10_000);
  }
}
const channels = async (owner) => (await rpc('getProgramAccounts', [PROGRAM, {
  encoding: 'base64',
  dataSlice: { offset: 0, length: 0 },
  filters: [{ dataSize: CHANNEL_SIZE }, { memcmp: { offset: OWNER_AT, bytes: owner } }],
}])).map((x) => x.pubkey);

/** Stop the app, change its records, start it again. */
async function patched(change) {
  cli.close();
  execFileSync('bash', ['mac/app.sh', 'stop'], { stdio: 'inherit' });
  for (const f of [STORE, `${STORE}.bak`]) {
    if (!fs.existsSync(f)) continue;
    const s = JSON.parse(fs.readFileSync(f, 'utf8'));
    change(s);
    fs.writeFileSync(f, JSON.stringify(s, null, 2));
  }
  fs.rmSync(path.join(os.homedir(), '.sentinel-node-manager-solana/cli.sock'), { force: true });
  execFileSync('bash', ['mac/app.sh', 'start'], { stdio: 'inherit' });
  cli = await connectCli();
}

async function use(w) {
  const now = await run('wallet.get');
  if (now.json?.address === w.address) return;
  await run('wallet.logout');
  await run(`wallet.importKey --file ${w.file}`);
  const after = await run('wallet.get');
  if (after.json?.address !== w.address) throw new Error('the wallet was not imported');
}

async function closeAll(w) {
  const list = await channels(w.address);
  log(`${w.address}: ${list.length} channel(s) on chain`);
  if (!list.length) return { left: 0, maturesAt: 0 };
  await use(w);
  await patched((s) => {
    s.testChannels = list.map((channel) => ({ channel, node: channel, openedAt: new Date().toISOString() }));
  });
  const r = await run('nodes.sweepTestChannels', 1_500_000);
  for (const e of r.json?.errors ?? []) log(`error: ${hide(e).slice(0, 300)}`);
  const maturesAt = Math.max(0, ...(r.json?.pending ?? []).map((p) => Date.parse(p.maturesAt)));
  const left = (await channels(w.address)).length;
  log(`${w.address}: closed ${r.json?.closed?.length}, started ${r.json?.startedClose?.length}, back ${r.json?.withdrawnBase} base units, ${left} left, the last one matures ${maturesAt ? new Date(maturesAt).toISOString() : '-'}`);
  return { left, maturesAt };
}

async function leftovers() {
  const ssh = `--ssh-host ${process.env.SSH_HOST} --ssh-port 22022 --ssh-user ${process.env.SSH_USER} --ssh-key-file ${process.env.SSH_KEYFILE}`;
  await patched((s) => {
    s.retiredNodeOwners = { ...(s.retiredNodeOwners ?? {}), [LEFTOVER.id]: LEFTOVER.owner };
  });
  const dry = await run(`nodes.cleanHostLeftovers --dry-run ${ssh}`);
  const real = await run(`nodes.cleanHostLeftovers ${ssh}`);
  const after = await run(`nodes.cleanHostLeftovers --dry-run ${ssh}`);
  const ids = (r) => (r.json?.found ?? []).map((f) => f.nodeId);
  const removed = (real.json?.found ?? []).filter((f) => f.removed).map((f) => f.nodeId);
  const good = ids(dry).includes(LEFTOVER.id) && removed.length === 1 && removed[0] === LEFTOVER.id && after.ok && !ids(after).includes(LEFTOVER.id);
  log(`${good ? 'PASS' : 'FAIL'}  nodes.cleanHostLeftovers: before ${ids(dry).length}, removed ${removed.join(' ') || 'none'}, after ${ids(after).length}`);
  return good ? 0 : 1;
}

async function giveBack(w) {
  for (let i = 0; i < 3 && (await closeAll(w)).left; i += 1) await sleep(60_000);
  await use(w);
  for (const keep of [0.001, 0.003, 0.006]) {
    await sleep(7_000);
    const b = (await run('wallet.refreshBalance')).json;
    const sol = Math.floor((b.balanceSOL - keep) * 1e6) / 1e6;
    if (sol <= 0 && !(b.balanceDVPN > 0)) break;
    const line = `wallet.send --to ${BACK_TO} --amount ${b.balanceDVPN}${sol > 0 ? ` --sol ${sol}` : ''}`;
    if ((await run(line)).ok) break;
  }
  await sleep(7_000);
  await run('wallet.refreshBalance');
  const left = (await channels(w.address)).length;
  log(`${left ? 'FAIL' : 'PASS'}  ${w.address}: ${left} channel(s) left on chain`);
  return left ? 1 : 0;
}

const what = process.argv[2];
let rc = 0;
cli = await connectCli();
if (what === 'close') {
  let last = 0;
  for (const w of WALLETS) last = Math.max(last, (await closeAll(w)).maturesAt);
  fs.writeFileSync(path.join(process.env.RUNNER_TEMP, 'matures.txt'), String(Math.ceil(last / 1000)));
} else if (what === 'leftovers') rc = await leftovers();
else if (what === 'return') for (const w of WALLETS) rc = (await giveBack(w)) || rc;
else rc = 2;
cli.close();
process.exit(rc);
