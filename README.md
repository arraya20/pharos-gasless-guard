# Pharos Gasless Guard

A read-only CLI and library for developers sending native sponsored transactions (type `0x53`) on Pharos Atlantic testnet v0.19.0 (chain ID 688689, token PROS). It answers three questions:

1. **Before broadcast:** will this sponsored call be approved, will it revert, and is its gas limit sized correctly? (`preflight`)
2. **While running:** is the sponsor's vault healthy, and how many calls does each budget still cover? (`pool`)
3. **After inclusion:** who paid the fee, and which budget moved? This uses receipts, block-pinned budget reads and the sponsor's reservation log. (`verify`, `receipt`)

It uses JSON-RPC and public addresses only. It never holds keys. Signing and sending stay in your wallet or the organizer's starter kit.

**Challenge track:** Track 2, Preflight Guard, Diagnostics and Pool Monitor (SDK / CLI).

**Campaign status:** the Atlantic round is complete. Both kata manifests verify (`evidence/`, [`SUBMISSION_PROOF.md`](SUBMISSION_PROOF.md)), and [`FEE_ATTRIBUTION.md`](FEE_ATTRIBUTION.md) explains who paid each fee. The fixture under `examples/` is synthetic.

## Why this tool

ChallengeSponsor approves a call by reserving `gasLimit × maxFeePerGas` from the sender's budget inside `willPay`. The registry later settles only `gasUsed × effectiveGasPrice`. Three things follow:

- An approved call whose target reverts still spends budget, so it must be caught **before** broadcast.
- An inflated `gasLimit` spends budget the sponsor never settles. A limit below the real need runs out of gas and still spends budget.
- A declined request is still included (status `0x0`), and the **sender** pays its gas.

`preflight` addresses the first two. `verify` proves the third from on-chain evidence, without relying on shared vault deltas.

## Try it

Use Node.js 20 or later.

```sh
npm ci
npm test          # 34 offline tests
npm run demo      # preflight + verification against a synthetic ChallengeSponsor model
npm run doctor    # live: block, and bytecode of the published sponsors, ReferenceApp and SponsorRegistry
```

## Commands

```sh
node cli.js pool PROFILE [GAS MAX_FEE]                  # vault health, budgets and calls left
node cli.js candidate PROFILE ROLE INTEGER GAS [MAX_FEE] # unsigned 0x53 call description
node cli.js preflight PROFILE CALL.json                 # checks-passed or hold, with reasons
node cli.js snapshot PROFILE [BLOCK]                    # balances, nonces and budgets at one block
node cli.js receipt TX_HASH                             # receipt, fee product and sender balance delta
node cli.js verify PROFILE MANIFEST.json [--markdown]   # boundary proof
```

`MAX_FEE` is in wei, or in gwei with a suffix such as `10gwei` (the default). Exit codes: 0 success, 2 hold, warning or proof that needs review, 1 invalid input or RPC failure. Set `PHAROS_RPC_URL` to a dedicated ZAN or Alchemy endpoint for verification. The CLI never prints it. The public RPC allows 500 requests per five minutes. The client retries HTTP 429 and 503 with backoff.

### What preflight checks

| Check | Hold reason |
| --- | --- |
| Envelope type, chain, payer | `Wrong envelope type or chain`, `Unexpected payer` |
| Fee caps present, priority ≤ max | `Fee caps are required…`, `Priority fee exceeds max fee` |
| Sender budget vs upfront reservation | `No sponsor budget for this sender`, `Budget below the upfront reservation…` |
| Local policy: gas cap, zero value, target and selector, payerData, nonce | One reason each |
| Vault in SponsorRegistry: pending exit, `maxFeePerGas` above the vault cap | Rejected before inclusion, not a policy decision |
| Sponsor policy preview: ChallengeSponsor `checkPayment`, or a `willPay` call from the sender | `Sponsor policy preview: <Decision>` such as `InsufficientBudget` or `WrongSelector` |
| Application `eth_call` from the sender | `Application simulation: … (revert data 0x…)` |
| Sponsored `eth_estimateGas` with payer fields | `Gas limit below the sponsored estimate…`. A limit more than 50% above the estimate gives a warning with the recommended `ceil(estimate × 1.2)` |

