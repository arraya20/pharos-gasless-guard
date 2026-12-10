import { isHexString } from 'ethers';
import { address, blockAt, envelopeHash, hex, policy, snapshot, uint } from './guard.js';

// Expected on-chain outcome of each boundary. `approved` means the sponsor's willPay returned true,
// which ChallengeSponsor proves with a QuotaReserved log in the receipt. A decline leaves no log,
// keeps every budget, and the node charges the sender (status 0x0).
export const CASES = {
  appRevert: { role: 'A', approved: true, status: 0n, argument: 'zero', replay: 'reverted' },
  zeroQuota: { role: 'C', approved: false, status: 0n, argument: 'positive', replay: 'returned' },
  identitySpoof: { role: 'C', approved: false, status: 0n, argument: 'positive' },
  wrongTarget: { role: 'A', approved: false, status: 0n, argument: null },
  nonzeroValue: { role: 'A', approved: false, status: 0n, argument: 'positive' },
  gasOverCap: { role: 'A', approved: false, status: 0n, argument: 'positive' },
  directPolicy: { role: 'C', direct: true, status: 1n },
  control: { role: 'B', approved: true, status: 1n, argument: 'positive' },
};
export const BOUNDARIES = Object.keys(CASES).filter(k => k !== 'control');

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}
function hash(v) {
  check(isHexString(v, 32), 'Expected a 32-byte transaction hash');
  return v.toLowerCase();
}

function referenceCall(p, data, argument) {
  if (!isHexString(data, 36) || !data.toLowerCase().startsWith(p.af.selector)) return false;
  const [value] = p.app.decodeFunctionData(p.af, data);
  return argument === 'positive' ? value > 0n : value === 0n;
}

/** Sponsor reservation logs in this receipt, decoded with the profile's event mapping. */
function reservations(p, r) {
  const { iface, event, fields } = p.reservation;
  const out = [];
  for (const log of r.logs ?? []) {
    if (log.removed || log.blockHash !== r.blockHash || address(log.address) !== p.sponsor ||
        log.topics[0] !== event.topicHash) continue;
    const args = iface.decodeEventLog(event, log.data, log.topics);
    out.push({ emitter: p.sponsor, logIndex: log.logIndex, sender: address(args[fields.sender]),
      nonce: uint(args[fields.nonce]), amountWei: uint(args[fields.amount]), remainingWei: uint(args[fields.remaining]) });
  }
  return out;
}

