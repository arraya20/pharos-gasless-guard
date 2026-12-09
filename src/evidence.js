import { Interface, isHexString } from 'ethers';
import { address, blockAt, hex, policy, snapshot, uint } from './guard.js';

// Category A (identity and call isolation): each request carries exactly one violation of the sponsor policy.
export const isolationCases = { identitySpoof: 'C', wrongTarget: 'A', nonzeroValue: 'A', gasOverCap: 'A' };
const roles = { appRevert: 'A', zeroQuota: 'C', directPolicy: 'C', control: 'B', ...isolationCases };

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}
function hash(v) {
  check(isHexString(v, 32), 'Expected a 32-byte transaction hash');
  return v.toLowerCase();
}

async function settlement(rpc, cfg, receipt) {
  if (!cfg) return { records: [], note: 'Supply the organizer-confirmed settlement event mapping or reconcile its settlement record manually.' };
  const emitter = address(cfg.emitter);
  const iface = new Interface(['event ' + cfg.event]);
  const [event] = iface.fragments;
  const logs = cfg.hashField
    ? await rpc('eth_getLogs', [{ blockHash: receipt.blockHash, address: emitter, topics: [event.topicHash] }])
    : receipt.logs;
  const records = [];
  for (const log of logs) {
    if (log.removed || log.blockHash !== receipt.blockHash || address(log.address) !== emitter ||
        log.topics[0] !== event.topicHash) continue;
    const args = iface.decodeEventLog(event, log.data, log.topics);
    const linkedHash = cfg.hashField ? args[cfg.hashField] : log.transactionHash;
    if (hash(linkedHash) !== hash(receipt.transactionHash)) continue;
    records.push({ emitter, topic: event.topicHash, recordTx: hash(log.transactionHash), logIndex: log.logIndex,
      payer: address(args[cfg.payerField]), amountWei: uint(args[cfg.amountField]) });
  }
  return { records };
}

function oneReferenceCall(p, data, positive) {
  if (!isHexString(data, 36) || !data.toLowerCase().startsWith(p.af.selector)) return false;
  const [value] = p.app.decodeFunctionData(p.af, data);
  return positive ? value > 0n : value === 0n;
}