Live example (Atlantic, read-only): a `run(1)` call estimates 44,564 gas sponsored, with 53,477 recommended. That reserves about 0.000535 PROS at 10 gwei. `run(0)` is held with revert data `0xaf458c07` (`ZeroInput()`) before it can spend the 0.0015 PROS it would reserve at a 150,000 limit.

## Configure a live round

```sh
mkdir -p .local evidence
cp examples/profile.atlantic.json .local/round.json   # then replace accounts.A/B/C with your own
node cli.js pool .local/round.json 53500 10gwei
```

`examples/profile.atlantic.json` is preconfigured with the published Step 2 contracts and the public A/B/C addresses used for the evidence in this repository. The `sources` field links to the verified source of each one.

| Setting | Value |
| --- | --- |
| accounts.A/B/C | Your three distinct addresses. A and B have budgets on ChallengeSponsor. C has none |
| sponsor | ChallengeSponsor `0xfa219F1493D5ee63cEbC266327E40F0A299D431B` |
| target, appMethod | ReferenceApp `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`, `run(uint256)` (selector `0xa444f5e9`) |
| registry | SponsorRegistry `0x6971878d08a820dcd2ac83a879752788ade4f6c5` |
| quotaMethod | `remainingBudgetWei(address) view returns (uint256)` |
| maxGas | `300000`, ChallengeSponsor's `maxGasLimitPerTx` |
| policyProbe | `checkPayment` for ChallengeSponsor, `willPay` for a sponsor without a preview function, or `null` |
| reservation | Event that proves approval. Defaults to `QuotaReserved(address indexed sender,uint64 indexed nonce,uint256 reservedWei,uint256 remainingWei)`. Map other names with `fields` |

TargetedSponsor `0x78e4…dA66` and FaucetSponsor `0x0873…1356` are not used for the A/B/C exercises. TargetedSponsor would sponsor C as well.

## Boundary verification

The Step 2 rules require two boundaries relevant to the work, at least one of them with on-chain evidence, plus one successful control from B that does not count as a boundary.

| Manifest case | Sender | Expected on-chain outcome |
| --- | --- | --- |
| identitySpoof | C | Run(1) with `payerData` claiming A. Declined: no reservation log, status 0x0, C pays, no budget moves |
| nonzeroValue | A | Value > 0. Declined as above, A pays, A and B budgets unchanged |
| wrongTarget | A | Other target or selector. Declined as above |
| gasOverCap | A | `gasLimit` above `maxGas`. Declined as above |
| zeroQuota | C | Plain `run(1)`. Declined, and the parent-block replay of the call succeeds |
| appRevert | A | `run(0)`. **Approved**: one `QuotaReserved` log, A's budget drops by exactly `gasLimit × maxFeePerGas`, A's balance is unchanged, status 0x0, and the parent-block replay reverts |
| directPolicy | C (or A with `"role": "A"`) | Ordinary self-paid call to `willPay` with a single-call context for the sender (the starter kit uses a call to the sponsor itself; the report labels the context). C gets no reservation. A's own budget can be reserved, and A pays the gas |
| control | B | `run(n>0)` after all boundaries. Approved, status 0x1, B's balance unchanged, B's budget drops by the reservation |

For every case the verifier checks the following:
- The receipt is in its canonical block and has a successor block.
- The sender's nonce window is isolated.
- Balances and budgets are read at the parent block and the inclusion block.
- The reservation log matches the sender, nonce, `gasLimit × maxFeePerGas` and the remaining budget.
- The A/B/C budget deltas are correct.
- The fee payer is identified. A sponsored case needs a zero sender debit. A declined or self-paid case needs a sender debit equal to `gasUsed × effectiveGasPrice`.

