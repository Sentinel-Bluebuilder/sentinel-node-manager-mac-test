// Checks asked for on top of the two scripts, on the kept local node:
// nodes.withdraw refusals leave the revenue on chain unchanged, then a normal one; payers while a channel closes.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { connectCli, sleep } = await import(pathToFileURL(path.join(process.env.SRC, 'scripts/e2e/nm032/nm032-cli.mjs')));
const cli = await connectCli();
const calls = [];
let failed = 0;

async function run(line, ms = 300_000) {
  const t = Date.now();
  const r = await cli.run(line, ms);
  const text = String(r.ok ? r.text : r.error);
  calls.push({ line, ok: r.ok, reply: text.slice(0, 2500), ms: Date.now() - t, at: new Date().toISOString() });
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  return { ok: r.ok && json?.ok !== false, json, text };
}
async function check(name, fn) {
  try {
    console.log(`  PASS  ${name}  - ${await fn()}`);
  } catch (err) {
    failed += 1;
    console.log(`  FAIL  ${name}  - ${err.message}`);
  }
}
const assert = (c, m) => {
  if (!c) throw new Error(m);
};
const revenue = async (id) => {
  const r = await run(`nodes.chain ${id}`);
  assert(r.ok && typeof r.json?.revenue === 'number', `nodes.chain: ${r.text.slice(0, 200)}`);
  return r.json.revenue;
};

const list = (await run('nodes.list')).json ?? [];
const node = list.find((n) => n.target !== 'remote' && !n.removalStage);
if (!node) {
  console.log('NOT RUN: no local node');
  process.exit(1);
}

await check('a paid WireGuard session puts revenue on the node', async () => {
  await sleep(7_000);
  const r = await run(`nodes.test ${node.id} --client host --service wireguard`, 420_000);
  assert(r.ok && r.json.downloadedBytes > 0, r.json?.error ?? r.json?.unsupported ?? r.text.slice(0, 300));
  return `${r.json.downloadedBytes} B, revenue ${r.json.revenueBefore} -> ${r.json.revenueAfter}`;
});
for (const [name, args] of [['an address that is no wallet', '--to 11111111111111111111111111111112z'], ['a bad address', '--to notanaddress'], ['amount 0', '--amount 0'], ['amount -1', '--amount -1']]) {
  await check(`nodes.withdraw with ${name} is refused and moves nothing`, async () => {
    const before = await revenue(node.id);
    assert(before > 0, 'the node has no revenue, so this would prove nothing');
    const r = await run(`nodes.withdraw --nodeId ${node.id} ${args}`);
    assert(!r.ok, `accepted: ${r.text.slice(0, 200)}`);
    await sleep(7_000);
    const after = await revenue(node.id);
    assert(after === before, `revenue changed ${before} -> ${after}`);
    return `"${r.json?.error ?? r.text}", revenue still ${after}`;
  });
}
await check('nodes.withdraw, normal', async () => {
  const before = await revenue(node.id);
  assert(before > 0, 'no revenue to withdraw');
  await sleep(7_000);
  const r = await run(`nodes.withdraw --nodeId ${node.id}`);
  assert(r.ok && r.json.txHash, r.text.slice(0, 300));
  await sleep(7_000);
  const after = await revenue(node.id);
  assert(after === 0, `revenue left ${after}`);
  return `revenue ${before} -> 0, tx ${r.json.txHash}`;
});
await check('nodes.status: a closing test channel is not counted in payers', async () => {
  const s = await run('nodes.sweepTestChannels', 600_000);
  assert(s.ok, s.text.slice(0, 300));
  await sleep(7_000);
  const dry = await run('nodes.sweepTestChannels --dry-run');
  const waiting = dry.json?.pending?.length ?? 0;
  assert(waiting > 0, `no channel is closing, so this would prove nothing: ${dry.text.slice(0, 200)}`);
  let last;
  for (let i = 0; i < 6; i += 1) {
    last = await run(`nodes.status ${node.id}`, 180_000);
    if (last.json?.payers === 0) return `${waiting} channel(s) closing, payers 0`;
    await sleep(15_000);
  }
  throw new Error(`${waiting} channel(s) closing, payers ${last.json?.payers}`);
});
fs.writeFileSync(path.join(process.env.RUNNER_TEMP, 'extras-calls.json'), JSON.stringify(calls, null, 2));
cli.close();
console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