async function inspect(rpc, p, kind, id) {
  const [tx, r] = await Promise.all([
    rpc('eth_getTransactionByHash', [id]), rpc('eth_getTransactionReceipt', [id]),
  ]);
  check(tx && r && r.blockHash, kind + ' has no confirmed receipt');
  const height = uint(r.blockNumber);
  const b = await blockAt(rpc, r.blockNumber);
  const index = uint(r.transactionIndex);
  check(hash(r.transactionHash) === id && hash(tx.hash) === id && tx.blockHash === b.hash &&
    r.blockHash === b.hash && hash(b.transactions[Number(index)]) === id &&
    uint(tx.transactionIndex) === index && uint(tx.blockNumber) === height, kind + ' receipt is not canonical');
  check(height > 0n && uint((await blockAt(rpc)).number) > height, kind + ' needs a successor block');
  const [before, after, settled] = await Promise.all([
    snapshot(rpc, p, hex(height - 1n)), snapshot(rpc, p, r.blockNumber), settlement(rpc, p.settlement, r),
  ]);
  check(before.blockHash === b.parentHash && after.blockHash === b.hash &&
    (await blockAt(rpc, r.blockNumber)).hash === b.hash, 'Evidence block changed, retry');
  const role = roles[kind], from = p.accounts[role], isDirect = kind === 'directPolicy';
  const isolation = Object.hasOwn(isolationCases, kind);
  const problems = [];
  const expect = (ok, message) => { if (!ok) problems.push(message); };
  expect(address(tx.from) === from && address(r.from) === from, 'Unexpected sender');
  if (kind !== 'wrongTarget') expect(address(tx.to) === (isDirect ? p.sponsor : p.target), 'Unexpected target');
  expect(address(r.to) === address(tx.to), 'Inconsistent receipt target');
  if (kind !== 'nonzeroValue') expect(uint(tx.value) === 0n, 'Expected zero call value');
  if (r.type !== undefined) expect(uint(r.type) === uint(tx.type), 'Inconsistent receipt type');
  if (isDirect) {
    expect([0n, 1n, 2n].includes(uint(tx.type)), 'Expected ordinary self-paid transaction');
    let matches = false;
    try {
      const [ctx] = policy.decodeFunctionData('willPay', tx.input);
      matches = ctx.chainId === BigInt(after.chainId) && address(ctx.sender) === from &&
        ctx.calls.length === 1 && address(ctx.calls[0].to) === p.target && ctx.calls[0].value === 0n &&
        ctx.payerData === '0x' && oneReferenceCall(p, ctx.calls[0].data, true);
    } catch { /* Another selector or incompatible ABI does not prove this case. */ }
    expect(matches, 'Expected direct policy diagnostic for C and the reference app');
  } else {
    expect(uint(tx.type) === 0x53n, 'Expected native 0x53 envelope');
    if (kind === 'zeroQuota' || isolation) expect(!!tx.payer, 'RPC must expose the requested payer for a rejected transaction');
    if (tx.payer) expect(address(tx.payer) === p.sponsor, 'Envelope names another sponsor');
    if (kind !== 'wrongTarget') expect(oneReferenceCall(p, tx.input, kind !== 'appRevert'), 'Unexpected reference method or argument');
  }
  let violation = null;
  if (isolation) {
    const payerData = tx.payerData ?? '0x';
    if (kind === 'identitySpoof') expect(isHexString(payerData) && payerData !== '0x', 'RPC must expose the non-empty payerData used to claim another identity');
    const present = {
      identitySpoof: isHexString(payerData) && payerData !== '0x',
      wrongTarget: address(tx.to) !== p.target || !tx.input.toLowerCase().startsWith(p.af.selector),
      nonzeroValue: uint(tx.value) > 0n,
      gasOverCap: uint(tx.gas) > p.maxGas,
    }[kind];
    if (present) violation = kind;
    else expect(false, 'Envelope does not contain the claimed ' + kind + ' violation');
  } else expect(uint(r.status) === (['control', 'directPolicy'].includes(kind) ? 1n : 0n), 'Unexpected receipt status');
  let appReplay = null;
  if (kind === 'appRevert' || kind === 'zeroQuota') {
    try {
      await rpc('eth_call', [{ from, to: p.target, data: tx.input, gas: hex(uint(tx.gas)), value: '0x0' }, before.block]);
      appReplay = 'returned';
    } catch (e) {
      if (/out of gas|intrinsic gas too low/i.test(e.message)) appReplay = 'gas-error';
      else if (e.code === 3 || /execution reverted/i.test(e.message)) appReplay = 'reverted';
      else throw e;
    }
    expect(appReplay === (kind === 'appRevert' ? 'reverted' : 'returned'), 'Parent-block application replay does not match the intended boundary');
  }
  const feeProduct = uint(r.gasUsed) * uint(r.effectiveGasPrice);
  const debit = before.accounts[role].balanceWei - after.accounts[role].balanceWei;
  // Isolate the sender's nonce window. Balance and quota deltas remain block-scoped observations.
  expect(after.accounts[role].nonce === before.accounts[role].nonce + 1n &&
    uint(tx.nonce) === before.accounts[role].nonce, 'Sender activity overlaps this block window');
  const sponsored = kind === 'appRevert' || kind === 'control';
  for (const k of Object.keys(p.accounts)) {
    const used = before.accounts[k].quota - after.accounts[k].quota;
    expect(used === (sponsored && k === role ? 1n : 0n), 'Unexpected quota delta for ' + k);
  }
  expect(before.accounts.C.quota === 0n && after.accounts.C.quota === 0n, 'C must have zero quota');
  const [record] = settled.records;
  if (sponsored) {
    expect(debit === 0n, 'Sender balance changed in sponsored block');
    if (record) expect(record.amountWei === feeProduct, 'Settlement amount differs from receipt fee product; reconcile the difference manually');
    expect(settled.records.length === 1 && record?.payer === p.sponsor && record.amountWei > 0n,
      'Need a transaction-linked positive sponsor settlement record');
  } else {
    // An included rejection that still executes may also transfer its value; a failed one transfers nothing.
    const moved = uint(r.status) === 1n ? uint(tx.value) : 0n;
    expect(feeProduct > 0n && debit === feeProduct + moved, 'Sender debit does not match receipt fee');
    expect(!settled.records.length || (settled.records.length === 1 && record.payer === from &&
      record.amountWei === feeProduct), 'Settlement conflicts with sender fee');
  }
  return { kind, hash: id, explorer: 'https://atlantic.pharosscan.xyz/tx/' + id, role, block: r.blockNumber,
    blockHash: b.hash, index: r.transactionIndex, receiptStatus: r.status, type: tx.type,
    appReplay, violation, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, receiptFeeProductWei: feeProduct,
    senderBlockDebitWei: debit, declaredPayer: tx.payer ?? null, settlement: settled,
    before, after, feePaidBy: problems.length ? null : sponsored ? p.sponsor : from, problems };
}

