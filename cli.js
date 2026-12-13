#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { parseUnits } from 'ethers';
import { candidate, check, connect, CONTRACTS, doctor, hex, json, pool, preflight, profile, receipt, snapshot, uint } from './src/guard.js';
import { markdown, verify } from './src/evidence.js';
import { parse, recorder, replayer, serialize } from './src/replay.js';

const help = `Pharos Gasless Guard · Atlantic Testnet

  node cli.js demo
  node cli.js doctor
  node cli.js receipt TX_HASH
  node cli.js check --from ADDR --to ADDR --payer SPONSOR [--data 0x…] [--value WEI]
                    [--gas N] [--max-fee MAX_FEE] [--payer-data 0x…] [--block N]
  node cli.js pool PROFILE [GAS MAX_FEE]
  node cli.js candidate PROFILE ROLE INTEGER GAS [MAX_FEE]
  node cli.js preflight PROFILE TRANSACTION.json [BLOCK]
  node cli.js snapshot PROFILE [BLOCK]
  node cli.js verify PROFILE MANIFEST.json [--markdown]

SPONSOR is an address, TargetedSponsor, FaucetSponsor or ChallengeSponsor.

Add --record FILE to save every RPC answer of a run, or --replay FILE to answer
only from such a file, with no network.

MAX_FEE is in wei, or in gwei with a suffix such as 10gwei. candidate defaults to
10gwei, check to its own recommendation.
Set PHAROS_RPC_URL for historical state. Outputs go to stdout.
Exit 0 = checks passed, 2 = hold or incomplete proof, 1 = invalid input or RPC failure.`;
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const fee = v => v === undefined ? undefined : /^\d+(\.\d+)?gwei$/i.test(v) ? parseUnits(v.slice(0, -4), 'gwei') : uint(v);

/** Remove `name VALUE` from args and return VALUE. */
function option(args, name) {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const [, value] = args.splice(i, 2);
  if (!value || value.startsWith('--')) throw new Error(name + ' needs a file');
  return value;
}

const CHECK_OPTIONS = ['from', 'to', 'payer', 'data', 'value', 'gas', 'max-fee', 'payer-data', 'block'];
function checkOptions(args) {
  const { values: v } = parseArgs({ args, strict: true, allowPositionals: false,
    options: Object.fromEntries(CHECK_OPTIONS.map(name => [name, { type: 'string' }])) });
  for (const name of ['from', 'to', 'payer']) if (v[name] === undefined) throw new Error('Missing --' + name);
  return [{ from: v.from, to: v.to, payer: CONTRACTS[v.payer] ?? v.payer, data: v.data, value: v.value, gas: v.gas,
    maxFeePerGas: fee(v['max-fee']), payerData: v['payer-data'] }, v.block === undefined ? 'latest' : hex(uint(v.block))];
}

async function main(argv) {
  const recordTo = option(argv, '--record'), replayFrom = option(argv, '--replay');
  if (recordTo && replayFrom) throw new Error('Use either --record or --replay, not both');
  if (replayFrom) return run(argv, replayer(parse(await readFile(replayFrom, 'utf8'))));
  if (!recordTo) return run(argv, connect(process.env.PHAROS_RPC_URL));
  const { rpc, records } = recorder(connect(process.env.PHAROS_RPC_URL));
  await run(argv, rpc);
  await writeFile(recordTo, serialize(records));
}

async function run([cmd, ...args], rpc) {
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
  if (cmd === 'receipt') return console.log(json(await receipt(rpc, args[0])));
  if (cmd === 'doctor') return console.log(json(await doctor(rpc)));
  if (cmd === 'check') {
    const result = await check(rpc, ...checkOptions(args));
    console.log(json(result));
    if (result.decision === 'hold') process.exitCode = 2;
    return;
  }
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
    const result = await preflight(rpc, p, await read(param), extra ? hex(uint(extra)) : 'latest');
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
