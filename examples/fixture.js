import { Interface, toBeHex, zeroPadValue } from 'ethers';
import { readFileSync } from 'node:fs';
import { CHAIN_ID, hex, profile } from '../src/guard.js';

export const demoProfile = JSON.parse(readFileSync(new URL('./profile.demo.json', import.meta.url)));
export const h = n => zeroPadValue(toBeHex(n), 32);
export const demoManifest = { initialBlock: 99, appRevert: h(1), zeroQuota: h(2), control: h(3), secondCase: 'zeroQuota' };

// Synthetic chain: appRevert (A) at 100, zeroQuota (C) at 101, B control at 104.
// Blocks 102 and 103 are free for extra boundary cases added with addTx.
export function fixture() {
  const p = profile(demoProfile);
  const { A, B, C } = p.accounts;
  const event = new Interface(['event ' + p.settlement.event]);
  const calldata = n => p.app.encodeFunctionData(p.af, [n]);
  const fee = 0x24n * 0x2n;
  const transactions = [], receipts = [], meta = new Map();
  function addTx({ id, from, block, to = p.target, input = calldata(1), value = '0x0', gas = '0x30d40',
    status = '0x0', sponsored = false, payerData, nonce = '0x1' }) {
    const t = { hash: h(id), from, to, value, input, payer: p.sponsor, gas, nonce, blockHash: h(block),
      blockNumber: hex(block), transactionIndex: '0x0', type: '0x53' };
    if (payerData !== undefined) t.payerData = payerData;
    const logs = sponsored ? [{ address: p.settlement.emitter, blockHash: t.blockHash, transactionHash: t.hash,
      logIndex: '0x0', ...event.encodeEventLog(event.fragments[0], [p.sponsor, fee]) }] : [];
    const r = { transactionHash: t.hash, status, type: t.type, from, to, blockNumber: t.blockNumber,
      blockHash: t.blockHash, transactionIndex: '0x0', gasUsed: '0x24', effectiveGasPrice: '0x2', logs };
    transactions.push(t); receipts.push(r);
    meta.set(t.hash, { sponsored, debit: sponsored ? 0n : fee + (status === '0x1' ? BigInt(value) : 0n) });
    return { tx: t, receipt: r };
  }
  addTx({ id: 1, from: A, block: 100, input: calldata(0), sponsored: true });
  addTx({ id: 2, from: C, block: 101 });
  addTx({ id: 3, from: B, block: 104, status: '0x1', sponsored: true });
  const upTo = (who, n) => transactions.filter(t => t.from === who && Number(t.blockNumber) <= n);
  async function rpc(method, args = []) {
    const [first, tag] = args;
    const n = Number(tag);
    switch (method) {
      case 'eth_chainId': return hex(CHAIN_ID);
      case 'eth_getBlockByNumber': {
        const height = first === 'latest' ? 105 : Number(first);
        return { number: hex(height), hash: h(height), parentHash: h(height - 1),
          transactions: transactions.filter(t => Number(t.blockNumber) === height).map(t => t.hash) };
      }
      case 'eth_getCode': return '0x6000';
      case 'eth_getTransactionByHash': return transactions.find(t => t.hash === first) ?? null;
      case 'eth_getTransactionReceipt': return receipts.find(r => r.transactionHash === first) ?? null;
      case 'eth_getBalance': return hex(1000n - upTo(first, n).reduce((s, t) => s + meta.get(t.hash).debit, 0n));
      case 'eth_getTransactionCount': return hex(1 + upTo(first, n).length);
      case 'eth_estimateGas': return hex(46000);
      case 'eth_call': {
        if (first.to === p.sponsor) {
          const [who] = p.quota.decodeFunctionData(p.qf, first.data);
          const used = upTo(who, n).filter(t => meta.get(t.hash).sponsored).length;
          return p.quota.encodeFunctionResult(p.qf, [who === C ? 0 : 3 - used]);
        }
        if (first.data === calldata(0)) throw Object.assign(new Error('execution reverted: positive integer required'), { code: 3 });
        return '0x';
      }
      default: throw new Error('Unknown fixture method ' + method);
    }
  }
  return { rpc, transactions, receipts, p, addTx, calldata };
}
