#!/usr/bin/env node
// Re-render every committed evidence file through the real CLI and compare it byte for byte.
//   node scripts/reproduce.js            offline, from evidence/rpc-cache.jsonl
//   node scripts/reproduce.js --live     the same commands against the RPC
//   node scripts/reproduce.js --record   live, then rewrite the cache if everything matched
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, serialize } from '../src/replay.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const CACHE = 'evidence/rpc-cache.jsonl', P = 'examples/profile.atlantic.json';
const [mode = '--offline', ...rest] = process.argv.slice(2);
if (rest.length || !['--offline', '--live', '--record'].includes(mode)) {
  console.error('Usage: node scripts/reproduce.js [--live | --record]');
  process.exit(1);
}
const tmp = mkdtempSync(join(tmpdir(), 'pharos-guard-'));
const records = new Map();

function cli(args, expectedExit = 0) {
  const part = join(tmp, 'part.jsonl');
  const flags = mode === '--offline' ? ['--replay', CACHE] : mode === '--record' ? ['--record', part] : [];
  const proc = spawnSync(process.execPath, ['cli.js', ...args, ...flags], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  if (proc.status !== expectedExit) {
    throw new Error('cli.js ' + args.join(' ') + ' exited ' + proc.status + ', expected ' + expectedExit + '\n' + proc.stderr);
  }
  if (mode === '--record') for (const [k, v] of parse(readFileSync(part, 'utf8'))) if (!records.has(k)) records.set(k, v);
  return proc.stdout;
}
const preflight = (name, exit) => ['evidence/preflight-' + name + '.json',
  () => cli(['preflight', P, 'evidence/preflight-' + name + '.call.json', '0x20b5b30'], exit)];
const proof = n => cli(['verify', P, 'evidence/manifest-' + n + '.json', '--markdown']);
const checks = [
  ['evidence/initial-01.json', () => cli(['snapshot', P, '0x20b5af4'])],
  ['evidence/initial-02.json', () => cli(['snapshot', P, '0x20b5b30'])],
  ['evidence/verification-01.json', () => cli(['verify', P, 'evidence/manifest-01.json'])],
  ['evidence/verification-02.json', () => cli(['verify', P, 'evidence/manifest-02.json'])],
  ['SUBMISSION_PROOF.md', () => proof('01') + '\n---\n\n' + proof('02')],
  preflight('a-run0', 2),
  preflight('a-run1-10gwei', 0),
  preflight('a-run1-2gwei', 0),
  // run(1) broadcast with exactly the gas limit and fee cap that check recommended.
  ['evidence/sized-run1-check.json', () => cli(['check', '--from', '0x7e06B629c117B32FD1F7ea0F937EdCA47e37b103',
    '--to', '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983', '--payer', 'ChallengeSponsor',
    '--data', '0xa444f5e9' + '1'.padStart(64, '0'), '--block', '0x20f9368'])],
  ['evidence/sized-run1-before.json', () => cli(['snapshot', P, '0x20f936b'])],
  ['evidence/sized-run1-receipt.json', () => cli(['receipt', '0x4b537581ded37de45ab19017d885c6fd95db2cc90515fe5a2038a5a2f1f88a1e'])],
  ['evidence/sized-run1-after.json', () => cli(['snapshot', P, '0x20f936c'])],
];

let failed = 0;
try {
  for (const [file, render] of checks) {
    let verdict = 'IDENTICAL', detail = '';
    try {
      if (render() !== readFileSync(join(root, file), 'utf8')) verdict = 'DIFFERENT';
    } catch (err) {
      verdict = 'FAILED';
      detail = '\n' + err.message.trim();
    }
    if (verdict !== 'IDENTICAL') failed++;
    console.log(verdict.padEnd(10) + file + detail);
  }
  if (mode === '--record' && !failed) {
    writeFileSync(join(root, CACHE), serialize(records));
    console.log('Recorded ' + records.size + ' RPC answers in ' + CACHE);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? failed + ' of ' + checks.length + ' files did not reproduce'
  : 'All ' + checks.length + ' files reproduced (' + mode.slice(2) + ')');
if (failed) process.exitCode = 1;
