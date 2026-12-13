import { Interface, concat, encodeRlp, getAddress, isHexString, keccak256, toBeHex, toQuantity, zeroPadValue, ZeroAddress } from 'ethers';

export const CHAIN_ID = 688689n;
export const RPC = 'https://atlantic.dplabs-internal.com';
// Published in the Step 2 guide and the starter kit (release v0.20.0).
export const CONTRACTS = {
  FaucetSponsor: '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356',
  TargetedSponsor: '0x78e4F60a08118F57b63f063bAC296cC38a4adA66',
  ChallengeSponsor: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
  ReferenceApp: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
  SponsorRegistry: '0x6971878d08a820dcd2ac83a879752788ade4f6c5',
};
const CTX = '(uint256 chainId,address sender,uint64 nonce,uint64 gasLimit,uint256 maxFeePerGas,uint256 maxPriorityFeePerGas,(address to,uint256 value,bytes data)[] calls,bytes payerData)';
export const policy = new Interface([
  `function willPay(${CTX} ctx) returns (bool)`,
  `function checkPayment(${CTX} ctx) view returns (uint8 decision,uint256 reserveWei,uint256 remainingWei)`,
]);
// Fixed in ChallengeSponsor at deployment (maxGasLimitPerTx).
const CHALLENGE_MAX_GAS = 300000n;
// The starter kit's fallback when a call cannot be estimated.
export const FALLBACK_GAS = 150000n;
const QUOTA_METHOD = 'remainingBudgetWei(address) view returns (uint256)';
// Index order of ChallengeSponsor.Decision.
export const DECISIONS = ['Approved', 'Paused', 'WrongChain', 'SenderMismatch', 'NotSingleCall', 'WrongTarget',
  'NonZeroValue', 'WrongSelector', 'GasLimitTooHigh', 'InsufficientBudget'];
export const registryAbi = new Interface([
  'function lockedBalanceOf(address sponsor) view returns (uint256)',
  'function maxGasPriceOf(address sponsor) view returns (uint256)',
  'function withdrawalOf(address sponsor) view returns (uint256 amount, uint256 readyBlock)',
]);
export const RESERVATION_EVENT = 'QuotaReserved(address indexed sender,uint64 indexed nonce,uint256 reservedWei,uint256 remainingWei)';
const RESERVATION_FIELDS = { sender: 'sender', nonce: 'nonce', amount: 'reservedWei', remaining: 'remainingWei' };
export const GAS_BUFFER_BPS = 12000n;
// Limits above estimate × 1.5 reserve far more budget than the sponsor settles.
export const GAS_BLOAT_BPS = 15000n;
// The sponsor reserves the full fee cap but settles near the base fee. Twice the base fee leaves room
// for it to rise; above four times, most of the reservation is fee headroom that is never settled.
export const FEE_CAP_MULTIPLE = 2n;
export const FEE_BLOAT_MULTIPLE = 4n;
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

export const buffered = estimate => (estimate * GAS_BUFFER_BPS + 9999n) / 10000n;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The public Atlantic RPC allows 500 requests per five minutes and answers 429 beyond that.
export function connect(url = RPC, { retries = 5, baseDelayMs = 1000 } = {}) {
  let id = 0;
  return async (method, params = []) => {
    const requestId = ++id;
    let response;
    for (let attempt = 0; ; attempt++) {
      response = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
        signal: AbortSignal.timeout(15000),
      });
      if (!(response.status === 429 || response.status === 503) || attempt >= retries) break;
      const after = Number(response.headers.get('retry-after'));
      await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : baseDelayMs * 2 ** attempt);
    }
    if (!response.ok) throw new Error(method + ' HTTP ' + response.status);
    const reply = await response.json();
    requireThat(reply.id === requestId && reply.jsonrpc === '2.0', method + ' invalid RPC reply');
    if (reply.error) {
      const err = new Error(method + ' ' + reply.error.message);
      err.code = reply.error.code;
      err.data = reply.error.data;
      throw err;
    }
    requireThat(Object.hasOwn(reply, 'result'), method + ' missing result');
    return reply.result;
  };
}