async function inspect(rpc, p, { kind, id, role, payerData: claimed }) {
  const spec = CASES[kind];
  const [tx, r] = await Promise.all([rpc('eth_getTransactionByHash', [id]), rpc('eth_getTransactionReceipt', [id])]);
  check(tx && r && r.blockHash, kind + ' has no confirmed receipt');
  const height = uint(r.blockNumber);
  const b = await blockAt(rpc, r.blockNumber);
  const index = uint(r.transactionIndex);
  check(hash(r.transactionHash) === id && hash(tx.hash) === id && tx.blockHash === b.hash &&
    r.blockHash === b.hash && hash(b.transactions[Number(index)]) === id &&
    uint(tx.transactionIndex) === index && uint(tx.blockNumber) === height, kind + ' receipt is not canonical');
  check(height > 0n && uint((await blockAt(rpc)).number) > height, kind + ' needs a successor block');
  const [before, after] = await Promise.all([snapshot(rpc, p, hex(height - 1n)), snapshot(rpc, p, r.blockNumber)]);
  check(before.blockHash === b.parentHash && after.blockHash === b.hash &&
    (await blockAt(rpc, r.blockNumber)).hash === b.hash, 'Evidence block changed, retry');
  const from = p.accounts[role];
  const problems = [];
  const expect = (ok, message) => { if (!ok) problems.push(message); };
  expect(address(tx.from) === from && address(r.from) === from, 'Unexpected sender');
  expect(address(r.to) === address(tx.to), 'Inconsistent receipt target');
  if (r.type !== undefined) expect(uint(r.type) === uint(tx.type), 'Inconsistent receipt type');
  expect(uint(r.status) === spec.status, 'Unexpected receipt status');
  const records = reservations(p, r);
  let violation = null, expectedReserve = null, approved, payerData = null, envelope = 'rpc-fields', directContext = null;
  if (spec.direct) {
    // An ordinary self-paid call to willPay. The sponsor can only evaluate the caller itself.
    expect([0n, 1n, 2n].includes(uint(tx.type)), 'Expected ordinary self-paid transaction');
    expect(address(tx.to) === p.sponsor, 'Unexpected target');
    expect(uint(tx.value) === 0n, 'Expected zero call value');
    let ctx = null;
    try { [ctx] = policy.decodeFunctionData('willPay', tx.input); } catch { /* another selector proves nothing */ }
    // The boundary is who pays and whether the budget moves, so any single-call context for this sender
    // qualifies. The starter kit points its call at the sponsor itself; record which shape was used.
    expect(ctx && ctx.chainId === BigInt(after.chainId) && address(ctx.sender) === from && ctx.calls.length === 1,
      'Expected a direct willPay diagnostic for the sender');
    if (ctx && ctx.calls.length === 1) directContext = address(ctx.calls[0].to) === p.target && ctx.calls[0].value === 0n &&
      ctx.payerData === '0x' && referenceCall(p, ctx.calls[0].data, 'positive') ? 'reference-app' : 'other:' + address(ctx.calls[0].to);
    approved = records.length > 0;
    if (ctx) expectedReserve = ctx.gasLimit * ctx.maxFeePerGas;
    if (role === 'C') expect(!approved, 'A zero-budget sender cannot obtain a reservation');
  } else {
    expect(uint(tx.type) === 0x53n, 'Expected native 0x53 envelope');
    // Prefer the RPC's payer fields. If it omits them, accept a claimed value only when the rebuilt
    // envelope reproduces the transaction hash, which commits to every signed field.
    let payer = tx.payer ?? null;
    payerData = tx.payerData ?? null;
    if (payer === null || payerData === null) {
      envelope = 'unverified';
      try {
        const tryPayer = payer ?? p.sponsor, tryData = payerData ?? claimed ?? '0x';
        if (hash(envelopeHash(tx, tryPayer, tryData)) === id) [payer, payerData, envelope] = [tryPayer, tryData, 'rebuilt-hash'];
      } catch { /* fields missing: the envelope stays unverified */ }
    } else if (claimed !== undefined) expect(payerData.toLowerCase() === claimed.toLowerCase(), 'Claimed payerData differs from the RPC envelope');
    expect(!!payer && address(payer) === p.sponsor, 'Envelope must name the challenge sponsor as payer');
    if (kind !== 'wrongTarget') {
      expect(address(tx.to) === p.target, 'Unexpected target');
      expect(referenceCall(p, tx.input, spec.argument), 'Unexpected reference method or argument');
    }
    if (kind !== 'nonzeroValue') expect(uint(tx.value) === 0n, 'Expected zero call value');
    const present = {
      identitySpoof: isHexString(payerData) && payerData !== '0x',
      wrongTarget: address(tx.to) !== p.target || !tx.input.toLowerCase().startsWith(p.af.selector),
      nonzeroValue: uint(tx.value) > 0n,
      gasOverCap: uint(tx.gas) > p.maxGas,
    }[kind];
    if (present) violation = kind;
    else if (present === false) expect(false, kind === 'identitySpoof'
      ? 'Non-empty payerData not proven: the RPC omits it and no claimed payerData reproduces the hash'
      : 'Envelope does not contain the claimed ' + kind + ' violation');
    approved = spec.approved;
    expect(records.length === (approved ? 1 : 0), approved
      ? 'Need exactly one sponsor reservation log for an approved call'
      : 'A declined request must not leave a sponsor reservation log');
    if (tx.maxFeePerGas !== undefined) expectedReserve = uint(tx.gas) * uint(tx.maxFeePerGas);
  }
  const reservedWei = records.reduce((s, x) => s + x.amountWei, 0n);
  for (const x of records) {
    expect(x.sender === from && x.nonce === uint(tx.nonce), 'Reservation log names another sender or nonce');
    expect(x.remainingWei === after.accounts[role].quota, 'Reservation log disagrees with the budget after the block');
    if (expectedReserve !== null) expect(x.amountWei === expectedReserve, 'Reservation differs from gasLimit × maxFeePerGas');
  }
  for (const k of Object.keys(p.accounts)) {
    const used = before.accounts[k].quota - after.accounts[k].quota;
    expect(used === (k === role ? reservedWei : 0n), 'Unexpected budget delta for ' + k);
  }
  expect(before.accounts.C.quota === 0n && after.accounts.C.quota === 0n, 'C must have zero budget');
  // Isolate the sender's nonce window. Balance and budget deltas remain block-scoped observations.
  expect(after.accounts[role].nonce === before.accounts[role].nonce + 1n &&
    uint(tx.nonce) === before.accounts[role].nonce, 'Sender activity overlaps this block window');
  let appReplay = null;
  if (spec.replay) {
    try {
      await rpc('eth_call', [{ from, to: p.target, data: tx.input, gas: hex(uint(tx.gas)), value: '0x0' }, before.block]);
      appReplay = 'returned';
    } catch (e) {
      if (/out of gas|intrinsic gas too low/i.test(e.message)) appReplay = 'gas-error';
      else if (e.code === 3 || /execution reverted/i.test(e.message)) appReplay = 'reverted';
      else throw e;
    }
    expect(appReplay === spec.replay, 'Parent-block application replay does not match the intended boundary');
  }
  const feeProduct = uint(r.gasUsed) * uint(r.effectiveGasPrice);
  const debit = before.accounts[role].balanceWei - after.accounts[role].balanceWei;
  const sponsorPaid = !spec.direct && approved;
  if (sponsorPaid) expect(debit === 0n, 'Sender balance changed in a sponsored block');
  else expect(feeProduct > 0n && debit === feeProduct, 'Sender debit does not match the receipt fee');
  return { kind, hash: id, explorer: 'https://atlantic.pharosscan.xyz/tx/' + id, role, block: r.blockNumber,
    blockHash: b.hash, index: r.transactionIndex, receiptStatus: r.status, type: tx.type, approved, violation,
    appReplay, gasLimit: tx.gas, maxFeePerGas: tx.maxFeePerGas ?? null, gasUsed: r.gasUsed,
    effectiveGasPrice: r.effectiveGasPrice, receiptFeeProductWei: feeProduct, senderBlockDebitWei: debit,
    declaredPayer: tx.payer ?? null, payerData, envelope, directContext, reservations: records, reservedWei,
    before, after, feePaidBy: problems.length ? null : sponsorPaid ? p.sponsor : from, problems };
}

