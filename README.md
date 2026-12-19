# GIWA PUMP

**Live (GitHub Pages): <https://andysawunk.github.io/giwa-pump/>**

A token launchpad for **GIWA Sepolia testnet (chain ID 91342)** built with the pinned Ammora TypeScript SDK.

- SDK: `@ammora-protocol/sdk@0.4.3` (exact)
- viem: `2.55.18` (exact)
- Deployment: the SDK's pinned GIWA Sepolia auto-route deployment catalog entry (`v4-auto-route-20260917`)
- Docs followed: <https://docs.ammora.org/#launchpad-builder>

The app implements:

1. **Wallet connection** with an injected EIP-1193 wallet and automatic switch/add of GIWA Sepolia.
2. **Operator Config registration** from supported fee presets, simulated with `planCreateAmmoraV4Config` before any signature request.
3. **Token creation** under a registered Config, simulated and previewed before signing.
4. **Bonding-curve buys and sells** quoted with `inspectExactInputAtBlock` / `planSwapExactInput`, including fill classification, terminal-dust blocking, exact ERC-20 approval plans, WETH wrap plans, slippage, minimum output, and fee distribution.
5. **Graduation view** with reserve/threshold progress, ReadyToMigrate detection, a separate migration preview, and the canonical pool after migration.

Every write stays in **preview** until the user checks the explicit confirmation box for that exact plan and then signs in their wallet. There is no auto-send, no unlimited approval, and no private-key handling.

## Preferred operator fee

Project preference: `preferredOwnerFeePercent: 1.5`.

GIWA PUMP interprets this as **the operator/Partner receives 1.50% of trade notional** on the bonding curve. Ammora's `AMMORA_FEE_V1` policy fixes the protocol share at 20% of the total trading fee; the remaining 80% is split between Creator and Partner by `creatorShareOfNonProtocolBps`.

Preferred preset math:

```text
total curve fee                 2.50%  (cliffFeeBps = 250)
protocol share                  0.50%  (20% of total fee)
Creator share                   0.50%  (25% of the 80% non-protocol share)
operator / Partner share        1.50%  (75% of the 80% non-protocol share)
post-graduation pool fee        1.50%  (postMigrationFeeBps = 150, total pool fee)
```

Only presets validated by `assertAmmoraV4Config` are selectable in the UI, and Config registration is additionally simulated on-chain in the preview. Supported presets:

| Preset | Total curve fee | Operator | Creator | Protocol | Post-graduation fee |
| --- | ---: | ---: | ---: | ---: | ---: |
| GIWA PUMP preferred | 2.50% | **1.50%** | 0.50% | 0.50% | 1.50% |
| Balanced | 1.00% | 0.56% | 0.24% | 0.20% | 1.00% |
| Creator-first | 1.25% | 0.20% | 0.80% | 0.25% | 1.00% |
| Low fee | 0.75% | 0.42% | 0.18% | 0.15% | 0.75% |

If you meant 1.5% as the *total* fee instead, choose a different preset or change the preset table in `src/ammora.ts`; a registered Config is immutable, so changing terms means registering a new Config.

## Local setup

Prerequisites:

- Node.js 20+ (Node 24 recommended)
- An injected EVM wallet (MetaMask, OKX Wallet, Rabby, …) for signing testnet transactions

Install the exact SDK version and the rest of the locked dependencies:

```bash
npm install --save-exact @ammora-protocol/sdk@0.4.3
npm ci
```

`package.json` and `package-lock.json` pin `@ammora-protocol/sdk` to `0.4.3` and `viem` to `2.55.18`.

Run locally:

```bash
npm run dev
```

Open <http://127.0.0.1:5173>.

Optional RPC override (defaults to the catalog RPC `https://sepolia-rpc.giwa.io`):

```bash
cp .env.example .env.local
# edit VITE_GIWA_RPC_URL if needed
```

Build and verify:

```bash
npm run typecheck
npm run build
npm run preview
npm run verify:live
```

`npm run verify:live` is read-only: it verifies the pinned deployment and fee policy on GIWA Sepolia, validates and simulates every fee preset Config registration, quotes a buy on a sample active curve, and reads a sample graduated curve. It never sends a transaction. Override the sample curves with `ACTIVE_CURVE` / `GRADUATED_CURVE` environment variables.