const isRevert = err => err.code === 3 || /execution reverted/i.test(err.message);
// TX_SPONSOR_* is the node refusing the payer, for example below the water level. That is an answer, not an outage.
export const isExecutionFailure = err => isRevert(err) || /out of gas|intrinsic gas too low|TX_SPONSOR_/i.test(err.message);

const rlpUint = v => { const n = uint(v); return n === 0n ? '0x' : toBeHex(n); };

/**
 * Hash of a native 0x53 envelope rebuilt from the RPC transaction fields plus the payer fields.
 * Field order follows the Atlantic encoding used by the starter kit. When the RPC does not expose
 * payer or payerData, a claimed value is proven only if this reproduces the transaction hash.
 */
export function envelopeHash(tx, payer, payerData) {
  const accessList = (tx.accessList ?? []).map(e => [getAddress(e.address).toLowerCase(),
    (e.storageKeys ?? []).map(k => zeroPadValue(k, 32))]);
  return keccak256(concat(['0x53', encodeRlp([rlpUint(tx.chainId), rlpUint(tx.nonce), rlpUint(tx.maxPriorityFeePerGas),
    rlpUint(tx.maxFeePerGas), rlpUint(tx.gas), getAddress(tx.to).toLowerCase(), rlpUint(tx.value), tx.input, accessList,
    getAddress(payer).toLowerCase(), payerData, rlpUint(tx.yParity ?? tx.v), rlpUint(tx.r), rlpUint(tx.s)])]));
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
  for (const [name, to] of Object.entries(CONTRACTS)) {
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
    /^uint\d+$/.test(qf.outputs[0].type), 'Budget getter must return the remaining budget in wei for an address');
  const maxGas = uint(input.maxGas);
  requireThat(maxGas > 0n, 'maxGas must be positive');
  const policyProbe = input.policyProbe ?? null;
  requireThat([null, 'willPay', 'checkPayment'].includes(policyProbe), 'policyProbe must be null, "willPay" or "checkPayment"');
  const reservation = new Interface(['event ' + (input.reservation?.event ?? RESERVATION_EVENT)]);
  const fields = { ...RESERVATION_FIELDS, ...input.reservation?.fields };
  const [rf] = reservation.fragments;
  requireThat(Object.values(fields).every(f => rf.inputs.some(i => i.name === f)), 'Reservation event lacks a mapped field');
  return { accounts, sponsor: address(input.sponsor), target: address(input.target), maxGas, quota, app, af, qf,
    registry: input.registry ? address(input.registry) : null, policyProbe, reservation: { iface: reservation, event: rf, fields } };
}

/** Balance, nonce and sponsor budget at one block. The budget is null for a sponsor without a budget getter. */
async function accountAt(rpc, p, who, block) {
  const [balance, nonce, result] = await Promise.all([
    rpc('eth_getBalance', [who, block]), rpc('eth_getTransactionCount', [who, block]),
    p.qf ? rpc('eth_call', [{ to: p.sponsor, data: p.quota.encodeFunctionData(p.qf, [who]) }, block]) : null,
  ]);
  return { address: who, balanceWei: uint(balance), nonce: uint(nonce),
    quota: p.qf ? p.quota.decodeFunctionResult(p.qf, result)[0] : null };
}

export async function snapshot(rpc, p, tag = 'latest') {
  await network(rpc);
  const b = await blockAt(rpc, tag);
  const accounts = {};
  for (const [role, who] of Object.entries(p.accounts)) accounts[role] = await accountAt(rpc, p, who, b.number);
  requireThat((await blockAt(rpc, b.number)).hash === b.hash, 'Snapshot block changed, retry');
  return { chainId: Number(CHAIN_ID), block: b.number, blockHash: b.hash, sponsor: p.sponsor, accounts };
}

