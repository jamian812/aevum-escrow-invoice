# EscrowInvoice — buyer-protected invoice payments on Aevum (QDay)

**Aevum Builder Challenge #1 · DoraHacks · https://dorahacks.io/hackathon/qday**

Freelancers and small merchants who invoice in stablecoins today have to choose
between two bad options: ask for payment up front (the client risks paying for
work that never arrives) or deliver first (the freelancer risks never being
paid). **EscrowInvoice** removes that trade-off on the Aevum testnet:

1. The merchant creates an invoice for an **exact** tUSD8 amount, a payment
   deadline, and an auto-release delay.
2. The client funds the invoice into the escrow contract — either with a normal
   approve + pay, or **gaslessly**: the client signs an EIP-2612 permit
   off-chain and anyone (the merchant, a relayer, an agent) submits it. The
   client needs no tQDAY and no prior approval transaction.
3. When the work is delivered, the client confirms release and the payee is
   paid. If the client goes silent, the payee can claim alone once the
   auto-release delay has passed. If the work falls through, the payee (or
   merchant) can refund the client in full while the invoice is funded.

Every step is an on-chain event, so the invoice history is a complete,
verifiable audit trail on the Aevum explorer.

## Why this design

- **Merchant-fixed amounts.** The amount is set once, by the merchant, at
  creation, and the contract always pulls exactly that amount. An invoice can
  never be "paid" with a dust transfer, and never funded twice.
- **Native tUSD8 permit support.** tUSD8 implements EIP-2612 with EIP-712
  domain `name: "tUSD8"`, `version: "2"`. This repo's integration was verified
  against the live token: the domain separator computed from those parameters
  matches `DOMAIN_SEPARATOR()` on-chain exactly
  (`0x7838e6c46f8f9874236c9747d9896552a03d22c7c3e701b198879de2cb658022`).
- **Payer-silence protection.** Escrow products usually strand the seller when
  the buyer disappears. The per-invoice `autoReleaseDelay` bounds that wait.
- **Least privilege.** The contract holds funds only for funded, unsettled
  invoices; there is no admin key, no upgrade path, and no fee switch.

## Network

| Item | Value |
| --- | --- |
| Network | QDay Aevum Testnet |
| Chain ID | `44005` |
| RPC | `https://rpc-test.qday.info` (HTTPS only, no WebSocket) |
| Explorer | https://explorer-test.qday.info |
| Gas token | tQDAY (legacy / type-0 transactions, ~1 gwei) |
| EVM version | Shanghai (compiler is pinned to `shanghai`) |
| tUSD8 | `0x456569838f1d43009A91ebA4263147Afd7233483` (6 decimals, EIP-2612 + EIP-3009) |

## Contract

`contracts/EscrowInvoice.sol` — one contract, no external dependencies.

Invoice lifecycle:

```
createInvoice ──> Open ──pay / payWithPermit──> Funded ──confirmRelease──> Released
                   │                              ├──claimAfterSilence──> Released (auto)
                   ├──cancel (merchant)──> Cancelled
                   └──expire (anyone, after payBy)──> Expired
                                                  └──refund (payee/merchant)──> Refunded
```

Key functions:

| Function | Who | What |
| --- | --- | --- |
| `createInvoice(payee, amount, payBy, autoReleaseDelay, memo)` | merchant | Fix the terms; returns the invoice id |
| `pay(id)` | payer | Fund with a prior ERC-20 approval |
| `payWithPermit(id, payer, deadline, v, r, s)` | anyone | Fund using the payer's off-chain permit signature |
| `confirmRelease(id)` | payer | Release escrowed funds to the payee |
| `claimAfterSilence(id)` | payee | Claim after `fundedAt + autoReleaseDelay` |
| `refund(id)` | payee / merchant | Return escrowed funds to the payer |
| `cancel(id)` / `expire(id)` | merchant / anyone | Close an unpaid invoice |
| `getInvoice(id)` / `autoReleaseTime(id)` | anyone | Read state |

## Run it locally

Requirements: Node 20+.

```bash
npm install
npx hardhat test        # 9 unit tests, incl. the gasless permit flow against a
                        # MockUSD8 that mirrors the real token's permit domain
```

## Deploy to Aevum testnet

The deployer must be a **testnet-only** wallet funded from the QDay faucet
(the Discord `/faucet` gives 1 tQDAY + 5 tUSD8, which is plenty: a deployment
costs well under 0.01 tQDAY). Keys live in the gitignored
`.keys/testnet-keys.env` — never commit them.