## Testnet walkthrough

1. **Get testnet ETH.** Fund your wallet with GIWA Sepolia native ETH for gas. Buys spend **WETH**, not native ETH; keep some native ETH un-wrapped for gas.
2. **Connect wallet.** Click **Connect wallet** and approve the switch/add of GIWA Sepolia (chain ID 91342). Confirm the pinned deployment panel shows “Verified live”.
3. **Choose a fee preset.** The preferred operator 1.50% preset is selected by default. Review the split shown on each preset card.
4. **Preview Config registration.** Click **Preview Config registration**. The app builds the GIWA PUMP template Config (2,000,000 tokens, 9 decimals, WETH quote, 0.0005 WETH graduation threshold, 62.5% operator / 37.5% Creator permanently locked LP), validates it with the SDK, and simulates registration. Review the simulated Config ID/hash, recipients, fees, target, value, and gas estimate.
5. **Confirm and sign.** Check the explicit confirmation box, click **Confirm & sign Config registration**, and sign in your wallet. After the receipt, the app parses the final Config ID/hash from the receipt and loads the Config. Save the Config ID.
   - Alternatively, load an existing Config by ID. The app verifies it is enabled and uses the pinned fee policy, and warns if Partner fees go to a different wallet.
6. **Create a token.** Enter name, symbol, and metadata URI, then click **Preview token creation**. Review predicted token/curve (nonce-sensitive; receipt is final), creation fee split, and curve fee split. Check the confirmation box and sign. The app loads the new curve from the receipt.
7. **Quote a buy.** In the market section, choose **Buy with WETH**, enter an amount such as `0.0001`, set slippage, and click **Quote & preview plan**. Review expected/minimum output, consumed vs refundable input, fill kind, fee distribution (operator/Creator/protocol), approval requirement, and gas estimate.
   - If WETH is short, confirm the separate exact wrap plan first; the app re-quotes automatically.
   - If allowance is short, confirm the separate **exact** approval (never unlimited); the app re-quotes before requesting the swap signature.
   - Terminal-dust fills are blocked with an explanation; do not work around them.
8. **Confirm and sign the buy** only after reviewing the refreshed preview.
9. **Quote a sell.** Choose **Sell token for WETH**. A sell on a curve with no quote reserve yet will revert in the SDK quote; the UI says so instead of inventing a price. Fund the curve with buys first.
10. **Watch graduation.** The graduation bar shows quote reserve vs threshold. The template graduates at 0.0005 WETH quote reserve, so a few small buys can reach it on testnet.
11. **Final buy / boundary fill.** If a buy crosses the graduation boundary, the preview separates consumed and refundable input. Reconcile the receipt before doing anything else.
12. **Migrate.** When status becomes **Ready to migrate**, click **Preview migration**, review the plan and expected migration fee, check the confirmation box, and sign the separate migration transaction. After the receipt, the app shows the canonical pool. Post-graduation trading happens in that pool, not on the curve.

Sample curves are built into the UI: **Sample active curve** for quoting and **Sample graduated curve** for the graduation view. They are third-party testnet curves; do not send funds to them unless you intend to trade those tokens.

## Safety notes

- Testnet only. Never use a mainnet-funded wallet seed in a testnet app; use a dedicated test wallet.
- The app never asks for a seed phrase, private key, or wallet password.
- Approvals are exact-amount only and shown as separate previews.
- Changing account, chain, amount, preset, Config, or curve clears previews; always re-quote before signing.
- If a transaction result is unclear, reconcile the hash/receipt before resubmitting. Predicted token/curve addresses are nonce-sensitive.
- A preview is a simulation at a specific block, not a guarantee of execution price. Minimum output and deadline protect the swap; review them.
- Registered Configs are immutable. Fee or recipient changes require a new Config and new tokens launched under it.

## Project layout

```text
index.html                 UI shell
src/ammora.ts              Pinned deployment, chain, fee presets, Config template
src/main.ts                Wallet, Config, launch, market, trade, graduation UI
src/style.css              Styles
scripts/verify-live.mjs    Read-only live deployment/preset/quote verification
```