/** Sponsor vault state in SponsorRegistry: what the node checks before inclusion. */
export async function vault(rpc, p, tag = 'latest') {
  requireThat(p.registry, 'Set registry in the profile to read the sponsor vault');
  const read = async (fn) => registryAbi.decodeFunctionResult(fn,
    await rpc('eth_call', [{ to: p.registry, data: registryAbi.encodeFunctionData(fn, [p.sponsor]) }, tag]));
  const [[lockedWei], [maxGasPriceWei], [pendingExitWei, exitReadyBlock]] = await Promise.all([
    read('lockedBalanceOf'), read('maxGasPriceOf'), read('withdrawalOf')]);
  return { registry: p.registry, sponsor: p.sponsor, lockedWei, maxGasPriceWei, pendingExitWei, exitReadyBlock };
}

/** Pool monitor: vault health plus each role's budget and how many calls it still covers. */
export async function pool(rpc, p, { gas, maxFeePerGas, minLockedWei = 0n } = {}) {
  const state = await snapshot(rpc, p);
  const v = await vault(rpc, p, state.block);
  const reservationWei = gas && maxFeePerGas ? uint(gas) * uint(maxFeePerGas) : null;
  const accounts = Object.fromEntries(Object.entries(state.accounts).map(([role, a]) => [role,
    { address: a.address, budgetWei: a.quota, callsLeft: reservationWei ? a.quota / reservationWei : null }]));
  const warnings = [];
  if (v.pendingExitWei > 0n) warnings.push('Sponsor exit pending: sponsored transactions are rejected before inclusion');
  if (v.lockedWei < uint(minLockedWei)) warnings.push('Locked balance below the configured watermark');
  if (maxFeePerGas && uint(maxFeePerGas) > v.maxGasPriceWei) warnings.push('maxFeePerGas above the vault gas-price cap');
  return { block: state.block, blockHash: state.blockHash, vault: v, reservationWei, accounts, warnings };
}

function context(from, nonce, gas, maxFee, prio, to, value, data, payerData) {
  return [CHAIN_ID, from, nonce, gas, maxFee, prio, [[to, value, data]], payerData];
}

/** Fee cap that covers a doubling of the base fee, within the vault cap. Null when no safe value is known. */
function recommendMaxFee(baseFee, cap) {
  if (baseFee === null || (cap !== null && cap < baseFee)) return null;
  const fee = baseFee * FEE_CAP_MULTIPLE;
  return cap !== null && fee > cap ? cap : fee;
}

const baseFeeOf = header => header.baseFeePerGas === undefined ? null : uint(header.baseFeePerGas);

/** Call object with the payer fields, which makes the node simulate willPay plus the call. */
const sponsoredCall = (p, { from, to, data, value, payerData, maxFee, prio }, gas) => ({ from, to, data, value: hex(value),
  ...(gas === null ? {} : { gas: hex(gas) }), payer: p.sponsor, payerData, maxFeePerGas: hex(maxFee), maxPriorityFeePerGas: hex(prio) });

/**
 * A budget sponsor reserves the whole gas ceiling during the estimate, so the ceiling must fit both its gas cap
 * and the sender's budget.
 */
async function estimateSponsored(rpc, p, call, budget, block) {
  const affordable = budget === null || call.maxFee === 0n ? null : budget / call.maxFee;
  const ceiling = p.maxGas !== null && affordable !== null && affordable < p.maxGas ? affordable : p.maxGas;
  return uint(await rpc('eth_estimateGas', [sponsoredCall(p, call, ceiling), block]));
}