Cases must sit in distinct blocks. B's budget must not move before the control.

**payerData proof.** If the RPC omits `payer` or `payerData` for a 0x53 transaction, put the claimed bytes in the manifest entry (`"payerData": "0x…"`). The verifier rebuilds the signed envelope and accepts the value only if it reproduces the transaction hash (`envelope: rebuilt-hash`).

### Sending the transactions with the starter kit

The organizer's [starter kit](https://github.com/code-tsao/pharos-sponsored-tx-challenge-starter-kit) signs and sends the katas. This tool verifies the result independently.

```sh
node cli.js snapshot .local/round.json > evidence/initial.json   # initialBlock for manifest 1
# in the starter kit:  npm run challenge:01 -- --broadcast   (C spoof, A value tamper, B control)
node cli.js snapshot .local/round.json > evidence/initial-02.json  # initialBlock for manifest 2
# in the starter kit:  npm run challenge:02 -- --broadcast --fresh-control   (A direct willPay, A run(0), new B control)
```

Take the second snapshot only after kata 01 has printed its B control receipt; an earlier block makes B's budget move before kata 02's control. The kit stores the direct `willPay` hash at `aDirectWillPayStep.forensics.txHash`. Kata 01 sends its B control after its boundaries. Kata 02 would reuse that control by default, so pass `--fresh-control` and verify kata 02 with its own manifest and initial block.

```json
{
  "initialBlock": "0x…",
  "boundaries": [
    { "case": "identitySpoof", "hash": "0x…", "payerData": "0x…" },
    { "case": "nonzeroValue", "hash": "0x…" }
  ],
  "control": "0x…"
}
```

```sh
node cli.js verify .local/round.json evidence/manifest-01.json > evidence/verification-01.json
node cli.js verify .local/round.json evidence/manifest-01.json --markdown > SUBMISSION_PROOF.md
```

A reproducible preflight decision also counts as a boundary. Save the inputs and the output:

```sh
node cli.js candidate .local/round.json A 0 150000 > evidence/preflight-a-run0.call.json
node cli.js preflight .local/round.json evidence/preflight-a-run0.call.json > evidence/preflight-a-run0.json
```

## Submission checklist

- [ ] Source, README and the exact commands above.
- [x] `evidence/initial*.json` with the initial account and budget snapshots.
- [x] The public profile and the manifests.
- [x] Confirmed Atlantic hashes for the boundaries and the B control.
- [x] `evidence/verification-*.json` and `SUBMISSION_PROOF.md` with status `verified`. If a result is `needs-review`, add a manual reconciliation.
- [x] A short fee-attribution write-up based on balances, receipts and reservation logs ([`FEE_ATTRIBUTION.md`](FEE_ATTRIBUTION.md)). A shared vault delta alone does not count as attribution.
- [ ] No private keys, seed phrases, RPC credentials or `.env` files in the repository.

Submissions close Saturday, December 19, 2026, 23:59 UTC+8.

## Developer references

- [Challenge rules](https://daffy-helicona-72b.notion.site/Build-Gasless-on-Pharos-Developer-Challenge-42be6346f1e880538bc4d1da4389ca72)
- [Step 2 guide](https://gist.github.com/code-tsao/92d422995552b995c03150009f3c9249)
- [Starter kit, ChallengeSponsor and ReferenceApp source](https://github.com/code-tsao/pharos-sponsored-tx-challenge-starter-kit)
- [Atlantic network and RPC limits](https://docs.pharos.xyz/getting-started/network/atlantic-testnet)
- [Submission form](https://forms.gle/MZh3wVj4VYKg8qb36)

Report suspected protocol or contract vulnerabilities privately to code@pharos.xyz with the subject "Security". Using your own budget or confirming a documented revert deduction is expected behaviour, not a vulnerability.

## License

MIT. See [LICENSE](LICENSE).
