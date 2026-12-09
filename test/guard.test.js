import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { candidate, doctor, hex, policy, preflight, profile, receipt, snapshot } from '../src/guard.js';
import { markdown, verify } from '../src/evidence.js';
import { demoManifest as manifest, demoProfile, fixture, h } from '../examples/fixture.js';

test('CLI demo exercises real guard with offline fixture and emits JSON', () => {
  const proc = spawnSync(process.execPath, ['cli.js', 'demo'], { encoding: 'utf8' });
  assert.equal(proc.status, 0, proc.stderr);
  const result = JSON.parse(proc.stdout);
  assert.match(result.source, /SYNTHETIC/);
  assert.deepEqual(result.preflight.map(x => x.decision), ['checks-passed', 'hold', 'hold']);
  assert.equal(result.fixtureProof, 'verified');
});
test('wrong chain cannot reach any account methods', async () => {
  const methods = [];
  await assert.rejects(doctor(async method => { methods.push(method); return '0x1'; }), /Atlantic/);
  assert.deepEqual(methods, ['eth_chainId']);
});
test('snapshots bind quotas and balances to the requested block', async () => {
  const { rpc, p } = fixture();
  const s = await snapshot(rpc, p, hex(99));
  assert.equal(s.accounts.A.quota, 3n);
  assert.equal(s.accounts.B.balanceWei, 1000n);
  assert.equal(s.blockHash, h(99));
});
test('malformed addresses and duplicated roles are rejected', () => {
  assert.throws(() => profile({ ...demoProfile, accounts: { ...demoProfile.accounts, B: demoProfile.accounts.A } }), /distinct/);
});
test('policy validation precedes target execution', async () => {
  const { rpc, p } = fixture();
  const tx = { ...candidate(p, 'A', 1, p.maxGas + 1n), value: '0x1', payer: p.target };
  const r = await preflight(rpc, p, tx);
  assert.equal(r.reasons.length, 3);
  assert.equal(r.application, 'skipped');
});
test('optional eight-field policy probe uses actual candidate identity and fees', async () => {
  const { rpc, p } = fixture();
  p.policyProbe = true;
  const tx = { ...candidate(p, 'B', 2, p.maxGas), nonce: 2, maxFeePerGas: '100', maxPriorityFeePerGas: '3', payerData: '0xbeef' };
  const probe = async (method, args) => {
    if (method === 'eth_call' && args[0].data.startsWith(policy.getFunction('willPay').selector)) {
      const [ctx] = policy.decodeFunctionData('willPay', args[0].data);
      assert.equal(ctx.payerData, '0xbeef');
      assert.equal(ctx.maxPriorityFeePerGas, 3n);
      assert.equal(ctx.calls[0].data, tx.data);
      assert.equal(args[0].from, ctx.sender);
      return policy.encodeFunctionResult('willPay', [false]);
    }
    return rpc(method, args);
  };
  const result = await preflight(probe, p, tx);
  assert.equal(result.policyResult, 'declined');
  assert.equal(result.decision, 'hold');
});
test('transport failures never masquerade as application reverts', async () => {
  const { rpc, p } = fixture();
  const fail = (m, a) => { if (m === 'eth_estimateGas') throw new Error('RPC unavailable'); return rpc(m, a); };
  await assert.rejects(preflight(fail, p, candidate(p, 'B', 1, 200000)), /RPC unavailable/);
});
test('well-formed boundary evidence includes receipts, fees, quotas and B control', async () => {
  const { rpc, p } = fixture();
  const r = await verify(rpc, p, manifest);
  assert.equal(r.status, 'verified');
  assert.deepEqual(r.cases.map(c => c.feePaidBy), [p.sponsor, p.accounts.C, p.sponsor]);
  assert.match(markdown(r), /3\/3\/0 → 2\/3\/0/);
  assert.match(markdown(r), /2\/3\/0 → 2\/2\/0/);
});
test('missing or contradictory settlement leaves payer unresolved', async () => {
  for (const mode of ['missing', 'wrong amount', 'wrong emitter', 'unrelated tx']) {
    const { rpc, p, receipts } = fixture();
    const log = receipts[0].logs[0];
    if (mode === 'missing') receipts[0].logs = [];
    if (mode === 'wrong amount') log.data = h(999);
    if (mode === 'wrong emitter') log.address = p.target;
    if (mode === 'unrelated tx') log.transactionHash = h(3);
    const r = await verify(rpc, p, manifest);
    assert.equal(r.status, 'needs-review', mode);
    assert.equal(r.cases[0].feePaidBy, null, mode);
  }
});
test('a failed application is not proof that the sender paid', async () => {
  const { rpc, p, transactions } = fixture();
  delete transactions[1].payer;
  const r = await verify(rpc, p, manifest);
  assert.equal(r.cases[1].feePaidBy, null);
  assert.equal(r.status, 'needs-review');
});
test('B must be the sender and must be charged exactly one slot', async () => {
  const { rpc, p, transactions } = fixture();
  transactions[2].from = p.accounts.A;
  const r = await verify(rpc, p, manifest);
  assert.match(r.cases[2].problems.join(' '), /Unexpected sender/);
  assert.equal(r.status, 'needs-review');
});
test('an RPC/pool rejection is not on-chain evidence; reused hashes fail', async () => {
  const { rpc, p } = fixture();
  await assert.rejects(verify(rpc, p, { ...manifest, zeroQuota: h(77) }), /no confirmed receipt/);
  await assert.rejects(verify(rpc, p, { ...manifest, zeroQuota: manifest.control }), /different/);
});
test('a stale fork receipt cannot be used for fee attribution', async () => {
  const { rpc, p, receipts } = fixture();
  receipts[0].blockHash = h(900);
  await assert.rejects(verify(rpc, p, manifest), /not canonical/);
  await assert.rejects(receipt(rpc, manifest.appRevert), /canonical/);
});
test('ordinary self-paid direct policy observation can replace a non-included C request', async () => {
  const { rpc, p, transactions, receipts } = fixture();
  const tx = transactions[1];
  tx.type = receipts[1].type = '0x2';
  tx.input = policy.encodeFunctionData('willPay', [[688689, p.accounts.C, 1, 100000, 2, 0, [[p.target, 0, tx.input]], '0x']]);
  tx.to = receipts[1].to = p.sponsor;
  receipts[1].status = '0x1';
  delete tx.payer;
  const r = await verify(rpc, p, { ...manifest, secondCase: 'directPolicy', directPolicy: tx.hash });
  assert.equal(r.status, 'verified');
});
test('receipt failure alone cannot prove the intended application revert', async () => {
  const { rpc, p } = fixture();
  const call = async (method, args) => {
    if (method === 'eth_call' && args[0].to === p.target) return '0x';
    return rpc(method, args);
  };
  const r = await verify(call, p, manifest);
  assert.equal(r.status, 'needs-review');
  assert.match(r.cases[0].problems.join(), /application replay/);
});
test('separate same-block settlement records must bind to the exact transaction hash', async () => {
  const { rpc, receipts, p } = fixture();
  const { Interface } = await import('ethers');
  p.settlement = { ...p.settlement, event: 'GasSettled(bytes32 indexed original,address indexed payer,uint256 amount)', hashField: 'original' };
  const i = new Interface(['event ' + p.settlement.event]);
  const call = async (method, args) => {
    if (method !== 'eth_getLogs') return rpc(method, args);
    const r = receipts.find(item => item.blockHash === args[0].blockHash);
    const entry = id => ({ address: p.settlement.emitter, transactionHash: h(987), logIndex: '0x2', blockHash: r.blockHash,
      ...i.encodeEventLog(i.fragments[0], [id, p.sponsor, 72]) });
    return r.logs.length ? [entry(h(999)), entry(r.transactionHash)] : [entry(h(999))];
  };
  const r = await verify(call, p, manifest);
  assert.equal(r.status, 'verified');
  assert.deepEqual(r.cases[0].settlement.records.map(x => x.recordTx), [h(987)]);
});