export async function preflight(rpc, p, tx, tag = 'latest') {
  const state = await snapshot(rpc, p, tag);
  const from = address(tx.from), to = address(tx.to), payer = address(tx.payer);
  const gas = uint(tx.gas), value = uint(tx.value);
  const role = Object.keys(p.accounts).find(k => p.accounts[k] === from);
  const hasFees = tx.maxFeePerGas !== undefined && tx.maxPriorityFeePerGas !== undefined;
  const maxFee = hasFees ? uint(tx.maxFeePerGas) : null, prio = hasFees ? uint(tx.maxPriorityFeePerGas) : null;
  const reservationWei = hasFees ? gas * maxFee : null;
  const sender = role ? state.accounts[role] : await accountAt(rpc, p, from, state.block);
  const budgetWei = sender.quota;
  const reasons = [], warnings = [];
  if (uint(tx.type) !== 0x53n || uint(tx.chainId) !== CHAIN_ID) reasons.push('Wrong envelope type or chain');
  if (payer !== p.sponsor) reasons.push('Unexpected payer');
  if (!hasFees) reasons.push('Fee caps are required: the sponsor reserves gasLimit × maxFeePerGas');
  else if (maxFee < prio) reasons.push('Priority fee exceeds max fee');
  if (sender.nonce === 0n && sender.balanceWei === 0n) reasons.push('Sender account does not exist on chain yet: fund it first');
  if (budgetWei === 0n) reasons.push('No sponsor budget for this sender');
  else if (hasFees && budgetWei !== null && budgetWei < reservationWei) reasons.push('Budget below the upfront reservation gasLimit × maxFeePerGas');
  if (gas === 0n || (p.maxGas !== null && gas > p.maxGas)) reasons.push('Gas limit outside configured cap');
  if (value > sender.balanceWei) reasons.push('Sender balance below the call value: the sponsor pays gas, not value');
  if (!isHexString(tx.data, true)) reasons.push('Malformed call data');
  if (p.target && value !== 0n) reasons.push('Reference call requires zero value');
  if (p.target && (to !== p.target || !isHexString(tx.data, 36) || !tx.data.toLowerCase().startsWith(p.af.selector))) {
    reasons.push('Unexpected reference target, selector, or argument length');
  }
  const payerData = tx.payerData ?? '0x';
  if (!isHexString(payerData, true)) reasons.push('Malformed payerData');
  const nonce = tx.nonce !== undefined ? uint(tx.nonce) : sender.nonce;
  if (nonce !== sender.nonce) reasons.push('Nonce differs from snapshot');
  let vaultState = null;
  if (p.registry) {
    vaultState = await vault(rpc, p, state.block);
    if (vaultState.lockedWei === 0n) reasons.push('Sponsor has no locked balance in SponsorRegistry');
    if (vaultState.pendingExitWei > 0n) reasons.push('Sponsor exit pending: the node rejects this before inclusion');
    if (hasFees && maxFee > vaultState.maxGasPriceWei) reasons.push('maxFeePerGas above the sponsor vault cap: the node rejects this before inclusion');
  }
  // eth_gasPrice reports 10 gwei on Atlantic while blocks settle at a 1 gwei base fee, so size from the header.
  const header = await blockAt(rpc, state.block);
  const baseFeeWei = baseFeeOf(header);
  if (header.gasLimit !== undefined && gas > uint(header.gasLimit)) reasons.push('Gas limit above the block gas limit');
  const recommendedMaxFeePerGas = recommendMaxFee(baseFeeWei, vaultState?.maxGasPriceWei ?? null);
  const unsettled = budgetWei === null ? 'a sponsor that reserves gasLimit × maxFeePerGas counts it in full'
    : 'it reserves budget the sponsor never settles';
  if (hasFees && baseFeeWei !== null) {
    if (maxFee < baseFeeWei) reasons.push('maxFeePerGas below the current base fee: the transaction cannot be included');
    else if (recommendedMaxFeePerGas !== null && maxFee > baseFeeWei * FEE_BLOAT_MULTIPLE) {
      warnings.push('maxFeePerGas is ' + Number(maxFee * 10n / baseFeeWei) / 10 +
        ' times the base fee; ' + unsettled + '. Recommended: ' + recommendedMaxFeePerGas + ' wei');
    }
  }
  let policyResult = p.policyProbe ? 'skipped' : 'not-configured', policyReserveWei = null;
  if (p.policyProbe && !reasons.length) {
    const ctx = context(from, nonce, gas, maxFee, prio, to, value, tx.data, payerData);
    if (p.policyProbe === 'checkPayment') {
      const raw = await rpc('eth_call', [{ to: payer, data: policy.encodeFunctionData('checkPayment', [ctx]) }, state.block]);
      const [decision, reserveWei] = policy.decodeFunctionResult('checkPayment', raw);
      policyResult = DECISIONS[Number(decision)] ?? 'Decision' + decision;
      policyReserveWei = reserveWei;
    } else {
      try {
        // BASEFEE is 0 in an unpriced eth_call, so a sponsor that reserves at the effective price, such as
        // FaucetSponsor, would approve anything. A priced call needs a balance that covers it; willPay itself is free.
        const tip = baseFeeWei === null || maxFee - baseFeeWei > prio ? prio : maxFee - baseFeeWei;
        const price = baseFeeWei === null ? maxFee : baseFeeWei + tip;
        const cost = gas * price;
        const result = await rpc('eth_call', [{ from, to: payer, data: policy.encodeFunctionData('willPay', [ctx]), gas: hex(gas), gasPrice: hex(price), value: '0x0' },
          state.block, ...(sender.balanceWei < cost ? [{ [from]: { balance: hex(sender.balanceWei + cost) } }] : [])]);
        policyResult = result.toLowerCase() === policy.encodeFunctionResult('willPay', [true]) ? 'Approved' : 'declined';
      } catch (err) {
        if (!isRevert(err)) throw err;
        policyResult = 'reverted';
      }
    }
    if (policyResult !== 'Approved') reasons.push('Sponsor policy preview: ' + policyResult);
  }
  let estimate = null, recommendedGas = null, application = 'skipped';
  if (!reasons.length) {
    const call = { from, to, data: tx.data, value: hex(value), gas: hex(gas) };
    try {
      const code = await rpc('eth_getCode', [to, state.block]);
      requireThat(isHexString(code, true), 'Invalid code reply for the target');
      if (code === '0x' && tx.data !== '0x') {
        application = 'failed';
        reasons.push('Target has no deployed code');
      } else {
        await rpc('eth_call', [call, state.block]);
        application = 'returned';
      }
    } catch (err) {
      if (!isExecutionFailure(err)) throw err;
      application = 'failed';
      reasons.push('Application simulation: ' + err.message + (isHexString(err.data) && err.data !== '0x' ? ' (revert data ' + err.data + ')' : ''));
    }
  }
  if (!reasons.length) {
    const sponsored = { from, to, data: tx.data, value, payerData, maxFee, prio };
    let failure = 'Sponsored simulation failed: ';
    try {
      estimate = await estimateSponsored(rpc, p, sponsored, budgetWei, state.block);
      recommendedGas = buffered(estimate);
      if (gas < estimate) {
        // The estimate can exceed the real need: run(1) estimates 44,564 but succeeds from 34,266. Try the signed limit itself.
        failure = 'Gas limit too low, and the attempt can still ' + (budgetWei === null ? 'charge the sponsor: ' : 'spend budget: ');
        await rpc('eth_call', [sponsoredCall(p, sponsored, gas), state.block]);
        warnings.push('Gas limit below the sponsored estimate of ' + estimate + '; it succeeds in this simulation but leaves little margin');
      } else if (gas * 10000n > estimate * GAS_BLOAT_BPS) {
        warnings.push('Gas limit is more than 50% above the sponsored estimate; ' + unsettled + '. Recommended: ' + recommendedGas);
      }
    } catch (err) {
      if (!isExecutionFailure(err)) throw err;
      reasons.push(failure + err.message);
    }
  }
  requireThat((await blockAt(rpc, state.block)).hash === state.blockHash, 'Preflight block changed, retry');
  const recommendedReservationWei = recommendedGas !== null && recommendedMaxFeePerGas !== null
    ? recommendedGas * recommendedMaxFeePerGas : null;
  return { decision: reasons.length ? 'hold' : 'checks-passed', application, reasons, warnings, policyResult,
    policyReserveWei, budgetWei, reservationWei, sponsoredEstimateGas: estimate, recommendedGas, baseFeeWei,
    recommendedMaxFeePerGas, recommendedReservationWei, vault: vaultState,
    block: state.block, blockHash: state.blockHash, role: role ?? null,
    scope: 'Read-only simulation at one block. The decision at execution is final; another transaction can still change it.' };
}

