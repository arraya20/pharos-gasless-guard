import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { candidate, doctor, hex, policy, pool, preflight, profile, receipt, snapshot } from '../src/guard.js';
import { markdown, verify } from '../src/evidence.js';
import { demoManifest as manifest, demoProfile, fixture, h } from '../examples/fixture.js';

const one = (kind, hash, extra = {}) => ({ ...manifest, boundaries: [{ case: kind, hash, ...extra }] });

// ---------- preflight ----------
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
test('snapshots bind budgets and balances to the requested block', async () => {
  const { rpc, p } = fixture();
  const s = await snapshot(rpc, p, hex(99));
  assert.equal(s.accounts.A.quota, 300000n);
  assert.equal((await snapshot(rpc, p, hex(100))).accounts.A.quota, 200000n);
  assert.equal(s.accounts.B.balanceWei, 1000000n);
  assert.equal(s.blockHash, h(99));
});
test('malformed profiles are rejected', () => {
  assert.throws(() => profile({ ...demoProfile, accounts: { ...demoProfile.accounts, B: demoProfile.accounts.A } }), /distinct/);
  assert.throws(() => profile({ ...demoProfile, policyProbe: true }), /policyProbe/);
  assert.throws(() => profile({ ...demoProfile, reservation: { event: 'Other(address a)' } }), /mapped field/);
});
test('a well-sized call from a funded sender passes with the sponsored estimate', async () => {
  const { rpc, p } = fixture();
  const r = await preflight(rpc, p, candidate(p, 'A', 7, 55200, 2));
  assert.equal(r.decision, 'checks-passed', r.reasons.join());
  assert.equal(r.policyResult, 'Approved');
  assert.equal(r.reservationWei, 110400n);
  assert.equal(r.sponsoredEstimateGas, 46000n);
  assert.equal(r.recommendedGas, 55200n);
  assert.deepEqual(r.warnings, []);
});
test('policy validation precedes target execution', async () => {
  const { rpc, p } = fixture();
  const tx = { ...candidate(p, 'A', 1, p.maxGas + 1n, 2), value: '0x1', payer: p.target };
  const r = await preflight(rpc, p, tx);
  assert.deepEqual(r.reasons, ['Unexpected payer', 'Budget below the upfront reservation gasLimit × maxFeePerGas',
    'Gas limit outside configured cap', 'Reference call requires zero value']);
  assert.equal(r.application, 'skipped');
});
test('zero budget, missing fee caps and an over-cap fee are held before broadcast', async () => {
  const { rpc, p } = fixture();
  assert.match((await preflight(rpc, p, candidate(p, 'C', 1, 50000, 2))).reasons.join(), /No sponsor budget/);
  const { maxFeePerGas, ...noFee } = candidate(p, 'B', 1, 50000, 2);
  assert.match((await preflight(rpc, p, noFee)).reasons.join(), /Fee caps are required/);
  assert.match((await preflight(rpc, p, candidate(p, 'B', 1, 50000, 11))).reasons.join(), /vault cap/);
});
test('gas sizing: below the estimate holds, far above it warns', async () => {
  const { rpc, p } = fixture();
  const low = await preflight(rpc, p, candidate(p, 'A', 1, 40000, 2));
  assert.equal(low.decision, 'hold');
  assert.match(low.reasons.join(), /below the sponsored estimate/);
  const high = await preflight(rpc, p, candidate(p, 'A', 1, 90000, 2));
  assert.equal(high.decision, 'checks-passed');
  assert.match(high.warnings.join(), /more than 50%/);
});
test('an application revert is held before it can spend budget', async () => {
  const { rpc, p } = fixture();
  const r = await preflight(rpc, p, candidate(p, 'A', 0, 55200, 2));
  assert.equal(r.decision, 'hold');
  assert.equal(r.application, 'failed');
  assert.match(r.reasons.join(), /ZeroInput/);
});
test('checkPayment preview explains a sponsor decline', async () => {
  const { rpc, p } = fixture();
  const paused = async (m, a) => m === 'eth_call' && a[0].data?.startsWith(policy.getFunction('checkPayment').selector)
    ? policy.encodeFunctionResult('checkPayment', [1, 0, 0]) : rpc(m, a);
  const r = await preflight(paused, p, candidate(p, 'A', 1, 55200, 2));
  assert.equal(r.policyResult, 'Paused');
  assert.deepEqual(r.reasons, ['Sponsor policy preview: Paused']);
});
test('optional willPay probe uses actual candidate identity and fees', async () => {
  const { rpc, p } = fixture();
  p.policyProbe = 'willPay';
  const tx = { ...candidate(p, 'A', 2, 55200, 2), nonce: 2, maxPriorityFeePerGas: '1', payerData: '0xbeef' };
  const probe = async (method, args) => {
    if (method === 'eth_call' && args[0].data.startsWith(policy.getFunction('willPay').selector)) {
      const [ctx] = policy.decodeFunctionData('willPay', args[0].data);
      assert.equal(ctx.payerData, '0xbeef');
      assert.equal(ctx.maxPriorityFeePerGas, 1n);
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
  await assert.rejects(preflight(fail, p, candidate(p, 'A', 1, 55200, 2)), /RPC unavailable/);
});
test('pool monitor reports vault state and calls left per budget', async () => {
  const { rpc, p } = fixture();
  const r = await pool(rpc, p, { gas: 50000, maxFeePerGas: 11, minLockedWei: 2000000 });
  assert.equal(r.vault.lockedWei, 1000000n);
  assert.equal(r.reservationWei, 550000n);
  assert.equal(r.accounts.B.callsLeft, 0n);
  assert.equal(r.warnings.length, 2);
  assert.equal((await pool(rpc, p, { gas: 50000, maxFeePerGas: 2 })).accounts.A.callsLeft, 2n);
});

// ---------- verification ----------
test('well-formed boundary evidence includes receipts, reservations, budgets and B control', async () => {
  const { rpc, p } = fixture();
  const r = await verify(rpc, p, manifest);
  assert.equal(r.status, 'verified', JSON.stringify(r.cases.map(c => c.problems)) + r.problems);
  assert.deepEqual(r.cases.map(c => c.feePaidBy), [p.sponsor, p.accounts.C, p.sponsor]);
  assert.deepEqual(r.cases.map(c => c.reservedWei), [100000n, 0n, 100000n]);
  const md = markdown(r);
  assert.match(md, /300000\/200000\/0 → 200000\/200000\/0/);
  assert.match(md, /200000\/200000\/0 → 200000\/100000\/0/);
});
test('a missing or inconsistent reservation log leaves the payer unresolved', async () => {
  for (const mode of ['missing', 'wrong emitter', 'wrong remaining']) {
    const { rpc, p, receipts } = fixture();
    const log = receipts[0].logs[0];
    if (mode === 'missing') receipts[0].logs = [];
    if (mode === 'wrong emitter') log.address = p.target;
    if (mode === 'wrong remaining') log.data = log.data.slice(0, 66) + h(5).slice(2);
    const r = await verify(rpc, p, manifest);
    assert.equal(r.status, 'needs-review', mode);
    assert.equal(r.cases[0].feePaidBy, null, mode);
  }
});
test('a declined request may not carry a sponsor reservation', async () => {
  const { rpc, p, receipts } = fixture();
  receipts[1].logs = receipts[0].logs.map(l => ({ ...l, blockHash: receipts[1].blockHash }));
  const r = await verify(rpc, p, manifest);
  assert.match(r.cases[1].problems.join(), /must not leave a sponsor reservation/);
});
test('a failed application is not proof that the sender paid', async () => {
  const { rpc, p, transactions } = fixture();
  delete transactions[1].payer;
  const r = await verify(rpc, p, manifest);
  assert.equal(r.cases[1].feePaidBy, null);
  assert.equal(r.status, 'needs-review');
});
test('B must be the sender of the control', async () => {
  const { rpc, p, transactions } = fixture();
  transactions[2].from = p.accounts.A;
  const r = await verify(rpc, p, manifest);
  assert.match(r.cases[2].problems.join(' '), /Unexpected sender/);
  assert.equal(r.status, 'needs-review');
});
test('an RPC/pool rejection is not on-chain evidence; reused hashes fail', async () => {
  const { rpc, p } = fixture();
  await assert.rejects(verify(rpc, p, one('zeroQuota', h(77))), /no confirmed receipt/);
  await assert.rejects(verify(rpc, p, one('zeroQuota', manifest.control)), /different/);
});
test('manifest shape is validated', async () => {
  const { rpc, p } = fixture();
  await assert.rejects(verify(rpc, p, { ...manifest, boundaries: [] }), /non-empty/);
  await assert.rejects(verify(rpc, p, one('freeRide', h(1))), /Unknown boundary/);
  await assert.rejects(verify(rpc, p, one('appRevert', h(1), { role: 'C' })), /Only directPolicy/);
});
test('a single on-chain boundary plus the control is enough to verify', async () => {
  const { rpc, p } = fixture();
  assert.equal((await verify(rpc, p, one('appRevert', h(1)))).status, 'verified');
});
test('a stale fork receipt cannot be used for fee attribution', async () => {
  const { rpc, p, receipts } = fixture();
  receipts[0].blockHash = h(900);
  await assert.rejects(verify(rpc, p, manifest), /not canonical/);
  await assert.rejects(receipt(rpc, h(1)), /canonical/);
});
test('receipt failure alone cannot prove the intended application revert', async () => {
  const { rpc, p } = fixture();
  const call = async (method, args) => method === 'eth_call' && args[0].to === p.target ? '0x' : rpc(method, args);
  const r = await verify(call, p, manifest);
  assert.equal(r.status, 'needs-review');
  assert.match(r.cases[0].problems.join(), /application replay/);
});
function directTx(f, role, id, approved) {
  const from = f.p.accounts[role];
  const input = policy.encodeFunctionData('willPay', [[688689, from, 1, 50000, 2, 0, [[f.p.target, 0, f.calldata(1)]], '0x']]);
  return f.addTx({ id, from, block: 102, nonce: role === 'A' ? '0x2' : '0x2', to: f.p.sponsor, input, type: '0x2',
    payer: null, status: '0x1', approved });
}
test('a direct willPay call by C is self-paid and reserves nothing', async () => {
  const f = fixture();
  const { tx } = directTx(f, 'C', 31, false);
  const r = await verify(f.rpc, f.p, one('directPolicy', tx.hash));
  assert.equal(r.status, 'verified', JSON.stringify(r.cases.map(c => c.problems)));
  assert.equal(r.cases[0].feePaidBy, f.p.accounts.C);
});
test('a direct willPay call by A spends its own budget and A pays the gas', async () => {
  const f = fixture();
  const { tx } = directTx(f, 'A', 32, true);
  const r = await verify(f.rpc, f.p, one('directPolicy', tx.hash, { role: 'A' }));
  assert.equal(r.status, 'verified', JSON.stringify(r.cases.map(c => c.problems)));
  assert.equal(r.cases[0].reservedWei, 100000n);
  assert.equal(r.cases[0].feePaidBy, f.p.accounts.A);
});

test('a direct willPay with the starter-kit context (call to the sponsor itself) is accepted and labelled', async () => {
  const f = fixture();
  const from = f.p.accounts.A;
  const input = policy.encodeFunctionData('willPay', [[688689, from, 0, 100000, 1, 0, [[f.p.sponsor, 0, '0x']], '0x']]);
  const { tx } = f.addTx({ id: 33, from, block: 102, nonce: '0x2', to: f.p.sponsor, input, type: '0x2', payer: null, status: '0x1', approved: false });
  const r = await verify(f.rpc, f.p, one('directPolicy', tx.hash, { role: 'A' }));
  assert.equal(r.status, 'verified', JSON.stringify(r.cases.map(c => c.problems)));
  assert.equal(r.cases[0].directContext, 'other:' + f.p.sponsor);
  assert.equal(r.cases[0].reservedWei, 0n);
  assert.equal(r.cases[0].feePaidBy, f.p.accounts.A);
});
test('a direct willPay context for another sender is rejected', async () => {
  const f = fixture();
  const input = policy.encodeFunctionData('willPay', [[688689, f.p.accounts.B, 0, 100000, 1, 0, [[f.p.sponsor, 0, '0x']], '0x']]);
  const { tx } = f.addTx({ id: 34, from: f.p.accounts.A, block: 102, nonce: '0x2', to: f.p.sponsor, input, type: '0x2', payer: null, status: '0x1', approved: false });
  const r = await verify(f.rpc, f.p, one('directPolicy', tx.hash, { role: 'A' }));
  assert.equal(r.status, 'needs-review');
  assert.match(r.cases[0].problems.join(), /direct willPay diagnostic/);
});

// ---------- category A: identity and call isolation ----------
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
test('isolation cases verify when no budget moves and the sender pays', async () => {
  for (const kind of ['identitySpoof', 'wrongTarget', 'nonzeroValue', 'gasOverCap']) {
    const f = isolationFixture();
    const { tx } = f.add[kind]();
    const r = await verify(f.rpc, f.p, { ...manifest, boundaries: [...manifest.boundaries, { case: kind, hash: tx.hash }] });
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
  const r = await verify(f.rpc, f.p, one('gasOverCap', tx.hash));
  assert.equal(r.status, 'needs-review');
  assert.match(r.cases[0].problems.join(), /violation/);
});
test('identity spoof must carry payerData and must not move A budget', async () => {
  const f = isolationFixture();
  const { tx } = f.add.identitySpoof();
  delete tx.payerData;
  let r = await verify(f.rpc, f.p, one('identitySpoof', tx.hash));
  assert.match(r.cases[0].problems.join(), /payerData/);
  const g = isolationFixture();
  g.add.identitySpoof();
  g.addTx({ id: 21, from: g.p.accounts.A, block: 102, nonce: '0x2', approved: true, status: '0x1' });
  r = await verify(g.rpc, g.p, one('identitySpoof', h(11)));
  assert.equal(r.status, 'needs-review');
  assert.match(r.cases[0].problems.join(), /budget delta for A/);
});
test('boundary cases must precede the B control', async () => {
  const f = isolationFixture();
  f.addTx({ id: 15, from: f.p.accounts.A, block: 105, nonce: '0x2', gas: hex(f.p.maxGas + 1n) });
  const later = async (m, a) => m === 'eth_getBlockByNumber' && a[0] === 'latest' ? f.rpc(m, [hex(106)]) : f.rpc(m, a);
  const r = await verify(later, f.p, one('gasOverCap', h(15)));
  assert.match(r.problems.join(), /control after/);
});

// ---------- transport ----------
test('rate-limited RPC replies are retried with backoff, other HTTP errors are not', async () => {
  const { connect } = await import('../src/guard.js');
  const real = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = async (_, init) => {
      calls++;
      if (calls < 3) return new Response('busy', { status: 429, headers: { 'retry-after': '0' } });
      const { id } = JSON.parse(init.body);
      return Response.json({ jsonrpc: '2.0', id, result: '0x1' });
    };
    assert.equal(await connect('http://rpc.test', { baseDelayMs: 1 })('eth_chainId'), '0x1');
    assert.equal(calls, 3);
    calls = 0;
    globalThis.fetch = async () => { calls++; return new Response('nope', { status: 403 }); };
    await assert.rejects(connect('http://rpc.test', { baseDelayMs: 1 })('eth_chainId'), /HTTP 403/);
    assert.equal(calls, 1);
    globalThis.fetch = async () => new Response('busy', { status: 429 });
    await assert.rejects(connect('http://rpc.test', { baseDelayMs: 1, retries: 2 })('eth_chainId'), /HTTP 429/);
  } finally {
    globalThis.fetch = real;
  }
});
test('revert data from the node is shown with the application failure', async () => {
  const { rpc, p } = fixture();
  const withData = async (m, a) => {
    if (m === 'eth_call' && a[0].to === p.target) throw Object.assign(new Error('eth_call execution reverted: '), { code: 3, data: '0xaf458c07' });
    return rpc(m, a);
  };
  const r = await preflight(withData, p, candidate(p, 'A', 1, 55200, 2));
  assert.match(r.reasons.join(), /revert data 0xaf458c07/);
});
test('a limit just above the buffered estimate does not warn', async () => {
  const { rpc, p } = fixture();
  assert.deepEqual((await preflight(rpc, p, candidate(p, 'A', 1, 56000, 2))).warnings, []);
});

// ---------- 0x53 envelope reconstruction ----------
// Vector produced with the starter kit's signSponsoredTransaction and a throwaway key (0x11…11).
const VECTOR = {
  hash: '0x768c2d1adbd21e01602153c43606a7564b35b2b4180a6622519a893cab575817',
  from: '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A',
  chainId: '0xa8231', nonce: '0x2', maxPriorityFeePerGas: '0x0', maxFeePerGas: '0x2540be400', gas: '0xd0fc',
  to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983', value: '0x0', accessList: [], type: '0x53',
  input: '0xa444f5e90000000000000000000000000000000000000000000000000000000000000001',
  yParity: '0x0', v: '0x0',
  r: '0x6d28678c0da3ed2a5647a8bc7cd504a6ccd9a473741f29584b1b3aa863bc3503',
  s: '0x5606830820098277649738a1eedc5e3b9436643377709cc3ddf284f658d742dc',
};
const SPOOF = '0x0000000000000000000000007e06b629c117b32fd1f7ea0f937edca47e37b1030000000000000000000000000000000000000000000000000000000000000001';
test('a 0x53 envelope rebuilt from RPC fields and payerData reproduces the signed hash', async () => {
  const { envelopeHash, CONTRACTS } = await import('../src/guard.js');
  assert.equal(envelopeHash(VECTOR, CONTRACTS.ChallengeSponsor, SPOOF), VECTOR.hash);
  assert.notEqual(envelopeHash(VECTOR, CONTRACTS.ChallengeSponsor, '0x'), VECTOR.hash);
  assert.notEqual(envelopeHash(VECTOR, CONTRACTS.TargetedSponsor, SPOOF), VECTOR.hash);
});
test('identity spoof is proven from the signed hash when the RPC omits payer fields', async () => {
  const { CONTRACTS } = await import('../src/guard.js');
  const f = fixture({ accounts: { ...demoProfile.accounts, C: VECTOR.from }, sponsor: CONTRACTS.ChallengeSponsor, target: CONTRACTS.ReferenceApp });
  const { chainId, accessList, r, s, yParity, v } = VECTOR;
  f.addTx({ hash: VECTOR.hash, extra: { chainId, accessList, r, s, yParity, v }, from: VECTOR.from, block: 102, nonce: '0x2',
    gas: VECTOR.gas, maxFeePerGas: VECTOR.maxFeePerGas, input: VECTOR.input, payer: null });
  let rep = await verify(f.rpc, f.p, one('identitySpoof', VECTOR.hash, { payerData: SPOOF }));
  assert.equal(rep.status, 'verified', JSON.stringify(rep.cases.map(c => c.problems)));
  assert.equal(rep.cases[0].envelope, 'rebuilt-hash');
  assert.equal(rep.cases[0].payerData, SPOOF);
  rep = await verify(f.rpc, f.p, one('identitySpoof', VECTOR.hash, { payerData: '0xdead' }));
  assert.equal(rep.status, 'needs-review');
  assert.equal(rep.cases[0].envelope, 'unverified');
  await assert.rejects(verify(f.rpc, f.p, one('identitySpoof', VECTOR.hash, { payerData: 'A' })), /hex/);
});
