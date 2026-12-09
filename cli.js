#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { candidate, connect, doctor, hex, json, preflight, profile, receipt, snapshot, uint } from './src/guard.js';
import { markdown, verify } from './src/evidence.js';

const help = `Pharos Gasless Guard · Atlantic Testnet

  node cli.js demo
  node cli.js doctor
  node cli.js receipt TX_HASH
  node cli.js candidate PROFILE ROLE INTEGER GAS
  node cli.js preflight PROFILE TRANSACTION.json
  node cli.js snapshot PROFILE [BLOCK]
  node cli.js verify PROFILE MANIFEST.json [--markdown]

Set PHAROS_RPC_URL for historical state. Outputs go to stdout.
Exit 0 = checks passed, 2 = hold or incomplete proof, 1 = invalid input or RPC failure.`;
const read = async path => JSON.parse(await readFile(path, 'utf8'));

async function main([cmd, ...args]) {
  if (cmd === '--help' || !cmd) return console.log(help);
  if (cmd === 'demo') {
    const { fixture, demoManifest } = await import('./examples/fixture.js');
    const { rpc, p } = fixture();
    const results = [];
    for (const [role, n] of [['A', 5], ['A', 0], ['C', 5]]) {
      results.push({ role, input: n, ...await preflight(rpc, p, candidate(p, role, n, p.maxGas)) });
    }
    const report = await verify(rpc, p, demoManifest);
    return console.log(json({ source: 'OFFLINE SYNTHETIC FIXTURE', preflight: results, fixtureProof: report.status,
      cases: report.cases.map(c => ({ kind: c.kind, senderBlockDebitWei: c.senderBlockDebitWei,
        payer: c.feePaidBy, settlementWei: c.settlement.records.map(e => e.amountWei) })) }));
  }
  const rpc = connect(process.env.PHAROS_RPC_URL);
  if (cmd === 'receipt') return console.log(json(await receipt(rpc, args[0])));
  if (cmd === 'doctor') return console.log(json(await doctor(rpc)));
  if (!['candidate', 'preflight', 'snapshot', 'verify'].includes(cmd)) throw new Error(help);
  const [config, param, extra, gas] = args;
  const p = profile(await read(config));
  if (cmd === 'candidate') return console.log(json(candidate(p, param, extra, gas)));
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