```bash
npx hardhat run scripts/deploy.js --network aevum     # writes deployments/aevum.json
npx hardhat run scripts/demo-flow.js --network aevum  # full end-to-end demo (below)
```

The demo script runs two complete flows with printed explorer links:

- **Flow A:** invoice created → payer signs a permit off-chain → merchant relays
  `payWithPermit` → payer confirms release.
- **Flow B:** invoice created → permit payment relayed → payee refunds the payer.

## Deployment status

> **DEPLOYED on Aevum Testnet — 8 Dec 2026 (WIB).** The deployer was funded
> via the QDay web faucet (through the user's eligible wallet, then transferred
> to the testnet deployer: 2.0 tQDAY + 3.0 tUSD8), and the full demo ran
> end-to-end on-chain.
>
> - **EscrowInvoice contract:** `0x29f2fb70456554b3A62492F0B83F8d0Aacb8b4E6`
>   — https://explorer-test.qday.info/address/0x29f2fb70456554b3A62492F0B83F8d0Aacb8b4E6
> - **Deploy tx:** `0x14eff68033faaa725fad52353173799e207f1eb1d0e5b1419079314696b3e2bb`
>   (block 5128072, status ok)
> - Deployer / merchant (testnet-only): `0x7Cf027e797938Cf691531cbEB6C5F99946198571`
> - Demo payer (testnet-only): `0x6289DFc2Bf0a6B46A62d356aac9091c9C9E94ADD`
> - Deployment record: `deployments/aevum.json`
>
> **Demo transactions (all status ok on the explorer):**
>
> | Step | Tx |
> | --- | --- |
> | Seed payer with 2.5 tUSD8 | `0x068b36fa4c5eb36c3ff1eb1516643ee1b3a5813f17e415046f730d60405aa2bb` |
> | Seed payer with 0.02 tQDAY | `0x3cfa51a8366b80bf557a7da06d9f5c9f595115d6bb6cc15f277928a4fd502b59` |
> | Flow A — invoice 1 created (1.25 tUSD8) | `0x1d4e7ddcb31ab8ffd205f25cea1d3c56b4b4e02ac709cb2e46d71cca5fa556d3` |
> | Flow A — funded by permit, relayed by merchant | `0x76e296c9b4eb9085bb540b7d608f09341cf25803ab42b4a1958257603f8f3d97` |
> | Flow A — payer confirmed release → **Released** | `0x56a767528558d53af6103e99bf5ce2959f2070eb7dcf37532541be0283dd9223` |
> | Flow B — invoice 2 created (0.75 tUSD8) | `0xc1ba9ae74cea6fd3e1a91cfb7cb8d5d03a7e5796f8355c6cdf44c14d2c2f4c50` |
> | Flow B — funded by permit, relayed by merchant | `0xe9e6f7f94f6b3d17171493a89ca77300c81301476b0ad9d27e9dcfe5c4f94f36` |
> | Flow B — payee refunded payer → **Refunded** | `0x68d25de9398963e5324ee003988a3bc521a3ad9d88ba677f75500499600f291e` |
>
> Final tUSD8 balances after the demo: merchant 1.75, payer 1.25, escrow 0.0.

Explorer source verification is not yet functional on the Aevum explorer (per
the official starter-kit docs), so — as the organizers instruct — the deployed
addresses and the exact git commit will be listed here and in the submission.

## Submission checklist (DoraHacks)

- [x] Smart contract + tests (this repo, MIT licensed)
- [x] Simple interface/script: deploy + end-to-end demo scripts
- [x] Documentation: problem, architecture, workflows, reproduction steps
- [x] Contract deployed on Aevum testnet + address/explorer link (see above)
- [x] Demo transaction hashes recorded in this README
- [ ] Public GitHub repository (push this repo, keep `.keys/` out — it is gitignored)
- [ ] Submit the package at https://dorahacks.io/hackathon/qday before **11 Dec 2026, 08:00 UTC**
- [ ] If selected top 5: 3–5 minute live demo call (12–15 Dec)

## Tech

Solidity 0.8.24 (Shanghai), Hardhat 2 + ethers v6, legacy (type-0) transactions
throughout, no contract dependencies. `contracts/MockUSD8.sol` is a test-only
stand-in and is never deployed to a live network.

## License

MIT — see `LICENSE`.
