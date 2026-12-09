import { Interface, getAddress, isHexString, toQuantity, ZeroAddress } from 'ethers';

export const CHAIN_ID = 688689n;
export const SPONSOR = '0x78e4F60a08118F57b63f063bAC296cC38a4adA66';
export const FAUCET = '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356';
export const policy = new Interface(['function willPay((uint256 chainId,address sender,uint64 nonce,uint64 gasLimit,uint256 maxFeePerGas,uint256 maxPriorityFeePerGas,(address to,uint256 value,bytes data)[] calls,bytes payerData) ctx) returns (bool)']);
export const RPC = 'https://atlantic.dplabs-internal.com';
export const hex = toQuantity;
export const json = value => JSON.stringify(value, (_, x) => typeof x === 'bigint' ? x.toString() : x, 2);

function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}

export function address(value) {
  const result = getAddress(value);
  requireThat(result !== ZeroAddress, 'Expected a nonzero address');
  return result;
}

export function uint(value) {
  requireThat(typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value)) ||
    (typeof value === 'string' && /^(0x[\da-f]+|[0-9]+)$/i.test(value)), 'Expected an unsigned integer');
  const n = BigInt(value);
  requireThat(n >= 0n, 'Expected an unsigned integer');
  return n;
}

export function connect(url = RPC) {
  let id = 0;
  return async (method, params = []) => {
    const requestId = ++id;
    const response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(method + ' HTTP ' + response.status);
    const reply = await response.json();
    requireThat(reply.id === requestId && reply.jsonrpc === '2.0', method + ' invalid RPC reply');
    if (reply.error) {
      const err = new Error(method + ' ' + reply.error.message);
      err.code = reply.error.code;
      throw err;
    }
    requireThat(Object.hasOwn(reply, 'result'), method + ' missing result');
    return reply.result;
  };
}

export async function network(rpc) {
  requireThat(uint(await rpc('eth_chainId')) === CHAIN_ID, 'This tool requires Pharos Atlantic (688689)');
}

export async function blockAt(rpc, tag = 'latest') {
  const b = await rpc('eth_getBlockByNumber', [tag, false]);
  requireThat(b && isHexString(b.hash, 32) && (tag === 'latest' || uint(b.number) === uint(tag)), 'Block unavailable or inconsistent');
  return b;
}

export async function doctor(rpc) {
  await network(rpc);
  const b = await blockAt(rpc);
  const contracts = {};
  for (const [name, to] of Object.entries({ FaucetSponsor: FAUCET, TargetedSponsor: SPONSOR })) {
    const code = await rpc('eth_getCode', [to, b.number]);
    requireThat(isHexString(code, true) && code !== '0x', name + ' has no deployed code');
    contracts[name] = { address: to, runtimeBytes: (code.length - 2) / 2 };
  }
  return { chainId: Number(CHAIN_ID), block: b.number, blockHash: b.hash, contracts };
}

export function profile(input) {
  const accounts = Object.fromEntries(['A', 'B', 'C'].map(role => [role, address(input.accounts[role])]));
  requireThat(new Set(Object.values(accounts)).size === 3, 'Use three distinct A/B/C addresses');
  const app = new Interface(['function ' + input.appMethod]);
  const quota = new Interface(['function ' + input.quotaMethod]);
  const [af] = app.fragments, [qf] = quota.fragments;
  requireThat(af.inputs.length === 1 && af.inputs[0].type === 'uint256', 'Expected reference function with one uint256 input');
  requireThat(qf.inputs.length === 1 && qf.inputs[0].type === 'address' && qf.outputs.length === 1 &&
    /^uint\d+$/.test(qf.outputs[0].type), 'Quota getter must return an unsigned remaining-slot count for an address');
  const maxGas = uint(input.maxGas);
  requireThat(maxGas > 0n, 'maxGas must be positive');
  return { accounts, sponsor: address(input.sponsor), target: address(input.target), maxGas,
    quota, app, af, qf, settlement: input.settlement ?? null, policyProbe: input.policyProbe === true };
}

export async function snapshot(rpc, p, tag = 'latest') {
  await network(rpc);
  const b = await blockAt(rpc, tag);
  const accounts = {};
  for (const [role, who] of Object.entries(p.accounts)) {
    const [balance, nonce, result] = await Promise.all([
      rpc('eth_getBalance', [who, b.number]), rpc('eth_getTransactionCount', [who, b.number]),
      rpc('eth_call', [{ to: p.sponsor, data: p.quota.encodeFunctionData(p.qf, [who]) }, b.number]),
    ]);
    accounts[role] = { address: who, balanceWei: uint(balance), nonce: uint(nonce),
      quota: p.quota.decodeFunctionResult(p.qf, result)[0] };
  }
  requireThat((await blockAt(rpc, b.number)).hash === b.hash, 'Snapshot block changed, retry');
  return { chainId: Number(CHAIN_ID), block: b.number, blockHash: b.hash, sponsor: p.sponsor, accounts };
}

