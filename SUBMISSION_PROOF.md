# Gasless Guard verification

Result: **verified**

Initial block: 0x20b5af4 (0x51c31c1e7a2929b3e5cdaf18fd62ff97a24814109fc882a55b8e172cc7e33e9f)

| Case | Atlantic receipt | Sponsor approved | Sender debit (wei) | Confirmed fee payer | Budget A/B/C before → after (wei) |
| --- | --- | --- | ---: | --- | --- |
| identitySpoof | [0xac4012b3c6038cb51e1a2f104e78a8c8c4fd316fedf0d45697127c91fb14cca6](https://atlantic.pharosscan.xyz/tx/0xac4012b3c6038cb51e1a2f104e78a8c8c4fd316fedf0d45697127c91fb14cca6) | no | 29120000000000 | 0xcbE01173930c1fbAcdACEF91F3436BE8F6165971 | 20000000000000000/10000000000000000/0 → 20000000000000000/10000000000000000/0 |
| nonzeroValue | [0xe568ddbe860a1b816f324b8fd4cb500e76d91d794be7367d75f64e36f5a83866](https://atlantic.pharosscan.xyz/tx/0xe568ddbe860a1b816f324b8fd4cb500e76d91d794be7367d75f64e36f5a83866) | no | 27399000000000 | 0x7e06B629c117B32FD1F7ea0F937EdCA47e37b103 | 20000000000000000/10000000000000000/0 → 20000000000000000/10000000000000000/0 |
| control | [0xe4d67ac14254e6eb246bbd360e140bc6d94da045a897d9e56a868faaf64638d9](https://atlantic.pharosscan.xyz/tx/0xe4d67ac14254e6eb246bbd360e140bc6d94da045a897d9e56a868faaf64638d9) | yes | 0 | 0xfa219F1493D5ee63cEbC266327E40F0A299D431B | 20000000000000000/10000000000000000/0 → 20000000000000000/9465230000000000/0 |

Balance and budget changes cover the whole block. See the accompanying JSON for snapshots and log references.

### identitySpoof

Receipt status 0x0 at block 0x20b5b0c, transaction index 0x0. Gas used × effective gas price = 29120000000000 wei. Sender balance changed from 19979000000000000 to 19949880000000000 wei.
Policy violation in the confirmed envelope: identitySpoof.
Sponsor reservation logs: 0.
Attributed fee payer: 0xcbE01173930c1fbAcdACEF91F3436BE8F6165971.

### nonzeroValue

Receipt status 0x0 at block 0x20b5b13, transaction index 0x0. Gas used × effective gas price = 27399000000000 wei. Sender balance changed from 19979000000000000 to 19951601000000000 wei.
Policy violation in the confirmed envelope: nonzeroValue.
Sponsor reservation logs: 0.
Attributed fee payer: 0x7e06B629c117B32FD1F7ea0F937EdCA47e37b103.

### control

Receipt status 0x1 at block 0x20b5b1b, transaction index 0x0. Gas used × effective gas price = 34266000000000 wei. Sender balance changed from 19979000000000000 to 19979000000000000 wei.
Sponsor reservation log 0x0: 534770000000000 wei reserved for 0x4Af71d3e93110200A659435464ee9690d205A204 at nonce 1, 9465230000000000 wei left.
Attributed fee payer: 0xfa219F1493D5ee63cEbC266327E40F0A299D431B.


---

# Gasless Guard verification

Result: **verified**

Initial block: 0x20b5b30 (0x991c85df99cc1d47ecc9756aca573802ab69393b38c3d573756cda1e3a6cb143)

| Case | Atlantic receipt | Sponsor approved | Sender debit (wei) | Confirmed fee payer | Budget A/B/C before → after (wei) |
| --- | --- | --- | ---: | --- | --- |
| directPolicy | [0xbd409acb953910e9d425130eb5685240b74a9bb15a0430ebc354f566f977c5cf](https://atlantic.pharosscan.xyz/tx/0xbd409acb953910e9d425130eb5685240b74a9bb15a0430ebc354f566f977c5cf) | no | 29950000000000 | 0x7e06B629c117B32FD1F7ea0F937EdCA47e37b103 | 18500000000000000/9465230000000000/0 → 18500000000000000/9465230000000000/0 |
| appRevert | [0x0fe09c8753e55b41e7dd1c9f89f8a3d17057593c00c6b83c0153f30ee7012a6e](https://atlantic.pharosscan.xyz/tx/0x0fe09c8753e55b41e7dd1c9f89f8a3d17057593c00c6b83c0153f30ee7012a6e) | yes | 0 | 0xfa219F1493D5ee63cEbC266327E40F0A299D431B | 20000000000000000/9465230000000000/0 → 18500000000000000/9465230000000000/0 |
| control | [0xff18ec2dd4b34cdf591b42cd30f5fde2dc29994fc6a23f025ec497dc0d76bd25](https://atlantic.pharosscan.xyz/tx/0xff18ec2dd4b34cdf591b42cd30f5fde2dc29994fc6a23f025ec497dc0d76bd25) | yes | 0 | 0xfa219F1493D5ee63cEbC266327E40F0A299D431B | 18500000000000000/9465230000000000/0 → 18500000000000000/8930460000000000/0 |

Balance and budget changes cover the whole block. See the accompanying JSON for snapshots and log references.

### directPolicy

Receipt status 0x1 at block 0x20b5b36, transaction index 0x0. Gas used × effective gas price = 29950000000000 wei. Sender balance changed from 19951601000000000 to 19921651000000000 wei.
Direct willPay context: single call to 0xfa219F1493D5ee63cEbC266327E40F0A299D431B.
Sponsor reservation logs: 0.
Attributed fee payer: 0x7e06B629c117B32FD1F7ea0F937EdCA47e37b103.

### appRevert

Receipt status 0x0 at block 0x20b5b31, transaction index 0x1. Gas used × effective gas price = 34233000000000 wei. Sender balance changed from 19951601000000000 to 19951601000000000 wei.
Reference application simulation at the parent block: reverted.
Sponsor reservation log 0x0: 1500000000000000 wei reserved for 0x7e06B629c117B32FD1F7ea0F937EdCA47e37b103 at nonce 2, 18500000000000000 wei left.
Attributed fee payer: 0xfa219F1493D5ee63cEbC266327E40F0A299D431B.

### control

Receipt status 0x1 at block 0x20b5b3c, transaction index 0x0. Gas used × effective gas price = 34266000000000 wei. Sender balance changed from 19979000000000000 to 19979000000000000 wei.
Sponsor reservation log 0x0: 534770000000000 wei reserved for 0x4Af71d3e93110200A659435464ee9690d205A204 at nonce 2, 8930460000000000 wei left.
Attributed fee payer: 0xfa219F1493D5ee63cEbC266327E40F0A299D431B.

