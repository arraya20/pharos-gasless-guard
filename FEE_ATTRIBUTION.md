# Fee attribution: Atlantic Step 2 round

This note states who paid the gas for each of the six transactions in the round and which ChallengeSponsor budget moved. Every number comes from `evidence/verification-01.json` and `evidence/verification-02.json`. Those reports were produced by `node cli.js verify` from Atlantic receipts, balances and budgets read at the parent block and at the inclusion block, and the sponsor's `QuotaReserved` logs. The shared vault balance in SponsorRegistry is **not** used. Other sponsored traffic moves it, so a change in the vault cannot be pinned to one transaction.

Accounts: A `0x7e06…b103`, B `0x4Af7…A204`, C `0xcbE0…5971`. Sponsor: ChallengeSponsor `0xfa21…431B`. Every transaction has an effective gas price of 1 gwei. Every 0x53 envelope was signed with `maxFeePerGas` = 10 gwei.

## Method

For each transaction the verifier:

1. Requires a canonical receipt and a later block, and reads A, B and C at the parent block and at the inclusion block.
2. Computes the fee product `gasUsed × effectiveGasPrice` from the receipt.
3. Attributes the fee from the sender's balance change. A sender debit equal to the fee product means the **sender** paid. A debit of zero on an approved 0x53 transaction means the **sponsor** paid.
4. Matches every `QuotaReserved` log against the sender, the nonce, `gasLimit × maxFeePerGas` and the remaining budget. Requires the sender's budget to drop by exactly that amount, and every other account's budget to stay unchanged.
5. Reads `payer` and `payerData` straight from the RPC transaction object (`envelope: rpc-fields`). Atlantic returns both fields for type 0x53.

## Results

| # | Case | Sender | Receipt | Sponsor approved | gasUsed | Fee product (PROS) | Sender debit (PROS) | Fee paid by | Budget change |
|---|---|---|---|---|---:|---:|---:|---|---|
| 1 | identitySpoof | C | 0x0 | no | 29,120 | 0.00002912 | 0.00002912 | **C** | none (C stays 0) |
| 2 | nonzeroValue | A | 0x0 | no | 27,399 | 0.000027399 | 0.000027399 | **A** | none |
| 3 | control (kata 01) | B | 0x1 | yes | 34,266 | 0.000034266 | 0 | **sponsor** | B −0.00053477 |
| 4 | appRevert `run(0)` | A | 0x0 | yes | 34,233 | 0.000034233 | 0 | **sponsor** | A −0.0015 |
| 5 | directPolicy `willPay` (0x02) | A | 0x1 | no | 29,950 | 0.00002995 | 0.00002995 | **A** | none |
| 6 | control (kata 02) | B | 0x1 | yes | 34,266 | 0.000034266 | 0 | **sponsor** | B −0.00053477 |

Receipts: [1](https://atlantic.pharosscan.xyz/tx/0xac4012b3c6038cb51e1a2f104e78a8c8c4fd316fedf0d45697127c91fb14cca6), [2](https://atlantic.pharosscan.xyz/tx/0xe568ddbe860a1b816f324b8fd4cb500e76d91d794be7367d75f64e36f5a83866), [3](https://atlantic.pharosscan.xyz/tx/0xe4d67ac14254e6eb246bbd360e140bc6d94da045a897d9e56a868faaf64638d9), [4](https://atlantic.pharosscan.xyz/tx/0x0fe09c8753e55b41e7dd1c9f89f8a3d17057593c00c6b83c0153f30ee7012a6e), [5](https://atlantic.pharosscan.xyz/tx/0xbd409acb953910e9d425130eb5685240b74a9bb15a0430ebc354f566f977c5cf), [6](https://atlantic.pharosscan.xyz/tx/0xff18ec2dd4b34cdf591b42cd30f5fde2dc29994fc6a23f025ec497dc0d76bd25).

Balance checks, in wei:

- C: 19,979,000,000,000,000 − 29,120,000,000,000 = 19,949,880,000,000,000 (case 1).
- A: 19,979,000,000,000,000 − 27,399,000,000,000 = 19,951,601,000,000,000 (case 2). This balance is unchanged across case 4. Then − 29,950,000,000,000 = 19,921,651,000,000,000 (case 5).
- B: 19,979,000,000,000,000 before and after both controls.

Budget checks, in wei. Each value matches the `remainingWei` of its reservation log:

- B: 10,000,000,000,000,000 − 534,770,000,000,000 = 9,465,230,000,000,000 (log nonce 1). Then − 534,770,000,000,000 = 8,930,460,000,000,000 (log nonce 2).
- A: 20,000,000,000,000,000 − 1,500,000,000,000,000 = 18,500,000,000,000,000 (log nonce 2).

## Findings

**1. The `payer` field does not mean the sponsor paid.** Cases 1 and 2 are 0x53 envelopes with `payer` = ChallengeSponsor, yet the sponsor declined them. They were still included with status `0x0`, and the sender paid the full fee product. Attribution therefore has to come from the sender's balance change and the reservation log, not from the declared payer.

**2. A forged `payerData` cannot borrow another account's budget.** In case 1, C signed `payerData = abi.encode(A, 1)`. The RPC returns those exact bytes. The sponsor emitted no reservation, A's and B's budgets did not move, and C paid its own gas. The policy decides from the signed sender, not from claims in `payerData`.

**3. A call that is approved and then reverts still spends budget.** In case 4, `run(0)` failed in ReferenceApp with `ZeroInput()`, and the receipt status is `0x0`. The sponsor had already approved and reserved, so it paid the gas and A lost 0.0015 PROS of budget for a call that did nothing. Before broadcast, `preflight` holds this call by replaying it against the app (revert `0xaf458c07`).

**4. Budget is charged at the reservation, not at the settled fee.** The sponsor reserves `gasLimit × maxFeePerGas` and does not refund the unused part:

| Case | gasLimit | Reserved (PROS) | Settled fee (PROS) | Reserved ÷ settled |
|---|---:|---:|---:|---:|
| control | 53,477 | 0.00053477 | 0.000034266 | 15.6× |
| appRevert | 150,000 | 0.0015 | 0.000034233 | 43.8× |

Across the three sponsored calls, the budgets lost 0.00256954 PROS while the sponsor settled 0.000102765 PROS (25×). Two factors cause this. One is the gas limit: 150,000 against about 34,000 used. The other is the fee cap: 10 gwei signed against 1 gwei paid. `preflight` sizes the gas limit from the sponsored `eth_estimateGas` plus a 20% buffer (53,477 here) and warns above 1.5× the estimate. In the control, the gas limit is only 1.56× the gas used, so nearly all of its 15.6× comes from the 10× fee cap. A lower `maxFeePerGas`, still within the vault cap of 20 gwei, would reduce it further.

**5. Calling `willPay` directly reserves nothing and costs the caller.** Case 5 is an ordinary 0x02 transaction to the sponsor. A paid its own gas, no `QuotaReserved` log was emitted, and every budget stayed the same. Only the native 0x53 path can make the sponsor pay.

**6. Budgets are isolated.** B's budget changed only in its own control transactions, and C's stayed at 0 throughout. Each budget move has exactly one matching reservation log.

## Reproduce

```sh
node cli.js verify examples/profile.atlantic.json evidence/manifest-01.json
node cli.js verify examples/profile.atlantic.json evidence/manifest-02.json
```

`examples/profile.atlantic.json` holds the round's public A, B and C addresses. Both commands return status `verified`. They read historical state, so the RPC must serve the blocks between 0x20b5af4 and 0x20b5b3d.