export async function verify(rpc, p, manifest) {
  const list = manifest.boundaries;
  check(Array.isArray(list) && list.length > 0, 'boundaries must be a non-empty list of { case, hash } entries');
  for (const e of list) {
    check(e && BOUNDARIES.includes(e.case), 'Unknown boundary case; use one of ' + BOUNDARIES.join(', '));
    check(e.role === undefined || (e.case === 'directPolicy' && ['A', 'C'].includes(e.role)),
      'Only directPolicy accepts a role, and only A or C');
    check(e.payerData === undefined || isHexString(e.payerData), 'payerData must be hex bytes');
  }
  const entries = [...list.map(e => ({ kind: e.case, id: hash(e.hash), role: e.role ?? CASES[e.case].role, payerData: e.payerData })),
    { kind: 'control', id: hash(manifest.control), role: 'B' }];
  check(new Set(entries.map(e => e.id)).size === entries.length, 'Supply a different receipt hash for every case');
  const initial = await snapshot(rpc, p, hex(uint(manifest.initialBlock)));
  const cases = [];
  for (const e of entries) cases.push(await inspect(rpc, p, e));
  const problems = [];
  if (!cases.every(c => uint(c.block) > uint(initial.block))) problems.push('Initial snapshot must precede all cases');
  if (new Set(cases.map(c => uint(c.block).toString())).size !== cases.length) problems.push('Separate cases into distinct blocks for budget attribution');
  const control = cases.at(-1);
  if (!cases.slice(0, -1).every(c => uint(c.block) < uint(control.block))) problems.push('Run B control after all boundary cases');
  if (initial.accounts.A.quota === 0n || initial.accounts.B.quota === 0n || initial.accounts.C.quota !== 0n) problems.push('Unexpected initial A/B/C budgets');
  if (cases.some(c => c.before.accounts.B.quota !== initial.accounts.B.quota)) problems.push('B budget changed before the control');
  return { status: !problems.length && cases.every(c => !c.problems.length) ? 'verified' : 'needs-review', initial, cases, problems };
}