// Category A: identity and call isolation. Each rejected request must leave A/B quotas intact
// and be paid by its own sender, with the specific violation visible in the confirmed envelope.
function isolationFixture() {
  const f = fixture();
  const { A, C } = f.p.accounts;
  const other = '0x00000000000000000000000000000000000000e1';
  const add = {
    identitySpoof: () => f.addTx({ id: 11, from: C, block: 102, nonce: '0x2', payerData: '0x' + A.slice(2).toLowerCase() }),
    wrongTarget: () => f.addTx({ id: 12, from: A, block: 102, nonce: '0x2', to: other }),
    nonzeroValue: () => f.addTx({ id: 13, from: A, block: 102, nonce: '0x2', value: '0x5' }),
    gasOverCap: () => f.addTx({ id: 14, from: A, block: 102, nonce: '0x2', gas: hex(f.p.maxGas + 1n) }),
  };
  return { ...f, add };
}
test('category A isolation cases verify when quotas stay intact and the sender pays', async () => {
  for (const kind of ['identitySpoof', 'wrongTarget', 'nonzeroValue', 'gasOverCap']) {
    const f = isolationFixture();
    const { tx } = f.add[kind]();
    const r = await verify(f.rpc, f.p, { ...manifest, isolation: [{ case: kind, hash: tx.hash }] });
    assert.equal(r.status, 'verified', kind + ': ' + JSON.stringify(r.cases.map(c => c.problems)) + r.problems);
    const c = r.cases.find(x => x.kind === kind);
    assert.equal(c.feePaidBy, tx.from, kind);
    assert.equal(c.violation, kind, kind);
    assert.equal(r.cases.at(-1).kind, 'control');
    assert.match(markdown(r), new RegExp('\\| ' + kind + ' \\|'));
  }
});
test('an isolation case without the claimed violation needs review', async () => {
  const f = isolationFixture();
  const { tx } = f.add.gasOverCap();
  tx.gas = hex(f.p.maxGas);
  const r = await verify(f.rpc, f.p, { ...manifest, isolation: [{ case: 'gasOverCap', hash: tx.hash }] });
  assert.equal(r.status, 'needs-review');
  assert.match(r.cases[2].problems.join(), /violation/);
});
test('identity spoof must carry payerData and must not consume A quota', async () => {
  const f = isolationFixture();
  const { tx } = f.add.identitySpoof();
  delete tx.payerData;
  let r = await verify(f.rpc, f.p, { ...manifest, isolation: [{ case: 'identitySpoof', hash: tx.hash }] });
  assert.match(r.cases[2].problems.join(), /payerData/);
  const g = isolationFixture();
  g.add.identitySpoof();
  g.addTx({ id: 21, from: g.p.accounts.A, block: 102, nonce: '0x2', sponsored: true });
  r = await verify(g.rpc, g.p, { ...manifest, isolation: [{ case: 'identitySpoof', hash: h(11) }] });
  assert.equal(r.status, 'needs-review');
  assert.match(r.cases[2].problems.join(), /quota delta for A/);
});
test('isolation cases must precede the B control and use a known case name', async () => {
  const f = isolationFixture();
  f.addTx({ id: 15, from: f.p.accounts.A, block: 105, nonce: '0x2', gas: hex(f.p.maxGas + 1n) });
  const r = await verify(async (m, a) => m === 'eth_getBlockByNumber' && a[0] === 'latest'
    ? f.rpc(m, [hex(106)]) : f.rpc(m, a), f.p, { ...manifest, isolation: [{ case: 'gasOverCap', hash: h(15) }] });
  assert.match(r.problems.join(), /control after/);
  await assert.rejects(verify(f.rpc, f.p, { ...manifest, isolation: [{ case: 'freeRide', hash: h(15) }] }), /isolation case/);
  await assert.rejects(verify(f.rpc, f.p, { ...manifest, isolation: {} }), /isolation/);
});