export async function preflight(rpc, p, tx) {
  const state = await snapshot(rpc, p);
  const from = address(tx.from), to = address(tx.to), payer = address(tx.payer);
  const gas = uint(tx.gas), value = uint(tx.value);
  const role = Object.keys(p.accounts).find(k => p.accounts[k] === from);
  const reasons = [];
  if (uint(tx.type) !== 0x53n || uint(tx.chainId) !== CHAIN_ID) reasons.push('Wrong envelope type or chain');
  if (payer !== p.sponsor) reasons.push('Unexpected payer');
  if (!role || state.accounts[role].quota === 0n) reasons.push('No available quota for this sender');
  if (gas === 0n || gas > p.maxGas) reasons.push('Gas limit outside configured cap');
  if (value !== 0n) reasons.push('Reference call requires zero value');
  if (to !== p.target || !isHexString(tx.data, 36) || !tx.data.toLowerCase().startsWith(p.af.selector)) {
    reasons.push('Unexpected reference target, selector, or argument length');
  }
  const payerData = tx.payerData ?? '0x';
  if (!isHexString(payerData, true)) reasons.push('Malformed payerData');
  if (role && tx.nonce !== undefined && uint(tx.nonce) !== state.accounts[role].nonce) reasons.push('Nonce differs from snapshot');
  const hasFees = tx.maxFeePerGas !== undefined && tx.maxPriorityFeePerGas !== undefined;
  if (hasFees && uint(tx.maxFeePerGas) < uint(tx.maxPriorityFeePerGas)) reasons.push('Priority fee exceeds max fee');
  if (p.policyProbe && (!hasFees || tx.nonce === undefined)) reasons.push('Policy simulation needs explicit nonce and fee caps');
  let policyResult = 'not-configured';
  if (p.policyProbe && !reasons.length) {
    const ctx = [CHAIN_ID, from, uint(tx.nonce), gas, uint(tx.maxFeePerGas), uint(tx.maxPriorityFeePerGas),
      [[to, value, tx.data]], payerData];
    const data = policy.encodeFunctionData('willPay', [ctx]);
    try {
      const result = await rpc('eth_call', [{ from, to: payer, data, gas: hex(gas), value: '0x0' }, state.block]);
      policyResult = result.toLowerCase() === policy.encodeFunctionResult('willPay', [true]) ? 'returned-true' : 'declined';
    } catch (err) {
      if (err.code !== 3 && !/execution reverted/i.test(err.message)) throw err;
      policyResult = 'reverted';
    }
    if (policyResult !== 'returned-true') reasons.push('Standalone willPay probe: ' + policyResult);
  } else if (p.policyProbe) policyResult = 'skipped';
  let estimate = null, application = 'skipped';
  if (!reasons.length) {
    const call = { from, to, data: tx.data, value: hex(value), gas: hex(gas) };
    try {
      const code = await rpc('eth_getCode', [to, state.block]);
      requireThat(isHexString(code, true) && code !== '0x', 'Reference target has no deployed code');
      await rpc('eth_call', [call, state.block]);
      estimate = uint(await rpc('eth_estimateGas', [call, state.block]));
      application = 'returned';
      if (estimate > gas) reasons.push('Application estimate exceeds gas limit');
    } catch (err) {
      if (err.code !== 3 && !/execution reverted|out of gas|intrinsic gas too low/i.test(err.message)) throw err;
      application = 'failed';
      reasons.push(err.message);
    }
  }
  requireThat((await blockAt(rpc, state.block)).hash === state.blockHash, 'Preflight block changed, retry');
  return { decision: reasons.length ? 'hold' : 'checks-passed', application, reasons,
    policyResult, applicationEstimateGas: estimate, block: state.block, blockHash: state.blockHash, role: role ?? null,
    scope: 'Local policy and application simulation. Native payer authorization and inclusion are decided by the node.' };
}

export function candidate(p, role, input, gas) {
  requireThat(Object.hasOwn(p.accounts, role), 'Expected account role A, B or C');
  return { type: '0x53', chainId: hex(CHAIN_ID), from: p.accounts[role], to: p.target, payer: p.sponsor,
    value: '0x0', data: p.app.encodeFunctionData(p.af, [uint(input)]), gas: hex(uint(gas)) };
}

export async function receipt(rpc, txHash) {
  requireThat(isHexString(txHash, 32), 'Expected a 32-byte transaction hash');
  await network(rpc);
  const [tx, r] = await Promise.all([rpc('eth_getTransactionByHash', [txHash]), rpc('eth_getTransactionReceipt', [txHash])]);
  requireThat(tx && r && r.blockHash, 'No mined transaction and receipt available for this hash');
  const b = await blockAt(rpc, r.blockNumber);
  requireThat(b.hash === tx.blockHash && b.hash === r.blockHash &&
    txHash.toLowerCase() === b.transactions[Number(uint(r.transactionIndex))]?.toLowerCase() &&
    txHash.toLowerCase() === tx.hash.toLowerCase() && txHash.toLowerCase() === r.transactionHash.toLowerCase(),
    'Transaction and canonical block do not agree');
  const sender = address(tx.from);
  const [before, after] = await Promise.all([
    rpc('eth_getBalance', [sender, hex(uint(b.number) - 1n)]), rpc('eth_getBalance', [sender, b.number]),
  ]);
  requireThat((await blockAt(rpc, b.number)).hash === b.hash, 'Receipt block changed, retry');
  return { chainId: Number(CHAIN_ID), hash: tx.hash, block: b.number, blockHash: b.hash, index: r.transactionIndex,
    type: tx.type, sender, to: tx.to, value: tx.value, declaredPayer: tx.payer ?? null, status: r.status,
    gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, receiptFeeProductWei: uint(r.gasUsed) * uint(r.effectiveGasPrice),
    senderBalanceBeforeWei: uint(before), senderBalanceAfterWei: uint(after), senderBlockDebitWei: uint(before) - uint(after),
    logs: r.logs, attribution: 'Inspect transaction-linked settlement and quota snapshots to confirm the payer.' };
}
