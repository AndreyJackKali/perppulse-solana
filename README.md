# PerpPulse — Liquidation-Free Perp Options & Funding-Flip Prediction Markets on Solana

**Liquidation-Free Perp Digital Options, 5x Perp Liquidation Shields, and Perp Funding-Flip Prediction Markets — Priced by Live On-Chain Solana Pyth `PriceUpdateV2` Oracles & Multi-Venue Perp Feeds, Settled on Paradigm's Dynamic `pm-AMM`.**

> **Built for:** [Solana: Perps and Prediction Markets Hackathon (`$51,000`: `$50,000` Top 6 Main Track + `$1,000` Spark `$PREDICT` pm-AMM Investment + up to `$25,000` Backable)](https://hackathons.solana.com/hackathons/perps-and-prediction-markets) — Main Track (Solana Foundation) + **Spark `$PREDICT` Best Use of the `pm-AMM`** Track.
>
> **On-Chain Settlement Program (`pm-AMM`):** `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` (Solana Devnet & Mainnet) · **Devnet mUSDC:** `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`

---

## Live Links & On-Chain Devnet Proofs *(Deployed `2026-12-01 13:30 UTC` · Full Lifecycle Settled `21:33 UTC`)*

| Artifact | Verified Live Link |
|---|---|
| **Live Interactive Terminal** | [https://andreyjackkali.github.io/perppulse-solana/](https://andreyjackkali.github.io/perppulse-solana/) |
| **Broadcast Pitch Video (`1:56` HD MP4)** | [https://andreyjackkali.github.io/perppulse-solana/demo.mp4](https://andreyjackkali.github.io/perppulse-solana/demo.mp4) |
| **Technical Code Walkthrough (`2:03` HD MP4)** | [https://andreyjackkali.github.io/perppulse-solana/tech-walkthrough.mp4](https://andreyjackkali.github.io/perppulse-solana/tech-walkthrough.mp4) |
| **Devnet Market #1 (`SOL > $75.50 24h Call`)** | PDA [`7nmrDN…67oZ`](https://explorer.solana.com/address/7nmrDNz46UWbhqj9EnBos9YUWGGy66cwKPzGP26H67oZ?cluster=devnet) · Create Tx [`3RycXW…nbq7`](https://explorer.solana.com/tx/3RycXWszVkDU6GTnUP1aRFaEmoRdgphAGmvdD9ud2xprWwzpqKdp6785XxGE4HEkCg6DG9jgHbzPg7UqaLULnbq7?cluster=devnet) |
| **Devnet Market #2 (`SOL 8h Funding Flip` — SETTLED YES)** | PDA [`62ciLP…ZQF5`](https://explorer.solana.com/address/62ciLPo54UrnkjbSE5AmqiPZN5fbpaaQAw6Yt8eJZQF5?cluster=devnet) · Create Tx [`52yEeU…g6H4`](https://explorer.solana.com/tx/52yEeUWofPa6N2hp7EAv8nXWEkQSJ5L4zZqrFowBf5gwZJosG9XBG9W9pFwDN84fkgmHRRRGDECDEuQ1Aoswg6H4?cluster=devnet) |
| **Devnet Market #3 (`BTC > $62,500 72h Call`)** | PDA [`4mFJ7L…NT9Q`](https://explorer.solana.com/address/4mFJ7LTKeedQL29NWM5yEnaFbMdYaZnNdvkm1BvdNT9Q?cluster=devnet) · Create Tx [`2DEfCM…sa7C`](https://explorer.solana.com/tx/2DEfCMqKiZjRmGpLho77WrLBuyEEr7EVKDz7h1PQF64k6gwHNXBEVq8q3NhiwSg6h1xZGz2NTw9WZcTRGEeNsa7C?cluster=devnet) |
| **Devnet Market #4 (`SOL $69 48h Liq Shield`)** | PDA [`2zeVJP…Ga4W`](https://explorer.solana.com/address/2zeVJPBKvHWKM588KzzNvAoWwPxSdmjDii99UKCuGa4W?cluster=devnet) · Create Tx [`29Mv1D…EWEK`](https://explorer.solana.com/tx/29Mv1D786WaMh3d58FQqocfprwsp63pEQgmDp1wQQVjFQTvrDywnDBZGHxsLpxrYX2sGzfSM4zYbTDP6v3sBEWEK?cluster=devnet) |
| **Full Market #2 Settlement Lifecycle (`+154.30 mUSDC` Redeemed)** | 3-Venue Live Oracle (`+0.7001 bps` → **YES**): `resolveMarket_yes` [`2vzHCo…j4X1`](https://explorer.solana.com/tx/2vzHCoAfjts943gufkcefyMKWV7rpxoDhw73dxjotsRC7eavHog3mo4u2uv7itcyZoahnAeTjAKFKLzzWyJKj4X1?cluster=devnet) → `claimLpResiduals` [`5YRFu9…zAAJ`](https://explorer.solana.com/tx/5YRFu9fy4fRiBC8eKGVduA4JpGvRKYcz3e8iRvbRHS9N7Udmeh9Kt63k88W8zsFCZcC7m7LmzcP6uHtoX4P5zAAJ?cluster=devnet) → `claimWinnings` [`4YbL4Q…K6tc`](https://explorer.solana.com/tx/4YbL4QLQxGiFsombs7uLSd2iSFXHotezu2n52viU3fCx8ukyutrJDzaLzVh1qrhuCpttrGrU79aXxGnKU2ZrK6tc?cluster=devnet) |
| **Verified On-Chain Swaps, LP Deposit & 3x Quant Arb Keeper Runs** | Initial: `25 mUSDC → YES` [`4hdCDq…AfAo`](https://explorer.solana.com/tx/4hdCDqKuKow5NZXX52fXbGXoscaobuHgEr6Sjo7pCUn4gMkaisZVWHJ95esbkTroSXec9CwBPZFoWvrZ6XKnAfAo?cluster=devnet) · `20 mUSDC → NO` [`4X6jSL…kjPF`](https://explorer.solana.com/tx/4X6jSLkgpyXLoK4fniBxXrYqxgB8ukM3f15vDJHMz3AsSK1nxQfkoukdC51vLD33JGjALvQiztMhT23F3tNRkjPF?cluster=devnet) · LP `+25 mUSDC` [`5dx8zn…ciMg`](https://explorer.solana.com/tx/5dx8zn723oZF474irZmmq2VKQbqD4LUZCwUQ8YXeEuE1BdvkbXH3zHSrTwHTrbJPLSdRe3bknwpvZxfSF5TFciMg?cluster=devnet) <br/> Keeper Run 1–3 (`scripts/devnet-arb-keeper.cjs`): [`trmyzp…iYbM`](https://explorer.solana.com/tx/trmyzpYkzyycoGh8D9V6idoncwquKvmQpe9644XmZLfR21B2JNKoZrdHquB1huhPXnQwTptCTzfyLtpyQZmiYbM?cluster=devnet) · [`21YDMx…FsHC`](https://explorer.solana.com/tx/21YDMxk7fA8EzrFmxv5Qm5hDMjx9rFTCP7rZoUAq4XMNiAND7NVjd58h91BsZhA3WkwpeWr3YM3qAxQ8bRayFsHC?cluster=devnet) · [`32qTrK…aPoB`](https://explorer.solana.com/tx/32qTrKQ45HhJN4ny4dZnAMCJRyNfJhyczRF9dtfAwD6jQxgExuHmAB3iX7JE3XPotem2kot3qW9fMuNR2ksEaPoB?cluster=devnet) · [`3LPVgd…RfED`](https://explorer.solana.com/tx/3LPVgd1rwi4iY6xAtGxQvd5FCsyx74HYYRzSnBfWZSMTXxD9GF8hMVoy5XL562c6xuUDs5jnqsv9dujdtoGSRfED?cluster=devnet) · [`64Mb6k…bdGd`](https://explorer.solana.com/tx/64Mb6khtsC4fzaHb8fnrWjrt1cCnRBtH7BCrbqYA6w6Vdoj8sD8sbTVKijZhN2Kor8LYy2W8SDBi7N5byEYRbdGd?cluster=devnet) · [`2NKqbS…9Hx1`](https://explorer.solana.com/tx/2NKqbShiytRPMnLejmzmTNEvqnY1incW2oMhLie8C1E35KikZiRTWqbKusVtXVCfAwASbwoV8oBVgTA22wTW9Hx1?cluster=devnet) · [`2vVJTE…kwem`](https://explorer.solana.com/tx/2vVJTEGaQXewd56S4CB5hY1fRotSp4SEkDy9fqkYd6hVQ1kdg5ifs2oQ8ywkBdXcVoxPnC5vLTMNW5DzryWAkwem?cluster=devnet) |

### On-Chain Traction & Verification Scorecard *(Spark `$PREDICT` Primary Criterion)*

| Metric | Launch-Day Target | Live Status (`2026-12-01 21:33 UTC`) |
|---|---|---|
| Live Devnet `pm-AMM` Markets Deployed | 4 Flagship Markets (`720 mUSDC` seeded) | **LIVE (4/4 deployed, `720 mUSDC` seeded — `data/devnet-deployments.json`)** |
| Verified On-Chain Swaps (`usdcToYes` / `usdcToNo`) | Automated quant arb keeper + user swaps | **LIVE (`9` verified swaps across ALL 4 pools, `149 mUSDC` traded across 3 keeper runs)** |
| Full Settlement Lifecycle (`resolveMarket` → `claimLpResiduals` → `claimWinnings`) | End-to-end live Devnet resolution & payout | **LIVE & COMPLETE (Market #2 settled YES at `+0.7001 bps` mean funding, `+154.30 mUSDC` redeemed, `0` residual YES/NO tokens — `17` total verified Devnet Txs, `1,048.30 mUSDC` Day-1 activity)** |
| Pyth `PriceUpdateV2` Verified Resolution Proof | Live SHA-256 + SPL Memo v2 + `resolveMarket` | **LIVE (Borsh on-chain Pyth V2 reader + SHA-256 attestation & v0 tx verified in tests 22–24)** |

---

## Why Paradigm's Dynamic `pm-AMM` vs CLOB, CPMM, LMSR & Parimutuel

Short-expiry perp digital options (`8h–72h`) and liquidation shields experience **explosive gamma near strike as $T - t \to 0$**. Every other market mechanism breaks under this regime — `pm-AMM` is the **only** primitive that makes liquidation-free short-dated perp options sustainable for LPs on Solana:

| Mechanism | Failure Mode on Short-Expiry Perp Digital Options | How Paradigm Dynamic `pm-AMM` Solves It |
|---|---|---|
| **Order Book (CLOB)** | Market makers pull quotes during volatility spikes & funding flips, leaving zero liquidity right when traders need liquidation shields. | Always-on algorithmic liquidity across $P \in (0.01, 0.99)$ with single-tx Solana finality and zero order-cancellation latency. |
| **Constant-Product (`x·y = k`)** | Adverse-selection LVR spikes quadratically at extreme probabilities ($P \to 0$ or $1$) and drains LPs to `$0` near expiry. | Gaussian score invariant $(y-x)\Phi\!\left(\frac{y-x}{L_{\text{eff}}}\right) + L_{\text{eff}}\phi\!\left(\frac{y-x}{L_{\text{eff}}}\right) - y = 0$ guarantees **strictly uniform $\text{LVR}/V$ across all prices**. |
| **Hanson LMSR** | Fixed liquidity parameter $b$ cannot decay with $\sqrt{T-t}$, forcing LPs to subsidize informed arbitrageurs during the final pre-expiry gamma burst. | Dynamic liquidity decay $L_{\text{eff}}(t) = L_0\sqrt{1-t/T}$ continuously streams `dC_t` YES+NO pairs back to LPs (`E[W_T] = W_0/2` even under zero-fee arb). |
| **Parimutuel Pool** | Odds float retroactively until lock; traders cannot enter/exit mid-flight or lock in exact liquidation-insurance coverage ratios. | Instant deterministic entry/exit at exact slippage-guarded quotes with 0% fee `YES ↔ NO` curve swaps and 2% USDC-leg protocol/LP fee. |

---

## Why PerpPulse Unifies BOTH Halves of the Hackathon

Most prediction market apps are generic Polymarket clones; most perp apps are leveraged CLOB clones. **PerpPulse** bridges perpetual futures and prediction markets into a single Solana-native DeFi primitive:

1. **Liquidation-Free Perp Digital Options (`SOL`, `BTC`, `ETH`):**
   - Trade 24h / 48h / 72h breakout strikes with **asymmetric leverage (`2x–10x+`)**, **zero margin calls**, **zero funding drag**, and **max loss strictly capped at upfront premium**, settled 1:1 in USDC via `pm-AMM`.
2. **5x Perp Liquidation Shield Simulator:**
   - Leveraged perp traders pair an existing LONG/SHORT perp position with binary crash/breakout outcome tokens (`NO` for LONG perp, `YES` for SHORT perp) to cap catastrophic liquidation drawdowns.
3. **Perp Funding-Rate Flip Markets (Category-First Primitive):**
   - Delta-neutral basis vaults and perp traders hedge 8h funding inversions (`Will SOL 8h Cross-Venue Funding Print Positive?`) priced by an Ornstein-Uhlenbeck (OU) mean-reversion model fed by live **Hyperliquid, Binance, Bybit, and OKX** telemetry across **12 perpetual assets (48 live feeds)**.
4. **Why Paradigm's Dynamic `pm-AMM` Beats CPMM, LMSR & CLOB (Interactive Proof):**
   - Short-expiry perp digital options experience **explosive gamma near strike as $T - t \to 0$**.
   - On constant-product AMMs (`x·y = k`) or Hanson LMSR, LPs suffer severe adverse-selection LVR spikes at extreme prices and near expiry.
   - Paradigm's **Dynamic `pm-AMM`** decays effective liquidity via $L_{\text{eff}}(t) = L_0 \sqrt{1 - t/T}$ along the Gaussian score invariant:
     $$(y - x)\,\Phi\!\left(\frac{y - x}{L_{\text{eff}}}\right) + L_{\text{eff}}\,\phi\!\left(\frac{y - x}{L_{\text{eff}}}\right) - y = 0$$
     guaranteeing **strictly uniform LVR/V across all prices $P \in (0,1)$** while continuously streaming `dC_t` YES+NO pairs back to LPs (`E[W_T] = W_0 / 2` instead of `0`).
5. **Trustless Pyth `PriceUpdateV2` Oracle Resolution Kit:**
   - Directly solves `pm-amm/HACKATHON.md` §7's #1 open gap (*"Resolution is manual — there is no oracle"*): decodes **on-chain Solana Pyth `PriceUpdateV2`** accounts directly via Solana RPC Borsh binary parsing (zero third-party API keys), enforces `verification_level === "Full"`, staleness, and confidence-band guards, and constructs verifiable SHA-256 + **SPL Memo v2** + Anchor `resolve_market` **Solana `VersionedTransaction (v0)`** payloads.
6. **1-Tap WebCrypto Ed25519 Devnet Burner Wallet + Real `VersionedTransaction (v0)` Wire Builder:**
   - Zero-friction judge UX: generate an ephemeral Ed25519 Solana wallet in 1 click, trigger Spark's CORS-enabled Devnet faucet (`1,000 mUSDC + 0.2 SOL`), and compile + sign real `0x80`-prefixed Solana `VersionedTransaction (v0)` payloads (`ComputeBudget` + Anchor `sha256("global:swap")[0..8]` + `SPL Memo v2`) directly in the browser or Node 22.

---

## Architecture

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                 PerpPulse Interactive Terminal (ui/index.html)               │
│  [1-Tap Ed25519 Burner] [pm-AMM LVR Lab] [Half-Kelly & 5x Shield] [v0 Tx]   │
└────────────────────────────────┬──────────────────────────┬──────────────────┘
                                 │                          │
      ┌──────────────────────────▼───────────┐   ┌──────────▼──────────────────┐
      │         src/solana/                  │   │        src/feeds/           │
      │  • pmAmmAdapter.ts (SDK unit guards) │   │  • liveMarketConnector.ts   │
      │  • walletModule.ts (WebCrypto Ed25519│   │    - On-chain Pyth V2 Borsh │
      │    + Phantom/Solflare/Backpack)      │   │    - Devnet pm-AMM 443B RPC │
      │  • solanaTxBuilder.ts (VersionedTx v0│   │    - 12-asset HL/BN/BB/OKX  │
      │    Anchor disc + ComputeBudget+Memo) │   └──────────┬──────────────────┘
      │  • pythResolver.ts (Oracle proofs)   │              │
      └──────────────────────────┬───────────┘              │
                                 │                          │
      ┌──────────────────────────▼──────────────────────────▼──────────────────┐
      │                  src/math/ (Pure Zero-Dep Quant Core)                  │
      │  • pmAmmMath.ts: phi, Phi, Phi^-1, invariant solver, 2%-fee quote, LVR │
      │  • perpOptionPricer.ts: Digital BS d2, OU Funding Flip, Half-Kelly     │
      └────────────────────────────────────────────────────────────────────────┘
```

### Key Protocol Invariants Enforced in Code
- **Exact `pm-AMM` SDK Unit Convention:** `createMarket` & `depositLiquidity` take **human USDC** (`150`); `swap` & `redeemPair` take **raw 6-decimal micro-units** (`50_000_000n`).
- **2% USDC-Leg Fee vs 0% Curve Swaps:** `usdcToYes` / `usdcToNo` / `yesToUsdc` / `noToUsdc` deduct 2.00% (`200 bps`) before slippage-protected `minOutput`; `yesToNo` / `noToYes` are **0% fee**.
- **Legacy v1 Filter:** Only queries 443-byte `pm-AMM` v2 market accounts (`dataSize: 443`).
- **Zero-Key Pyth On-Chain Reading:** Reads Solana `PriceUpdateV2` accounts (`7UVimff...` SOL/USD, `4cSM2e6...` BTC/USD, `42amVS4...` ETH/USD) directly via Solana JSON-RPC `getMultipleAccounts` + binary Borsh decoding.

---

## Quickstart & Local Verification (Node `>= 22.14`)

Zero `npm install` required for the core math engine, Solana `VersionedTransaction (v0)` wire builder, Pyth Borsh decoder, live snapshot generator, test suite, and UI!

```bash
# 1. Run full automated test suite (26 tests: pm-AMM invariant, 2% fee, Digital BS,
#    Pyth Borsh V2, Ed25519 Burner Wallet, VersionedTx v0 wire round-trip, Pyth Resolver, UI HTTP)
npm test

# 2. Pull fresh live on-chain Solana Pyth + Devnet pm-AMM + 12-asset multi-venue perp telemetry
npm run snapshot

# 3. Verify interactive UI in headless Chromium (0 console errors, 0 layout overflow)
npm run verify:ui

# 4. Serve the interactive terminal locally
npx --yes serve . -l 4173
# Open http://127.0.0.1:4173/ui/index.html
```

### Launch-Day Devnet Seeding (Post-`2026-12-01T13:30:00Z` Only)

```bash
npm i @pm-amm/sdk @solana/web3.js @anchor-lang/core @solana/spl-token
SOLANA_KEYPAIR_PATH=/path/to/devnet_keypair.json npm run devnet:bootstrap
npm run snapshot           # embeds data/devnet-deployments.json into live-snapshot.json
npm run record:demo        # produces broadcast-grade 1280x720 demo.mp4 with voiceover
```

---

## Repository Layout

| Path | Purpose |
|---|---|
| `src/math/pmAmmMath.ts` | Paradigm Dynamic pm-AMM math (`phi`, `Phi`, Acklam `Phi^-1`, Newton invariant solver, 2% fee swap quoter, LVR comparator, `dC_t` LP schedule) |
| `src/math/perpOptionPricer.ts` | Black-Scholes cash-or-nothing digital call/put pricer (`d2`, digital delta), OU funding-flip pricer, fee-net Half-Kelly arbitrage detector, 5x Perp Shield calculator |
| `src/feeds/liveMarketConnector.ts` | On-chain Solana Pyth `PriceUpdateV2` Borsh decoder, Devnet `pm-AMM` health/account monitor, 12-asset Hyperliquid/Binance/Bybit/OKX perp connector |
| `src/solana/pmAmmAdapter.ts` | Typed `pm-AMM` unit converter (`toMicroUsdc`), 4 flagship market factory templates, fee-aware swap payload builder |
| `src/solana/walletModule.ts` | Zero-dep Base58 codec, WebCrypto Ed25519 ephemeral Devnet burner wallet, Phantom/Solflare/Backpack detector, Spark faucet request builder |
| `src/solana/solanaTxBuilder.ts` | Pure zero-dep Solana `VersionedTransaction (v0)` binary serializer/deserializer (`0x80` prefix, `compact-u16`, Anchor 8-byte SHA-256 discriminators, `ComputeBudget`, `SPL Memo v2`, offline Ed25519 verification) |
| `src/solana/pythResolver.ts` | Trustless Pyth `PriceUpdateV2` oracle resolution engine with Full-verification, staleness & confidence guards + signed `v0` resolution transaction builder |
| `ui/index.html` | Interactive dark-terminal web app (8 live modules + in-browser Solana `VersionedTx v0` signer) |
| `scripts/devnet-bootstrap.cjs` | Post-launch CommonJS script to seed Devnet `pm-AMM` markets, execute swaps & LP deposits, and record Solana Explorer links |
| `scripts/record_demo.mjs` | Zero-dep Chromium CDP + `edge-tts` + `ffmpeg` UI verifier and 75-second demo video generator |
| `tests/perppulse.test.mjs` | 26-test comprehensive verification suite (`node:test`) |

---

## License

MIT
