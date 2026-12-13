import { toBeHex, zeroPadValue } from 'ethers';
import { readFileSync } from 'node:fs';
import { CHAIN_ID, DECISIONS, hex, policy, profile, registryAbi } from '../src/guard.js';

export const demoProfile = JSON.parse(readFileSync(new URL('./profile.demo.json', import.meta.url)));
export const h = n => zeroPadValue(toBeHex(n), 32);
export const demoManifest = {
  initialBlock: 99,
  boundaries: [{ case: 'appRevert', hash: h(1) }, { case: 'zeroQuota', hash: h(2) }],
  control: h(3),
};
export const BUDGETS = { A: 300000n, B: 200000n, C: 0n };

// Synthetic chain modelled on ChallengeSponsor: approval reserves gasLimit × maxFeePerGas from the
// sender's budget and logs QuotaReserved; a decline is included with status 0x0 and the sender pays.
// appRevert (A) at block 100, zeroQuota (C) at 101, B control at 104. Blocks 102 and 103 are free.
export function fixture(overrides = {}) {
  const p = profile({ ...demoProfile, ...overrides });
  const { A, B, C } = p.accounts;
  const initial = { [A]: BUDGETS.A, [B]: BUDGETS.B, [C]: BUDGETS.C };
  const calldata = n => p.app.encodeFunctionData(p.af, [n]);
  const fee = 0x24n * 0x2n;
  const transactions = [], receipts = [], meta = new Map();
  const upTo = (who, n) => transactions.filter(t => t.from === who && Number(t.blockNumber) <= n);
  const budget = (who, n) => (initial[who] ?? 0n) - upTo(who, n).reduce((s, t) => s + meta.get(t.hash).reserved, 0n);
  function addTx({ id, hash, extra = {}, from, block, to = p.target, input = calldata(1), value = '0x0', gas = '0xc350',
    maxFeePerGas = '0x2', status = '0x0', approved = false, payerData, nonce = '0x1', type = '0x53', payer = p.sponsor }) {
    const t = { hash: hash ?? h(id), ...extra, from, to, value, input, gas, maxFeePerGas, maxPriorityFeePerGas: '0x0', nonce,
      blockHash: h(block), blockNumber: hex(block), transactionIndex: '0x0', type };
    if (payer) t.payer = payer;
    if (payerData !== undefined) t.payerData = payerData;
    const reserved = approved ? BigInt(gas) * BigInt(maxFeePerGas) : 0n;
    const logs = [];
    if (approved) {
      const { iface, event } = p.reservation;
      logs.push({ address: p.sponsor, blockHash: t.blockHash, transactionHash: t.hash, logIndex: '0x0',
        ...iface.encodeEventLog(event, [from, BigInt(nonce), reserved, budget(from, block) - reserved]) });
    }
    const r = { transactionHash: t.hash, status, type, from, to, blockNumber: t.blockNumber,
      blockHash: t.blockHash, transactionIndex: '0x0', gasUsed: '0x24', effectiveGasPrice: '0x2', logs };
    transactions.push(t); receipts.push(r);
    meta.set(t.hash, { reserved, debit: approved && type === '0x53' ? 0n : fee });
    return { tx: t, receipt: r };
  }
  addTx({ id: 1, from: A, block: 100, input: calldata(0), approved: true });
  addTx({ id: 2, from: C, block: 101 });
  addTx({ id: 3, from: B, block: 104, status: '0x1', approved: true });
  function decide(ctx, n) {
    const [call] = ctx.calls;
    const reserve = ctx.gasLimit * ctx.maxFeePerGas;
    const available = budget(ctx.sender, n);
    const reason = call.to !== p.target ? 'WrongTarget' : call.value !== 0n ? 'NonZeroValue'
      : !call.data.startsWith(p.af.selector) ? 'WrongSelector' : ctx.gasLimit > p.maxGas ? 'GasLimitTooHigh'
      : available === 0n || available < reserve ? 'InsufficientBudget' : 'Approved';
    return [DECISIONS.indexOf(reason), reserve, available];
  }
  async function rpc(method, args = []) {
    const [first, tag] = args;
    const n = tag === 'latest' || tag === undefined ? 105 : Number(tag);
    switch (method) {
      case 'eth_chainId': return hex(CHAIN_ID);
      case 'eth_getBlockByNumber': {
        const height = first === 'latest' ? 105 : Number(first);
        return { number: hex(height), hash: h(height), parentHash: h(height - 1), baseFeePerGas: '0x2', gasLimit: hex(30000000),
          transactions: transactions.filter(t => Number(t.blockNumber) === height).map(t => t.hash) };
      }
      case 'eth_getCode': return '0x6000';
      case 'eth_getTransactionByHash': return transactions.find(t => t.hash === first) ?? null;
      case 'eth_getTransactionReceipt': return receipts.find(r => r.transactionHash === first) ?? null;
      case 'eth_getBalance': return hex(1000000n - upTo(first, n).reduce((s, t) => s + meta.get(t.hash).debit, 0n));
      case 'eth_getTransactionCount': return hex(1 + upTo(first, n).length);
      case 'eth_estimateGas': {
        if (first.data === calldata(0)) throw Object.assign(new Error('execution reverted'), { code: 3 });
        if (!first.payer) return hex(29000);
        const ctx = { sender: first.from, gasLimit: 46000n, maxFeePerGas: BigInt(first.maxFeePerGas),
          calls: [{ to: first.to, value: BigInt(first.value), data: first.data }] };
        if (decide(ctx, n)[0] !== 0) throw Object.assign(new Error('execution reverted'), { code: 3 });
        return hex(46000);
      }
      case 'eth_call': {
        if (first.to === p.registry) {
          const fn = registryAbi.parseTransaction({ data: first.data }).name;
          const out = { lockedBalanceOf: [1000000], maxGasPriceOf: [10], withdrawalOf: [0, 0] }[fn];
          return registryAbi.encodeFunctionResult(fn, out);
        }
        if (first.to === p.sponsor) {
          if (first.data.startsWith(p.qf.selector)) {
            const [who] = p.quota.decodeFunctionData(p.qf, first.data);
            return p.quota.encodeFunctionResult(p.qf, [budget(who, n)]);
          }
          const parsed = policy.parseTransaction({ data: first.data });
          const [d] = decide(parsed.args[0], n);
          if (parsed.name === 'checkPayment') return policy.encodeFunctionResult('checkPayment', decide(parsed.args[0], n));
          return policy.encodeFunctionResult('willPay', [d === 0]);
        }
        // As on Atlantic, the estimate (46000) is higher than the smallest limit that works.
        if (first.payer && BigInt(first.gas) < 42000n) throw Object.assign(new Error('The execution has run out of gas.'), { code: -32015 });
        if (first.data === calldata(0)) throw Object.assign(new Error('execution reverted: ZeroInput()'), { code: 3 });
        return '0x';
      }
      default: throw new Error('Unknown fixture method ' + method);
    }
  }
  return { rpc, transactions, receipts, p, addTx, calldata };
}
