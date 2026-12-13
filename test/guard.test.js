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
  assert.match(low.reasons.join(), /Gas limit too low.*out of gas/);
  const tight = await preflight(rpc, p, candidate(p, 'A', 1, 42000, 2));
  assert.equal(tight.decision, 'checks-passed', tight.reasons.join());
  assert.match(tight.warnings.join(), /below the sponsored estimate/);
  const high = await preflight(rpc, p, candidate(p, 'A', 1, 90000, 2));
  assert.equal(high.decision, 'checks-passed');
  assert.match(high.warnings.join(), /more than 50%/);
});
test('fee sizing: recommends twice the base fee and the reservation it leads to', async () => {
  const { rpc, p } = fixture();
  const r = await preflight(rpc, p, candidate(p, 'A', 1, 55200, 2));
  assert.equal(r.baseFeeWei, 2n);
  assert.equal(r.recommendedMaxFeePerGas, 4n);
  assert.equal(r.recommendedReservationWei, 55200n * 4n);
});
test('fee sizing: an inflated fee cap warns even when the call is held for budget', async () => {
  const { rpc, p } = fixture();
  const high = await preflight(rpc, p, candidate(p, 'A', 1, 55200, 9));
  assert.match(high.reasons.join(), /Budget below/);
  assert.match(high.warnings.join(), /maxFeePerGas is 4\.5 times the base fee.*Recommended: 4 wei/);
  const edge = await preflight(rpc, p, candidate(p, 'A', 1, 55200, 8));
  assert.deepEqual(edge.warnings, []);
});
test('fee sizing: a fee cap below the base fee is held', async () => {
  const { rpc, p } = fixture();
  const r = await preflight(rpc, p, candidate(p, 'A', 1, 55200, 1));
  assert.equal(r.decision, 'hold');
  assert.deepEqual(r.reasons, ['maxFeePerGas below the current base fee: the transaction cannot be included']);
});
test('fee sizing: the recommendation respects the vault cap and never guesses a missing base fee', async () => {
  const { rpc, p } = fixture();
  const withBase = base => async (m, a) => {
    const out = await rpc(m, a);
    if (m !== 'eth_getBlockByNumber') return out;
    const { baseFeePerGas, ...rest } = out;
    return base === null ? rest : { ...rest, baseFeePerGas: hex(base) };
  };
  const at = (base, maxFee) => preflight(withBase(base), p, candidate(p, 'A', 1, 55200, maxFee));
  assert.equal((await at(7, 2)).recommendedMaxFeePerGas, 10n);
  assert.equal((await at(11, 2)).recommendedMaxFeePerGas, null);
  const unknown = await at(null, 2);
  assert.equal(unknown.baseFeeWei, null);
  assert.equal(unknown.recommendedMaxFeePerGas, null);
  assert.equal(unknown.recommendedReservationWei, null);
  assert.equal(unknown.decision, 'checks-passed');
});
test('preflight can be pinned to a block so a saved decision is reproducible', async () => {
  const { rpc, p } = fixture();
  const r = await preflight(rpc, p, candidate(p, 'A', 1, 55200, 2), hex(99));
  assert.equal(r.block, hex(99));
  assert.equal(r.budgetWei, 300000n);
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

// ---------- check: any sender, target and sponsor ----------
const D = '0x00000000000000000000000000000000000000d1';
async function checkFixture(overrides = {}) {
  const { check, CONTRACTS } = await import('../src/guard.js');
  const f = fixture({ registry: CONTRACTS.SponsorRegistry, ...overrides });
  const call = { from: f.p.accounts.A, to: f.p.target, data: f.calldata(1), payer: f.p.sponsor };
  return { ...f, check: (rpc, c, tag = hex(99)) => check(rpc, c, tag), CONTRACTS, call };
}
const replace = (rpc, match, answer) => async (m, a) => match(m, a) ? answer(m, a) : rpc(m, a);
test('preflight reads the budget of a sender outside A/B/C instead of assuming zero', async () => {
  const f = fixture();
  const call = { ...candidate(f.p, 'A', 1, 55200, 2), from: D };
  const funded = replace(f.rpc, (m, a) => m === 'eth_estimateGas' || (m === 'eth_call' && a[0].to === f.p.sponsor),
    (m, a) => m === 'eth_estimateGas' ? hex(46000) : a[0].data.startsWith(f.p.qf.selector) ? f.p.quota.encodeFunctionResult(f.p.qf, [500000n])
      : policy.encodeFunctionResult('checkPayment', [0, 110400, 500000]));
  const r = await preflight(funded, f.p, call);
  assert.equal(r.role, null);
  assert.equal(r.budgetWei, 500000n);
  assert.equal(r.decision, 'checks-passed', r.reasons.join());
});
test('check sizes gas and fee itself and returns a call ready to sign', async () => {
  const f = await checkFixture();
  const r = await f.check(f.rpc, f.call);
  assert.equal(r.decision, 'checks-passed', r.reasons.join());
  assert.deepEqual(r.warnings, []);
  assert.equal(BigInt(r.call.gas), 55200n);
  assert.equal(BigInt(r.call.maxFeePerGas), 4n);
  assert.equal(r.call.type, '0x53');
  assert.equal(BigInt(r.call.nonce), 1n);
  assert.equal(r.policyResult, 'Approved');
  assert.equal(r.budgetWei, null);
  assert.equal(r.reservationWei, 220800n);
});
test('check leaves target, selector and value rules to the sponsor', async () => {
  const f = await checkFixture();
  const open = replace(f.rpc, (m, a) => m === 'eth_call' && a[0].to === f.p.sponsor || m === 'eth_estimateGas',
    m => m === 'eth_estimateGas' ? hex(30000) : policy.encodeFunctionResult('willPay', [true]));
  const r = await f.check(open, { ...f.call, from: D, to: f.p.accounts.C, data: '0xa9059cbb', value: 5 });
  assert.equal(r.decision, 'checks-passed', r.reasons.join());
  assert.equal(BigInt(r.call.gas), 36000n);
  const declined = await f.check(f.rpc, { ...f.call, to: f.p.accounts.C });
  assert.equal(declined.decision, 'hold');
  assert.deepEqual(declined.reasons, ['Sponsor policy preview: declined']);
});
test('check explains an application revert although gas cannot be estimated', async () => {
  const f = await checkFixture();
  const approve = replace(f.rpc, (m, a) => m === 'eth_call' && a[0].to === f.p.sponsor,
    () => policy.encodeFunctionResult('willPay', [true]));
  const r = await f.check(approve, { ...f.call, data: f.calldata(0) });
  assert.equal(r.decision, 'hold');
  assert.match(r.reasons.join(), /ZeroInput/);
  assert.equal(BigInt(r.call.gas), 150000n);
});
test('check uses the budget and checkPayment of ChallengeSponsor', async () => {
  const { CONTRACTS } = await import('../src/guard.js');
  const f = await checkFixture({ sponsor: CONTRACTS.ChallengeSponsor, target: CONTRACTS.ReferenceApp });
  assert.equal((await f.check(f.rpc, f.call)).policyResult, 'Approved');
  const poor = await f.check(f.rpc, { ...f.call, maxFeePerGas: 8 });
  assert.equal(poor.budgetWei, 300000n);
  assert.match(poor.reasons.join(), /Budget below/);
  const none = await f.check(f.rpc, { ...f.call, from: D });
  assert.deepEqual(none.reasons, ['No sponsor budget for this sender']);
  const big = await f.check(f.rpc, { ...f.call, gas: 300001 });
  assert.match(big.reasons.join(), /outside configured cap/);
});
test('check holds for an unfunded sponsor, an absent sender, missing code and uncovered value', async () => {
  const f = await checkFixture();
  const { registryAbi } = await import('../src/guard.js');
  const sel = registryAbi.getFunction('lockedBalanceOf').selector;
  const empty = replace(f.rpc, (m, a) => m === 'eth_call' && a[0].data.startsWith(sel), () => registryAbi.encodeFunctionResult('lockedBalanceOf', [0]));
  assert.match((await f.check(empty, f.call)).reasons.join(), /no locked balance/);
  const stranger = replace(f.rpc, (m, a) => m === 'eth_call' && a[0].to === f.p.registry, (m, a) => '0x' + '0'.repeat(a[0].data.startsWith(registryAbi.getFunction('withdrawalOf').selector) ? 128 : 64));
  assert.match((await f.check(stranger, f.call)).reasons.join(), /no locked balance/);
  const absent = replace(f.rpc, m => ['eth_getBalance', 'eth_getTransactionCount'].includes(m), () => '0x0');
  assert.match((await f.check(absent, f.call)).reasons.join(), /does not exist on chain/);
  const noCode = replace(f.rpc, (m, a) => m === 'eth_getCode' && a[0] === f.p.target, () => '0x');
  assert.match((await f.check(noCode, f.call)).reasons.join(), /Target has no deployed code/);
  const broke = replace(f.rpc, m => m === 'eth_estimateGas', () => { throw new Error('not enough funds for value transfer'); });
  assert.match((await f.check(broke, { ...f.call, value: 2000000 })).reasons.join(), /balance below the call value/);
});
test('the estimate ceiling never asks the sponsor to reserve more than the budget holds', async () => {
  const { CONTRACTS } = await import('../src/guard.js');
  const f = await checkFixture({ sponsor: CONTRACTS.ChallengeSponsor, target: CONTRACTS.ReferenceApp });
  const ceilings = [];
  const spy = async (m, a) => { if (m === 'eth_estimateGas') ceilings.push(BigInt(a[0].gas)); return f.rpc(m, a); };
  await f.check(spy, f.call);
  assert.deepEqual(ceilings, [75000n, 75000n]);
});
test('the willPay preview is priced, because BASEFEE is zero in an unpriced eth_call', async () => {
  const f = await checkFixture();
  const seen = [];
  // Like FaucetSponsor: looks free without a gas price and declines at the real one.
  const basefeeSponsor = replace(f.rpc, (m, a) => m === 'eth_call' && a[0].to === f.p.sponsor, (m, a) => {
    seen.push(a);
    return policy.encodeFunctionResult('willPay', [!a[0].gasPrice]);
  });
  const r = await f.check(basefeeSponsor, f.call);
  assert.equal(r.decision, 'hold');
  assert.deepEqual(r.reasons, ['Sponsor policy preview: declined']);
  assert.equal(BigInt(seen[0][0].gasPrice), 2n);
  assert.equal(seen[0].length, 2);
  const poor = replace(basefeeSponsor, m => m === 'eth_getBalance', () => '0x5');
  await f.check(poor, f.call);
  assert.deepEqual(seen[1][2], { [f.call.from]: { balance: hex(5n + 55200n * 2n) } });
});
test('a sponsor rejection by the node is a hold, not an RPC failure', async () => {
  const f = await checkFixture();
  const code = name => replace(f.rpc, m => m === 'eth_estimateGas', () => { throw Object.assign(new Error('eth_estimateGas errcode: 1, errmsg: ' + name), { code: -32600 }); });
  const high = await f.check(code('TX_SPONSOR_GASPRICE_TOO_HIGH'), { ...f.call, maxFeePerGas: 11 });
  assert.match(high.reasons.join(), /above the sponsor vault cap/);
  const water = await f.check(code('TX_SPONSOR_BELOW_WATER_LEVEL'), { ...f.call, gas: 50000 });
  assert.equal(water.decision, 'hold');
  assert.match(water.reasons.join(), /TX_SPONSOR_BELOW_WATER_LEVEL/);
});
test('a gas limit above the block gas limit is held', async () => {
  const f = await checkFixture();
  const r = await f.check(f.rpc, { ...f.call, gas: 30000001 });
  assert.match(r.reasons.join(), /above the block gas limit/);
});
test('check needs an explicit fee cap when the base fee is unknown', async () => {
  const f = await checkFixture();
  const noBase = async (m, a) => { const out = await f.rpc(m, a); if (m === 'eth_getBlockByNumber') delete out.baseFeePerGas; return out; };
  await assert.rejects(f.check(noBase, f.call), /--max-fee/);
  assert.equal((await f.check(noBase, { ...f.call, maxFeePerGas: 2 })).decision, 'checks-passed');
});
test('an estimate that runs out of gas is a hold, not an RPC failure', async () => {
  const f = await checkFixture();
  const oog = replace(f.rpc, m => m === 'eth_estimateGas', () => { throw Object.assign(new Error('The execution has run out of gas.'), { code: -32015 }); });
  const r = await f.check(oog, { ...f.call, gas: 50000 });
  assert.equal(r.decision, 'hold');
  assert.match(r.reasons.join(), /Sponsored simulation failed: .*out of gas/);
});
test('check never turns an RPC failure into a decision', async () => {
  const f = await checkFixture();
  const down = replace(f.rpc, m => m === 'eth_estimateGas', () => { throw new Error('RPC unavailable'); });
  await assert.rejects(f.check(down, f.call), /RPC unavailable/);
});
test('the check command validates its options before any request', () => {
  const run = (...a) => spawnSync(process.execPath, ['cli.js', 'check', ...a], { encoding: 'utf8', env: { ...process.env, PHAROS_RPC_URL: 'http://127.0.0.1:9' } });
  assert.match(run('--from', D).stderr, /Missing --to/);
  assert.match(run('--wrong', D).stderr, /--wrong/);
  assert.equal(run().status, 1);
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

// ---------- record and replay ----------
test('a recorded run replays to the same output without the network', async () => {
  const { recorder, replayer, serialize, parse } = await import('../src/replay.js');
  const { rpc, p } = fixture();
  const call = candidate(p, 'A', 0, 55200, 2);
  const rec = recorder(rpc);
  const live = [await verify(rec.rpc, p, manifest), await preflight(rec.rpc, p, call, hex(99))];
  const text = serialize(rec.records);
  const offline = replayer(parse(text));
  assert.deepEqual([await verify(offline, p, manifest), await preflight(offline, p, call, hex(99))], live);
  assert.equal(live[1].application, 'failed');
  assert.equal(serialize(parse(text)), text);
});
test('replay fails closed on a missing entry and does not read it as a revert', async () => {
  const { recorder, replayer } = await import('../src/replay.js');
  const { rpc, p } = fixture();
  const rec = recorder(rpc);
  const call = candidate(p, 'A', 1, 55200, 2);
  await preflight(rec.rpc, p, call, hex(99));
  for (const key of rec.records.keys()) {
    const partial = new Map(rec.records);
    partial.delete(key);
    await assert.rejects(preflight(replayer(partial), p, call, hex(99)), /Not in the replay cache/);
  }
});
test('only execution failures are recorded, never transport or rate-limit errors', async () => {
  const { recorder } = await import('../src/replay.js');
  for (const err of [Object.assign(new Error('eth_call limit exceeded'), { code: -32005 }), new Error('eth_call HTTP 429')]) {
    const rec = recorder(async () => { throw err; });
    await assert.rejects(rec.rpc('eth_call', [{}, '0x1']), err);
    assert.equal(rec.records.size, 0);
  }
});
test('a damaged replay cache is rejected', async () => {
  const { parse } = await import('../src/replay.js');
  assert.throws(() => parse('{"method":"eth_chainId","params":[]}\n'), /line 1/);
  assert.throws(() => parse('not json\n'), /line 1/);
  const line = '{"method":"eth_chainId","params":[],"result":"0xa8231"}\n';
  assert.throws(() => parse(line + line), /line 2/);
});
test('the CLI refuses to record and replay at once', () => {
  const proc = spawnSync(process.execPath, ['cli.js', 'doctor', '--record', 'a', '--replay', 'b'], { encoding: 'utf8' });
  assert.equal(proc.status, 1);
  assert.match(proc.stderr, /either --record or --replay/);
});