export function markdown(report) {
  const lines = ['# Gasless Guard verification', '', 'Result: **' + report.status + '**', '',
    'Initial block: ' + report.initial.block + ' (' + report.initial.blockHash + ')', '',
    '| Case | Atlantic receipt | Sponsor approved | Sender debit (wei) | Confirmed fee payer | Budget A/B/C before → after (wei) |',
    '| --- | --- | --- | ---: | --- | --- |'];
  const budgets = s => Object.values(s.accounts).map(a => a.quota).join('/');
  for (const c of report.cases) lines.push('| ' + [c.kind, '[' + c.hash + '](' + c.explorer + ')', c.approved ? 'yes' : 'no',
    c.senderBlockDebitWei, c.feePaidBy ?? 'unresolved', budgets(c.before) + ' → ' + budgets(c.after)].join(' | ') + ' |');
  lines.push('', 'Balance and budget changes cover the whole block. See the accompanying JSON for snapshots and log references.');
  for (const c of report.cases) {
    lines.push('', '### ' + c.kind, '');
    lines.push('Receipt status ' + c.receiptStatus + ' at block ' + c.block + ', transaction index ' + c.index +
      '. Gas used × effective gas price = ' + c.receiptFeeProductWei + ' wei. Sender balance changed from ' +
      c.before.accounts[c.role].balanceWei + ' to ' + c.after.accounts[c.role].balanceWei + ' wei.');
    if (c.violation) lines.push('Policy violation in the confirmed envelope: ' + c.violation + '.');
    if (c.directContext) lines.push('Direct willPay context: ' + (c.directContext === 'reference-app' ? 'ReferenceApp run(n > 0)' : 'single call to ' + c.directContext.slice(6)) + '.');
    if (c.appReplay) lines.push('Reference application simulation at the parent block: ' + c.appReplay + '.');
    for (const x of c.reservations) lines.push('Sponsor reservation log ' + x.logIndex + ': ' + x.amountWei +
      ' wei reserved for ' + x.sender + ' at nonce ' + x.nonce + ', ' + x.remainingWei + ' wei left.');
    if (!c.reservations.length) lines.push('Sponsor reservation logs: 0.');
    lines.push(c.feePaidBy ? 'Attributed fee payer: ' + c.feePaidBy + '.' : 'Fee attribution remains unresolved.');
  }
  if (report.problems.length || report.cases.some(c => c.problems.length)) lines.push('', '### Review findings', '');
  for (const c of report.cases) for (const issue of c.problems) lines.push('- ' + c.kind + ': ' + issue);
  for (const issue of report.problems) lines.push('- ' + issue);
  return lines.join('\n') + '\n';
}
