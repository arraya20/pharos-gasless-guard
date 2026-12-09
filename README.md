# Pharos Gasless Guard

A read-only CLI for developers using native sponsored transactions on Pharos Atlantic (chain ID 688689). It checks a proposed reference-app call against the sponsor's remaining quota and configured gas cap, simulates the call, and verifies fee evidence from confirmed transactions. It uses JSON-RPC and public addresses. Signing stays in the campaign Quickstart or your wallet.

**Challenge track:** Track 2, Preflight Guard and Diagnostics (SDK / CLI).

**Campaign status:** the challenge A/B/C accounts are allocated and pre-activated. The offline examples and tests run now. The confirmed Atlantic receipts, initial snapshot and `SUBMISSION_PROOF.md` will be added after the live round. The example profile, event ABI, balances and hashes in the fixture are synthetic.

### How this maps to the challenge requirements

| Requirement | Where |
| --- | --- |
| Detect revert-prone or wrongly gas-sized 0x53 calls before broadcast | `preflight`: envelope type, chain, payer, quota, gas cap, zero value, target and selector, nonce, fee caps, optional eight-field `willPay` probe, then an application `eth_call` and `eth_estimateGas` |
| Identify which account paid each fee | `receipt` and `verify`: canonical block check, sender balance at the parent and inclusion blocks, receipt fee product and transaction-linked settlement records |
| Boundary verification script | `verify`, with `--markdown` for the proof file |
| Category A, identity and call isolation | Optional `isolation` cases in the manifest: `identitySpoof`, `wrongTarget`, `nonzeroValue` and `gasOverCap` |
| Category B, fee attribution and quota accounting | `appRevert`, plus `zeroQuota` or `directPolicy` |
| Account B control transaction | `control`, which must come after every boundary case |
| Initial account and quota snapshots | `snapshot` |

## Try it

Use Node.js 20 or later. Run these commands from this directory.

```sh
npm ci
npm test
npm run demo
npm run doctor
```

The offline demo runs the same preflight and verification functions used by the CLI. It returns `checks-passed` for A with a positive integer, `hold` for A with zero, and `hold` for C with zero quota. The online doctor prints the Atlantic block number, canonical hash and bytecode sizes for the published warmup and challenge sponsors.

For warmup, follow the organizer's Quickstart to check activation and make the two calls. Once a transaction is mined, inspect it without a profile:

```sh
node cli.js receipt "$WARMUP_TX_HASH"
```

This reports the envelope type, receipt status, gas, sender balances at the parent and inclusion blocks, and raw logs. A pre-inclusion RPC rejection has no receipt. The nonce in a snapshot is an observation, not an activation-status oracle.

## Configure a live round

Use an Atlantic endpoint with historical state and block-tagged eth_call and eth_estimateGas. The public RPC allows 500 requests per five minutes. The campaign recommends a dedicated ZAN or Alchemy endpoint for verification. Set `PHAROS_RPC_URL` in your shell when using one. The CLI never prints the URL.

```sh
mkdir -p .local evidence
cp examples/profile.demo.json .local/round.json
cp examples/manifest.template.json .local/manifest.json
```

Replace all sample values in `.local/round.json` using the organizer's pack, Quickstart or the ABI of your own designated test deployment. Record the source of each contract and event definition alongside the public submission profile.

| Setting | Value required |
| --- | --- |
| accounts.A/B/C | Three distinct public addresses. A and B have separate fixed quotas, C has zero. |
| sponsor | Base-round TargetedSponsor: `0x78e4F60a08118F57b63f063bAC296cC38a4adA66`. The permissionless warmup FaucetSponsor is `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356`. The TargetedSponsor is an EIP-1967 proxy. At block `0x20ab566` its implementation slot pointed to `0x1c3eefb9ee179c385995600a75c0c33ed50ffdc7`, so take the quota getter ABI from that implementation or from the Quickstart. |
| target, appMethod | Deployed reference app address and actual function signature taking one uint256. |
| quotaMethod | Sponsor getter taking an address and returning its remaining slots as one unsigned integer. If the deployment uses another layout, adapt the quota reader before claiming verification. |
| maxGas | Per-call gas limit allowed by this policy, in gas units. |
| policyProbe | Optional Boolean. Enable only if the deployment supports the eight-field willPay tuple in the linked proposal and permits the sender-context eth_call. |
| settlement | Set to null until the organizer confirms the settlement source. For a transaction-scoped event, give the authoritative emitter, event ABI and payer/amount field names. For a separate record emitted in the same block that contains the original transaction hash, also set hashField. Amounts are in wei. |

## Preflight and initial snapshot

```sh
node cli.js snapshot .local/round.json > evidence/initial.json
node cli.js candidate .local/round.json A 1 150000 > .local/call.json
node cli.js preflight .local/round.json .local/call.json
```

The gas value above is illustrative. Use a limit from the actual round. The candidate is an unsigned reference-call description. For the optional policy simulation set the intended nonce, maxFeePerGas, maxPriorityFeePerGas and payerData in this file. The simulation constructs the PaymentContext from those fields and the call. Node fees, native activation and registry funding are evaluated by the chain. Independent simulations of willPay and the body cannot reproduce the full execution of a sponsored envelope. Re-run preflight if state changes.