export async function verify(rpc, p, manifest) {
  check(['zeroQuota', 'directPolicy'].includes(manifest.secondCase), 'secondCase must be zeroQuota or directPolicy');
  const extra = manifest.isolation ?? [];
  check(Array.isArray(extra), 'isolation must be a list of { case, hash } entries');
  for (const e of extra) check(e && Object.hasOwn(isolationCases, e.case),
    'Unknown isolation case; use one of ' + Object.keys(isolationCases).join(', '));
  const kinds = ['appRevert', manifest.secondCase, ...extra.map(e => e.case), 'control'];
  const ids = [manifest.appRevert, manifest[manifest.secondCase], ...extra.map(e => e.hash), manifest.control].map(hash);
  check(new Set(ids).size === ids.length, 'Supply a different receipt hash for every case');
  const initial = await snapshot(rpc, p, hex(uint(manifest.initialBlock)));
  const cases = [];
  for (let i = 0; i < kinds.length; i++) cases.push(await inspect(rpc, p, kinds[i], ids[i]));
  const problems = [];
  if (!cases.every(c => uint(c.block) > uint(initial.block))) problems.push('Initial snapshot must precede all cases');
  if (new Set(cases.map(c => uint(c.block).toString())).size !== cases.length) problems.push('Separate cases into distinct blocks for quota attribution');
  const control = cases.at(-1);
  if (!cases.slice(0, -1).every(c => uint(c.block) < uint(control.block))) problems.push('Run B control after all boundary cases');
  if (initial.accounts.B.quota === 0n || initial.accounts.A.quota === 0n || initial.accounts.C.quota !== 0n) problems.push('Unexpected initial A/B/C quotas');
  if (cases.some(c => c.before.accounts.B.quota !== initial.accounts.B.quota)) problems.push('B quota changed before the control');
  return { status: !problems.length && cases.every(c => !c.problems.length) ? 'verified' : 'needs-review', initial, cases, problems };
}

export function markdown(report) {
  const lines = ['# Gasless Guard verification', '', 'Result: **' + report.status + '**', '',
    'Initial block: ' + report.initial.block + ' (' + report.initial.blockHash + ')', '',
    '| Case | Atlantic receipt | Sender debit (wei) | Confirmed fee payer | Quota A/B/C before → after |',
    '| --- | --- | ---: | --- | --- |'];
  const quotas = s => Object.values(s.accounts).map(a => a.quota).join('/');
  for (const c of report.cases) lines.push('| ' + [c.kind, '[' + c.hash + '](' + c.explorer + ')',
    c.senderBlockDebitWei, c.feePaidBy ?? 'unresolved', quotas(c.before) + ' → ' + quotas(c.after)].join(' | ') + ' |');
  lines.push('', 'Block balance changes cover the whole block. See the accompanying JSON for receipt gas, settlement log references, snapshots and reconciliation details.');
  for (const c of report.cases) {
    lines.push('', '### ' + c.kind, '');
    lines.push('Receipt status ' + c.receiptStatus + ' at block ' + c.block + ', transaction index ' + c.index +
      '. Gas used × effective gas price = ' + c.receiptFeeProductWei + ' wei. Sender balance changed from ' +
      c.before.accounts[c.role].balanceWei + ' to ' + c.after.accounts[c.role].balanceWei + ' wei.');
    if (c.violation) lines.push('Policy violation in the confirmed envelope: ' + c.violation + '. A and B quotas unchanged in this block.');
    if (c.appReplay) lines.push('Reference application simulation at the parent block: ' + c.appReplay + '.');
    for (const record of c.settlement.records) {
      lines.push('Settlement log ' + record.logIndex + ' in [transaction ' + record.recordTx +
        '](https://atlantic.pharosscan.xyz/tx/' + record.recordTx + ') records ' + record.amountWei +
        ' wei for payer ' + record.payer + ' (emitter ' + record.emitter + ').');
    }
    if (!c.settlement.records.length) lines.push('Matching transaction-linked settlement records: 0.');
    if (c.feePaidBy) lines.push('Attributed fee payer: ' + c.feePaidBy + '.');
    else lines.push('Fee attribution remains unresolved.');
  }
  if (report.problems.length || report.cases.some(c => c.problems.length)) lines.push('', '### Review findings', '');
  for (const c of report.cases) for (const issue of c.problems) lines.push('- ' + c.kind + ': ' + issue);
  for (const issue of report.problems) lines.push('- ' + issue);
  return lines.join('\n') + '\n';
}
