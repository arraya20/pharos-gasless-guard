#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseUnits } from 'ethers';
import { candidate, connect, doctor, hex, json, pool, preflight, profile, receipt, snapshot, uint } from './src/guard.js';
import { markdown, verify } from './src/evidence.js';

const help = `Pharos Gasless Guard · Atlantic Testnet

  node cli.js demo
  node cli.js doctor
  node cli.js receipt TX_HASH
  node cli.js pool PROFILE [GAS MAX_FEE]
  node cli.js candidate PROFILE ROLE INTEGER GAS [MAX_FEE]
  node cli.js preflight PROFILE TRANSACTION.json
  node cli.js snapshot PROFILE [BLOCK]
  node cli.js verify PROFILE MANIFEST.json [--markdown]

MAX_FEE is in wei, or in gwei with a suffix such as 10gwei (default 10gwei).
Set PHAROS_RPC_URL for historical state. Outputs go to stdout.
Exit 0 = checks passed, 2 = hold or incomplete proof, 1 = invalid input or RPC failure.`;
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const fee = v => v === undefined ? undefined : /^\d+(\.\d+)?gwei$/i.test(v) ? parseUnits(v.slice(0, -4), 'gwei') : uint(v);

async function main([cmd, ...args]) {
  if (cmd === '--help' || !cmd) return console.log(help);
  if (cmd === 'demo') {
    const { fixture, demoManifest } = await import('./examples/fixture.js');
    const { rpc, p } = fixture();
    const results = [];
    for (const [role, n] of [['A', 5], ['A', 0], ['C', 5]]) {
      results.push({ role, input: n, ...await preflight(rpc, p, candidate(p, role, n, 55200, 2)) });
    }
    const report = await verify(rpc, p, demoManifest);
    return console.log(json({ source: 'OFFLINE SYNTHETIC FIXTURE',
      preflight: results.map(r => ({ role: r.role, input: r.input, decision: r.decision, reasons: r.reasons,
        policyResult: r.policyResult, reservationWei: r.reservationWei, recommendedGas: r.recommendedGas })),
      fixtureProof: report.status,
      cases: report.cases.map(c => ({ kind: c.kind, approved: c.approved, reservedWei: c.reservedWei,
        senderBlockDebitWei: c.senderBlockDebitWei, payer: c.feePaidBy })) }));
  }
  const rpc = connect(process.env.PHAROS_RPC_URL);
  if (cmd === 'receipt') return console.log(json(await receipt(rpc, args[0])));
  if (cmd === 'doctor') return console.log(json(await doctor(rpc)));
  if (!['candidate', 'preflight', 'snapshot', 'verify', 'pool'].includes(cmd)) throw new Error(help);
  const [config, param, extra, gas, maxFee] = args;
  const p = profile(await read(config));
  if (cmd === 'pool') {
    const result = await pool(rpc, p, param ? { gas: param, maxFeePerGas: fee(extra ?? '10gwei') } : {});
    console.log(json(result));
    if (result.warnings.length) process.exitCode = 2;
    return;
  }
  if (cmd === 'candidate') return console.log(json(candidate(p, param, extra, gas, fee(maxFee ?? '10gwei'))));
  if (cmd === 'snapshot') return console.log(json(await snapshot(rpc, p, param ? hex(uint(param)) : 'latest')));
  if (cmd === 'preflight') {
    const result = await preflight(rpc, p, await read(param));
    console.log(json(result));
    if (result.decision === 'hold') process.exitCode = 2;
    return;
  }
  if (extra && extra !== '--markdown') throw new Error(help);
  const result = await verify(rpc, p, await read(param));
  console.log(extra ? markdown(result) : json(result));
  if (result.status !== 'verified') process.exitCode = 2;
}
main(process.argv.slice(2)).catch(err => { console.error(err.message); process.exitCode = 1; });