Exit codes: 0 when the command succeeds, 2 when the guard holds a candidate or the evidence needs review, and 1 on invalid input, unavailable historical data, an unmined hash or inconsistent RPC data.

## Capture the required boundaries

Record the block from `evidence/initial.json` as `initialBlock` in the manifest before using any base quota. Use your assigned accounts with the official sender tool. Keep cases in separate blocks and avoid other transactions on those accounts during the observations. This lets the verifier compare parent-block and inclusion-block quotas. Base quotas are fixed for the round.

| Manifest case | On-chain observation |
| --- | --- |
| appRevert | A sends a sponsored zero-value call with argument 0. Confirm the application revert, one A slot used, unchanged B quota, and positive sponsor settlement. This controlled measurement intentionally exercises a case the guard would hold. |
| zeroQuota | C, using its own identity and zero quota, requests a normal positive reference call. If included and charged to C, collect that receipt. A and B quotas should be unchanged. |
| control | After all boundary cases, B sends a sponsored positive call. Confirm success, one B slot used, unchanged sender balance and sponsor settlement. |

### Optional category A isolation cases

Each entry in the manifest's `isolation` list, such as `{ "case": "gasOverCap", "hash": "0x…" }`, is an included 0x53 request that names the challenge sponsor and contains exactly one policy violation. The verifier checks that the violation is in the confirmed envelope. It also checks that no A/B quota slot was used in that block, that the sender paid the receipt fee, and that the request came before the B control. The receipt status is reported but not asserted, because a rejection may be included as either outcome.

| Case | Sender | Violation in the envelope |
| --- | --- | --- |
| identitySpoof | C | Non-empty `payerData` claiming A's identity. The RPC must expose `payerData`. |
| wrongTarget | A | Different target contract or function selector. |
| nonzeroValue | A | Nonzero call value. If the call succeeds, the expected sender debit includes that value. |
| gasOverCap | A | Gas limit above `maxGas`. |

A request refused before inclusion has no receipt, so it cannot be an isolation case. Keep its RPC error as a diagnostic. Use only the accounts assigned to you. Each included rejection costs the sender a little diagnostic gas.

If C's request is refused before inclusion, retain the RPC error as a diagnostic. For a second confirmed accounting boundary, the verifier also accepts the campaign's self-paid direct willPay diagnostic by C using its own address, the designated reference app and empty payerData. Use this with a compatible sponsor ABI and the organizer's instructions. Put the ordinary transaction hash under `directPolicy` and set `secondCase` to `directPolicy`. The verifier checks the outer receipt succeeded, C paid, and the legitimate quotas stayed intact. A successful ordinary receipt alone says nothing about the policy function's returned Boolean.

## Produce the submission proof

Populate the manifest with your confirmed Atlantic transaction hashes. Each needs a canonical inclusion block and at least one successor block.

```sh
node cli.js verify .local/round.json .local/manifest.json > evidence/verification.json
node cli.js verify .local/round.json .local/manifest.json --markdown > SUBMISSION_PROOF.md
```

A reviewer can replay those commands using the **public** round profile, manifest and an archive-capable Atlantic endpoint. Publish the public profile, manifest, initial snapshot and evidence with the reviewed commit. Keep credentials out of those files. For a fresh run, use the newly assigned addresses, a new initial block and new hashes.

The report checks the receipt against the block's transaction list, reconciles sender balance and nonce with the block window, checks the A/B/C quota deltas and links settlement evidence to the transaction. It reports the receipt fee product in wei. Conflicting amounts, missing transaction-linked sponsor settlement, overlapping sender activity or a changed B quota require review. A shared vault delta or the payer named in the envelope alone cannot establish fee attribution. If the network publishes only aggregated settlement or uses a different settlement format, include its official records and a manual reconciliation. The CLI keeps that case unresolved.

## Submission checklist

- [ ] Reusable source, README and the exact commands above.
- [ ] `evidence/initial.json` with the initial account and quota snapshot.
- [ ] Public `round.json` and `manifest.json`, with the source of each contract and event definition.
- [ ] Confirmed Atlantic hashes for at least two boundary cases and the B control.
- [ ] `evidence/verification.json` and `SUBMISSION_PROOF.md` with status `verified`. If the status is `needs-review`, add a manual reconciliation.
- [ ] A short fee-attribution write-up based on balances, receipts and settlement records. A shared vault delta alone does not count as attribution.
- [ ] No private keys, seed phrases, RPC credentials or `.env` files in the repository.

## Developer references

- [Challenge rules and submission requirements](https://daffy-helicona-72b.notion.site/Build-Gasless-on-Pharos-Developer-Challenge-42be6346f1e880538bc4d1da4389ca72)
- [Atlantic network and RPC limits](https://docs.pharos.xyz/getting-started/network/atlantic-testnet)
- [Pharos sponsored transaction proposal and PaymentContext ABI](https://github.com/PharosNetwork/pharos-proposal/blob/64682a4369f17d061ebabb3bc8e3eddc4a39bb46/proposals/sponsored_transaction.md)
- [Submission form](https://forms.gle/MZh3wVj4VYKg8qb36)

The protocol proposal describes an authorization failure with no canonical receipt. The campaign also describes a possible included rejection that charges the sender. Record the observed outcome on the challenge deployment and keep pre-inclusion errors separate from on-chain evidence.