/** What preflight needs to know about a sponsor when there is no profile: only ChallengeSponsor has a budget and checkPayment. */
export function sponsorProfile(sponsor) {
  const payer = address(sponsor);
  const challenge = payer === address(CONTRACTS.ChallengeSponsor);
  const quota = challenge ? new Interface(['function ' + QUOTA_METHOD]) : null;
  return { accounts: {}, sponsor: payer, registry: address(CONTRACTS.SponsorRegistry), target: null, af: null,
    maxGas: challenge ? CHALLENGE_MAX_GAS : null, quota, qf: quota?.fragments[0] ?? null,
    policyProbe: challenge ? 'checkPayment' : 'willPay' };
}

/**
 * Preflight for any sender, target and sponsor. Fills in a missing gas limit and fee cap, then runs the same
 * checks as `preflight`. The returned `call` holds exactly the fields that were checked.
 */
export async function check(rpc, { from, to, data = '0x', value = 0n, payer, payerData = '0x', gas, maxFeePerGas }, tag = 'latest') {
  const p = sponsorProfile(payer);
  requireThat(isHexString(data, true) && isHexString(payerData, true), 'Call data and payer data must be hex bytes');
  [from, to, value] = [address(from), address(to), uint(value)];
  await network(rpc);
  const header = await blockAt(rpc, tag), block = header.number;
  const [sender, v] = await Promise.all([accountAt(rpc, p, from, block), vault(rpc, p, block)]);
  const baseFee = baseFeeOf(header);
  // A vault cap below the base fee, or no vault at all, is for preflight to report as a hold.
  const maxFee = maxFeePerGas === undefined ? recommendMaxFee(baseFee, v.maxGasPriceWei) ?? recommendMaxFee(baseFee, null) : uint(maxFeePerGas);
  requireThat(maxFee !== null, 'No fee cap can be recommended at this block; pass --max-fee');
  let limit = gas === undefined ? null : uint(gas), unsized = false;
  if (limit === null) {
    // Without a vault balance or the value, the node refuses to simulate; preflight reports the reason.
    if (v.lockedWei > 0n && value <= sender.balanceWei) {
      try {
        limit = buffered(await estimateSponsored(rpc, p, { from, to, data, value, payerData, maxFee, prio: 0n }, sender.quota, block));
      } catch (err) {
        if (!isExecutionFailure(err)) throw err;
      }
    }
    if (limit === null) [limit, unsized] = [FALLBACK_GAS, true];
  }
  const call = { type: '0x53', chainId: hex(CHAIN_ID), from, to, payer: p.sponsor, value: hex(value), data, gas: hex(limit),
    maxFeePerGas: hex(maxFee), maxPriorityFeePerGas: '0x0', payerData, nonce: hex(sender.nonce) };
  const result = await preflight(rpc, p, call, block);
  requireThat(result.blockHash === header.hash, 'Check block changed, retry');
  if (unsized) result.warnings.push('Gas could not be estimated; ' + FALLBACK_GAS + ' is a placeholder used for this diagnosis');
  return { call, ...result };
}

export function candidate(p, role, input, gas, maxFeePerGas = 10_000_000_000n) {
  requireThat(Object.hasOwn(p.accounts, role), 'Expected account role A, B or C');
  return { type: '0x53', chainId: hex(CHAIN_ID), from: p.accounts[role], to: p.target, payer: p.sponsor,
    value: '0x0', data: p.app.encodeFunctionData(p.af, [uint(input)]), gas: hex(uint(gas)),
    maxFeePerGas: hex(uint(maxFeePerGas)), maxPriorityFeePerGas: '0x0', payerData: '0x' };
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
    type: tx.type, sender, to: tx.to, value: tx.value, declaredPayer: tx.payer ?? null, payerData: tx.payerData ?? null,
    status: r.status, gasLimit: tx.gas, maxFeePerGas: tx.maxFeePerGas ?? null,
    gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, receiptFeeProductWei: uint(r.gasUsed) * uint(r.effectiveGasPrice),
    senderBalanceBeforeWei: uint(before), senderBalanceAfterWei: uint(after), senderBlockDebitWei: uint(before) - uint(after),
    logs: r.logs, attribution: 'Use verify with a profile to link the sponsor reservation log and budget deltas.' };
}
