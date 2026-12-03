import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareLvrAcrossPrices,
  effectiveLiquidity,
  impliedPriceFromReserves,
  invariantResidual,
  normalCdf,
  normalInvCdf,
  normalPdf,
  poolValue,
  quoteSwapWithFee,
  reservesAtPrice,
  simulateDynamicDcSchedule,
} from "../src/math/pmAmmMath.ts";
import {
  computePerpHedgePlan,
  evaluatePerpPmArb,
  priceDigitalPerpOption,
  priceFundingFlipMarket,
} from "../src/math/perpOptionPricer.ts";
import {
  decodePythPriceUpdateV2,
  fetchDevnetPmAmmHealth,
  fetchOnChainPythPrices,
  PM_AMM_PROGRAM_ID,
} from "../src/feeds/liveMarketConnector.ts";
import {
  buildFlagshipMarketTemplates,
  buildSafeSwapPayload,
  fromMicroUsdc,
  toMicroUsdc,
} from "../src/solana/pmAmmAdapter.ts";
import {
  buildDevnetFaucetRequest,
  buildOrderTransactionPreview,
  decodeBase58,
  detectInjectedSolanaWallets,
  encodeBase58,
  generateDevnetBurnerWallet,
  requestDevnetFaucetFunding,
  signWithBurnerWallet,
  verifyEd25519Signature,
} from "../src/solana/walletModule.ts";
import {
  buildSignedDryRunSwapTransactionV0,
  COMPUTE_BUDGET_PROGRAM_ID,
  computeAnchorDiscriminator,
  decodeCompactU16,
  deserializeVersionedTransactionV0,
  encodeCompactU16,
  SPL_MEMO_V2_PROGRAM_ID,
  verifyVersionedTransactionOffline,
} from "../src/solana/solanaTxBuilder.ts";
import {
  buildSignedDryRunResolutionTxV0,
  evaluatePythResolution,
} from "../src/solana/pythResolver.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");

// ============================================================================
// Core 8 Baseline Tests
// ============================================================================

test("1. Normal CDF / Inverse CDF round-trip accuracy < 1e-6", () => {
  for (const p of [0.01, 0.05, 0.25, 0.5, 0.75, 0.95, 0.99]) {
    const z = normalInvCdf(p);
    const pBack = normalCdf(z);
    assert.ok(Math.abs(pBack - p) < 1e-6, `Round-trip failed for p=${p}: got ${pBack}`);
  }
  assert.ok(Math.abs(normalPdf(0) - 0.3989422804) < 1e-7);
});

test("2. Paradigm pm-AMM invariant holds to < 1e-9 across all prices", () => {
  const lEff = effectiveLiquidity(1000, 0.64); // 800
  assert.equal(lEff, 800);
  for (const p of [0.05, 0.15, 0.35, 0.5, 0.65, 0.85, 0.95]) {
    const { xYes, yNo } = reservesAtPrice(p, lEff);
    const res = invariantResidual(xYes, yNo, lEff);
    assert.ok(Math.abs(res) < 1e-9, `Invariant residual too large at p=${p}: ${res}`);
    const pImplied = impliedPriceFromReserves(xYes, yNo, lEff);
    assert.ok(Math.abs(pImplied - p) < 1e-6, `Price recovery mismatch at p=${p}: ${pImplied}`);
    assert.ok(poolValue(p, lEff) > 0);
  }
});

test("3. Dynamic pm-AMM exhibits strictly uniform LVR/V across prices vs non-uniform CPMM & LMSR", () => {
  const pts = compareLvrAcrossPrices([0.1, 0.3, 0.5, 0.7, 0.9], 0.5, 1000);
  const pmRates = pts.map((pt) => pt.pmAmmLvrPerValue);
  const spreadPm = Math.max(...pmRates) - Math.min(...pmRates);
  assert.ok(spreadPm < 1e-12, `Expected uniform pm-AMM LVR/V, got spread ${spreadPm}`);
  assert.ok(pts[0].cpmmLvrPerValue > pts[2].cpmmLvrPerValue * 2);
});

test("4. 2% fee semantics: USDC-leg swaps pay 2% fee; YES<->NO is 0% fee", () => {
  const buyYes = quoteSwapWithFee(0.4, 500, "usdcToYes", 100);
  assert.ok(Math.abs(buyYes.feeUsdc - 2.0) < 1e-9);
  assert.ok(buyYes.amountOut > 100, "Buying YES at 0.40 must yield > 100 YES tokens");
  assert.ok(buyYes.priceAfter > buyYes.priceBefore, "Buying YES must move YES price up");

  const yesToNo = quoteSwapWithFee(0.5, 500, "yesToNo", 50);
  assert.equal(yesToNo.feeUsdc, 0);
  assert.ok(yesToNo.amountOut > 40 && yesToNo.amountOut < 50);

  const sellYes = quoteSwapWithFee(0.6, 500, "yesToUsdc", 50);
  assert.ok(sellYes.feeUsdc > 0);
  assert.ok(sellYes.priceAfter < sellYes.priceBefore);
});

test("5. Dynamic dC_t accrual schedule preserves E[W_T] = W_0 / 2 at expiry", () => {
  const sched = simulateDynamicDcSchedule(1000, 10);
  assert.equal(sched[0].lEffRatio, 1);
  assert.equal(sched[sched.length - 1].lEffRatio, 0);
  assert.equal(sched[sched.length - 1].expectedLpWealthWithArbUsdc, 500);
  assert.equal(sched[sched.length - 1].cumulativeReleasedPairsUsdc, 1000);
});

test("6. Digital perp option pricer, funding flip model, arb detector, and perp hedge sizing", () => {
  const atm = priceDigitalPerpOption({
    spotPrice: 70,
    strikePrice: 70,
    annualVol: 0.75,
    hoursToExpiry: 24,
  });
  assert.ok(atm.fairProbYes > 0.47 && atm.fairProbYes < 0.51);
  assert.ok(atm.digitalDelta > 0);

  const fundingPos = priceFundingFlipMarket({ currentFundingBps8h: 2.0, thresholdBps8h: 0 });
  const fundingNeg = priceFundingFlipMarket({ currentFundingBps8h: -2.0, thresholdBps8h: 0 });
  assert.ok(fundingPos.fairProbYes > 0.75);
  assert.ok(fundingNeg.fairProbYes < 0.35);

  const arb = evaluatePerpPmArb({
    fairProbYes: 0.62,
    poolProbYes: 0.45,
    poolLiquidityLeff: 400,
    bankrollUsdc: 1000,
  });
  assert.equal(arb.recommendedSide, "YES");
  assert.ok(arb.netEdgeBps > 1000);
  assert.ok(arb.suggestedUsdcSize > 0 && arb.expectedValueUsdc > 0);

  const hedge = computePerpHedgePlan({
    perpNotionalUsdc: 5000,
    leverage: 5,
    side: "LONG",
    protectionFraction: 0.5,
    hedgeTokenPrice: 0.25,
  });
  assert.equal(hedge.marginUsdc, 1000);
  assert.equal(hedge.hedgeTokenSide, "NO");
  assert.ok(hedge.hedgeCostUsdc > 125 && hedge.hedgeCostUsdc < 130);
});

test("7. pm-AMM adapter micro-USDC conversion & flagship market generation", () => {
  assert.equal(toMicroUsdc(12.345678), 12345678n);
  assert.equal(fromMicroUsdc(5_000_000n), 5);
  const templates = buildFlagshipMarketTemplates({
    SOL: 70,
    BTC: 60000,
    ETH: 2200,
    solFunding8hBps: -0.5,
  });
  assert.equal(templates.length, 4);
  const payload = buildSafeSwapPayload({
    marketPda: "TestMarketPda",
    poolPriceYes: 0.4,
    poolLiquidityLeff: 400,
    direction: "usdcToYes",
    amountInHuman: 50,
  });
  assert.equal(payload.amountInMicro, "50000000");
  assert.ok(BigInt(payload.minOutputMicro) > 50_000_000n);
});

test("8. Pyth PriceUpdateV2 synthetic Borsh decode + live Solana RPC smoke check", async () => {
  const buf = Buffer.alloc(134);
  buf.writeUInt8(1, 40); // Full verification level -> offset 41
  buf.writeBigInt64LE(6967360000n, 41 + 32); // 69.6736 * 1e8
  buf.writeBigUInt64LE(1740000n, 41 + 40);
  buf.writeInt32LE(-8, 41 + 48);
  buf.writeBigInt64LE(1795944903n, 41 + 52);
  buf.writeBigInt64LE(6965000000n, 41 + 68);
  const decoded = decodePythPriceUpdateV2(buf.toString("base64"), "SOL_USD", "TestAcc");
  assert.equal(decoded.price, 69.6736);
  assert.equal(decoded.verificationLevel, "Full");

  const [pyth, devnet] = await Promise.all([fetchOnChainPythPrices(), fetchDevnetPmAmmHealth()]);
  assert.ok(pyth.length >= 2, "Expected >=2 live Pyth feeds from Solana RPC");
  assert.ok(pyth[0].price > 1, "Expected valid live SOL/USD price");
  assert.equal(devnet.programExecutable, true);
  assert.ok(devnet.v2MarketAccountCount > 100);
});

// ============================================================================
// Expanded Production & Edge-Case Tests (9 - 18)
// ============================================================================

test("9. pm-AMM dynamic time-decay monotonicity: L_eff & pool value shrink monotonically toward expiry", () => {
  const fracs = [1.0, 0.81, 0.64, 0.36, 0.16, 0.04, 0.01];
  let prevL = Infinity;
  let prevV = Infinity;
  for (const frac of fracs) {
    const lEff = effectiveLiquidity(1000, frac);
    const val = poolValue(0.45, lEff);
    const { xYes, yNo } = reservesAtPrice(0.45, lEff);
    assert.ok(lEff < prevL, `L_eff must strictly decrease as remainingFrac drops: ${frac}`);
    assert.ok(val < prevV, `Pool value V(P) must strictly decrease with L_eff: ${frac}`);
    assert.ok(Math.abs(invariantResidual(xYes, yNo, lEff)) < 1e-9);
    prevL = lEff;
    prevV = val;
  }
  // Clamping out-of-range remaining fractions safely
  assert.equal(effectiveLiquidity(1000, -0.5), 0);
  assert.equal(effectiveLiquidity(1000, 1.8), 1000);
});

test("10. pm-AMM zero-arbitrage bounds: round-trip swaps cannot mint free USDC and prices stay in (0, 1)", () => {
  // Round-trip 100 USDC -> YES -> USDC must strictly lose at least ~4% (two 2% fee legs + curve spread)
  const leg1 = quoteSwapWithFee(0.45, 500, "usdcToYes", 100);
  const leg2 = quoteSwapWithFee(leg1.priceAfter, 500, "yesToUsdc", leg1.amountOut);
  assert.ok(leg2.amountOut < 96.5, `Round-trip USDC must lose fees; got ${leg2.amountOut}`);
  assert.ok(leg2.amountOut > 90, `Round-trip output sanity bound failed: ${leg2.amountOut}`);

  // Pure curve 0%-fee round-trip YES -> NO -> YES must recover exact starting YES tokens (zero leakage)
  const swap1 = quoteSwapWithFee(0.55, 600, "yesToNo", 80);
  const swap2 = quoteSwapWithFee(swap1.priceAfter, 600, "noToYes", swap1.amountOut);
  assert.equal(swap1.feeUsdc, 0);
  assert.equal(swap2.feeUsdc, 0);
  assert.ok(Math.abs(swap2.amountOut - 80) < 1e-6, `0%-fee round-trip drift: ${swap2.amountOut}`);
  assert.ok(swap1.priceAfter > 0 && swap1.priceAfter < 1);
  assert.ok(swap2.priceAfter > 0 && swap2.priceAfter < 1);
});

test("11. pm-AMM extreme size slippage: tiny clip vs 5x L_eff whale trade monotonicity & guards", () => {
  const sizes = [0.01, 1, 25, 250, 1000, 2500];
  let prevImpact = -1;
  let prevEffPx = 0;
  for (const sz of sizes) {
    const q = quoteSwapWithFee(0.4, 500, "usdcToYes", sz, 50);
    assert.ok(q.amountOut > 0 && Number.isFinite(q.amountOut));
    assert.ok(q.minOutWithSlippage < q.amountOut);
    assert.ok(q.priceImpactBps > prevImpact, `Price impact must increase strictly at size=${sz}`);
    assert.ok(q.effectiveAvgPrice >= prevEffPx, `Avg fill price must rise monotonically at size=${sz}`);
    assert.ok(q.priceAfter > 0 && q.priceAfter < 1);
    prevImpact = q.priceImpactBps;
    prevEffPx = q.effectiveAvgPrice;
  }
  assert.throws(() => quoteSwapWithFee(0.5, 500, "usdcToYes", 0), RangeError);
  assert.throws(() => quoteSwapWithFee(0.5, 500, "usdcToYes", -10), RangeError);
});

test("12. Black-Scholes digital perp option edge cases: deep ITM/OTM bounds, expiry & drift sensitivity", () => {
  const deepItm = priceDigitalPerpOption({ spotPrice: 200, strikePrice: 50, annualVol: 0.5, hoursToExpiry: 12 });
  const deepOtm = priceDigitalPerpOption({ spotPrice: 50, strikePrice: 200, annualVol: 0.5, hoursToExpiry: 12 });
  assert.equal(deepItm.fairProbYes, 0.995);
  assert.equal(deepOtm.fairProbYes, 0.005);

  // Positive funding drift raises call probability vs negative drift
  const driftPos = priceDigitalPerpOption({
    spotPrice: 70,
    strikePrice: 70,
    annualVol: 0.7,
    hoursToExpiry: 168,
    annualFundingDrift: 0.4,
  });
  const driftNeg = priceDigitalPerpOption({
    spotPrice: 70,
    strikePrice: 70,
    annualVol: 0.7,
    hoursToExpiry: 168,
    annualFundingDrift: -0.4,
  });
  assert.ok(driftPos.fairProbYes > driftNeg.fairProbYes);

  // Ultra-short expiry OTM call approaches lower clamp faster than 30-day call
  const shortOtm = priceDigitalPerpOption({ spotPrice: 68, strikePrice: 75, annualVol: 0.75, hoursToExpiry: 0.5 });
  const longOtm = priceDigitalPerpOption({ spotPrice: 68, strikePrice: 75, annualVol: 0.75, hoursToExpiry: 720 });
  assert.ok(shortOtm.fairProbYes < longOtm.fairProbYes);

  // Input validation
  assert.throws(() => priceDigitalPerpOption({ spotPrice: 0, strikePrice: 70, annualVol: 0.5, hoursToExpiry: 24 }), RangeError);
  assert.throws(() => priceDigitalPerpOption({ spotPrice: 70, strikePrice: 70, annualVol: 0, hoursToExpiry: 24 }), RangeError);
});

test("13. OU funding-flip edge cases: mean-reversion toward +0.50 bps & volatility dispersion", () => {
  // Deeply negative current funding (-4 bps) mean-reverts upward as periodsRemaining grows
  const near = priceFundingFlipMarket({ currentFundingBps8h: -4.0, thresholdBps8h: 0, periodsRemaining: 1 });
  const far = priceFundingFlipMarket({ currentFundingBps8h: -4.0, thresholdBps8h: 0, periodsRemaining: 12 });
  assert.ok(far.fairProbYes > near.fairProbYes, "Longer horizon should mean-revert closer to +0.50 bps");

  // Higher funding volatility pulls extreme odds closer to 0.5
  const lowVol = priceFundingFlipMarket({ currentFundingBps8h: 3.0, thresholdBps8h: 0, fundingVolBps8h: 0.4 });
  const highVol = priceFundingFlipMarket({ currentFundingBps8h: 3.0, thresholdBps8h: 0, fundingVolBps8h: 3.0 });
  assert.ok(lowVol.fairProbYes > highVol.fairProbYes);
  assert.ok(lowVol.fairProbYes <= 0.99 && near.fairProbYes >= 0.01);
});

test("14. Pyth PriceUpdateV2 Borsh parser edge cases: Partial verification level (offset 42), exponents & short buffers", () => {
  // Partial verification level: tag = 0 at byte 40, num_signatures = 5 at byte 41 -> feed_id starts at offset 42
  const buf = Buffer.alloc(136);
  buf.writeUInt8(0, 40); // Partial
  buf.writeUInt8(5, 41); // num_signatures
  buf.writeBigInt64LE(1652820000n, 42 + 32); // 1652.82 * 1e6
  buf.writeBigUInt64LE(150000n, 42 + 40);
  buf.writeInt32LE(-6, 42 + 48);
  buf.writeBigInt64LE(1795950000n, 42 + 52);
  buf.writeBigInt64LE(1650000000n, 42 + 68);

  const decoded = decodePythPriceUpdateV2(buf.toString("base64"), "ETH_USD", "EthTestAcc");
  assert.equal(decoded.verificationLevel, "Partial");
  assert.equal(decoded.exponent, -6);
  assert.equal(decoded.price, 1652.82);
  assert.equal(decoded.confidence, 0.15);
  assert.equal(decoded.emaPrice, 1650);

  // Truncated buffer must throw cleanly
  const shortBuf = Buffer.alloc(80).toString("base64");
  assert.throws(() => decodePythPriceUpdateV2(shortBuf, "SOL_USD", "BadAcc"), /too short/);
});

test("15. WebCrypto Ed25519 burner wallet: Base58 round-trip, keypair generation, sign/verify & tamper rejection", async () => {
  // Base58 leading-zero preservation check
  const sampleBytes = new Uint8Array([0, 0, 1, 2, 3, 255, 128, 64]);
  const b58 = encodeBase58(sampleBytes);
  assert.ok(b58.startsWith("11"));
  assert.deepEqual(decodeBase58(b58), sampleBytes);
  assert.throws(() => decodeBase58("Invalid0OIlChars!"), RangeError);

  // Live ephemeral WebCrypto Ed25519 wallet
  const wallet = await generateDevnetBurnerWallet();
  assert.equal(wallet.kind, "BURNER_DEVNET");
  assert.equal(wallet.publicKeyBytes.length, 32);
  assert.deepEqual(decodeBase58(wallet.publicKeyBase58), wallet.publicKeyBytes);

  const payload = JSON.stringify({ market: "sol-24h-breakout", side: "usdcToYes", amount: 50 });
  const sig = await signWithBurnerWallet(wallet, payload);
  assert.equal(sig.signatureBytes.length, 64);

  const valid = await verifyEd25519Signature({
    publicKeyBase58: wallet.publicKeyBase58,
    message: payload,
    signatureBase58: sig.signatureBase58,
  });
  assert.equal(valid, true);

  // Tampered message MUST fail verification
  const tampered = await verifyEd25519Signature({
    publicKeyBase58: wallet.publicKeyBase58,
    message: payload + " ",
    signatureBase58: sig.signatureBase58,
  });
  assert.equal(tampered, false);
});

test("16. Standard Solana wallet adapter detection & 1-click Devnet faucet dry-run builder", async () => {
  const emptyAdapters = detectInjectedSolanaWallets({});
  assert.equal(emptyAdapters.length, 3);
  assert.ok(emptyAdapters.every((a) => !a.installed && a.readyState === "NotDetected"));

  const detected = detectInjectedSolanaWallets({
    phantom: { solana: { isPhantom: true } },
    solflare: { isSolflare: true },
    backpack: { isBackpack: true },
  });
  assert.ok(detected.every((a) => a.installed && a.readyState === "Installed"));

  const wallet = await generateDevnetBurnerWallet();
  const faucetSpec = buildDevnetFaucetRequest(wallet.publicKeyBase58);
  assert.equal(faucetSpec.pmAmmFaucetBody.wallet, wallet.publicKeyBase58);
  assert.equal(faucetSpec.expectedGrant.mUsdc, 1000);
  assert.equal(faucetSpec.expectedGrant.sol, 0.2);

  const dryRes = await requestDevnetFaucetFunding(wallet.publicKeyBase58, { dryRun: true });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);

  assert.throws(() => buildDevnetFaucetRequest("1111"), RangeError);
});

test("17. Devnet Order Transaction Preview builder enforces exact micro-USDC units & zero-liquidation metadata", async () => {
  const wallet = await generateDevnetBurnerWallet();
  const preview = buildOrderTransactionPreview({
    signerPublicKey: wallet.publicKeyBase58,
    walletMode: "BURNER_DEVNET",
    marketPda: "DEVNET_SOL_24H_BREAKOUT",
    marketName: "SOL > $72.00 in 24h",
    poolPriceYes: 0.4,
    poolLiquidityLeff: 400,
    direction: "usdcToYes",
    amountInHuman: 50,
    slippageBps: 75,
  });

  assert.equal(preview.programId, PM_AMM_PROGRAM_ID);
  assert.equal(preview.payload.amountInMicro, "50000000");
  assert.ok(BigInt(preview.payload.minOutputMicro) > 50_000_000n);
  assert.equal(preview.zeroLiquidationGuarantee, true);
  assert.equal(preview.maxLossUsdc, 50);
  assert.ok(preview.impliedLeverage > 2.0);
});

test("18. Local UI & 12-Asset Live Snapshot HTTP smoke test (ephemeral localhost port)", async () => {
  const html = readFileSync(resolve(PROJECT_ROOT, "ui/index.html"), "utf8");
  const snapRaw = readFileSync(resolve(PROJECT_ROOT, "data/live-snapshot.json"), "utf8");

  const server = http.createServer((req, res) => {
    if (req.url === "/ui/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    } else if (req.url === "/data/live-snapshot.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(snapRaw);
    } else {
      res.writeHead(404);
      res.end("Not found");
    }
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    const [uiRes, snapRes] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/ui/index.html`),
      fetch(`http://127.0.0.1:${port}/data/live-snapshot.json`),
    ]);
    assert.equal(uiRes.status, 200);
    assert.equal(snapRes.status, 200);

    const uiText = await uiRes.text();
    assert.ok(uiText.includes(PM_AMM_PROGRAM_ID), "UI must reference pm-AMM program ID");
    assert.ok(uiText.includes("Generate Burner Wallet"), "UI must expose Burner Wallet generator");
    assert.ok(uiText.includes("Half-Kelly"), "UI must include Half-Kelly sizing widget");
    assert.ok(uiText.includes("5x Perp Shield"), "UI must include 5x Perp Shield simulator");
    assert.ok(uiText.includes("svg-invariant"), "UI must render pm-AMM invariant SVG");
    assert.ok(uiText.includes("Devnet Order Ticket"), "UI must include Devnet Order Ticket");

    const snap = await snapRes.json();
    const uniqueAssets = new Set(snap.perpFeeds.map((f) => f.symbol));
    assert.ok(uniqueAssets.size >= 12, `Expected >=12 live perp assets in snapshot, got ${uniqueAssets.size}`);
    assert.equal(snap.devnetHealth.programId, PM_AMM_PROGRAM_ID);
    assert.ok(snap.markets.length >= 10, `Expected >=10 deployed Devnet markets in snapshot, got ${snap.markets.length}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ============================================================================
// Solana VersionedTransaction (v0) Wire Layer & Pyth Oracle Resolver Tests (19 - 26)
// ============================================================================

test("19. Solana compact-u16 shortvec round-trip encoding across 1-, 2-, and 3-byte boundaries", () => {
  for (const val of [0, 1, 127, 128, 255, 16383, 16384, 65535]) {
    const encoded = encodeCompactU16(val);
    const [decoded, bytesRead] = decodeCompactU16(encoded, 0);
    assert.equal(decoded, val);
    assert.equal(bytesRead, encoded.length);
  }
  assert.throws(() => encodeCompactU16(-1), RangeError);
  assert.throws(() => encodeCompactU16(70000), RangeError);
});

test("20. Anchor 8-byte SHA-256 instruction discriminators match canonical Anchor spec", async () => {
  const swapDisc = await computeAnchorDiscriminator("swap");
  assert.equal(swapDisc.length, 8);
  const swapHex = Array.from(swapDisc)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  // Canonical sha256("global:swap")[0..8] === f8c69e91e17587c8
  assert.equal(swapHex, "f8c69e91e17587c8");

  const resolveDisc = await computeAnchorDiscriminator("resolve_market");
  assert.equal(resolveDisc.length, 8);
  assert.notDeepEqual(swapDisc, resolveDisc);
});

test("21. Solana VersionedTransaction (v0) swap tx offline build, wire round-trip & Ed25519 verification", async () => {
  const wallet = await generateDevnetBurnerWallet();
  const res = await buildSignedDryRunSwapTransactionV0({
    wallet,
    marketId: "sol-24h-breakout",
    poolPriceYes: 0.38,
    poolLiquidityLeff: 345,
    direction: "usdcToYes",
    amountInHuman: 50,
    slippageBps: 75,
  });

  assert.equal(res.signedTx.version, "v0");
  assert.equal(res.signedTx.broadcasted, false);
  assert.equal(res.verified, true);
  assert.equal(res.discriminatorHex, "f8c69e91e17587c8");
  assert.equal(res.amountInMicro, "50000000");
  assert.ok(res.signedTx.wireByteLength > 250 && res.signedTx.wireByteLength < 1232, "Must fit Solana 1232B MTU");

  const decoded = deserializeVersionedTransactionV0(res.signedTx.wireBytes);
  assert.equal(decoded.version, 0);
  assert.equal(decoded.signatures.length, 1);
  assert.equal(decoded.instructionCount, 4); // CU limit, CU price, pm-AMM swap, SPL Memo v2
  assert.equal(decoded.staticAccountKeys[0], wallet.publicKeyBase58);
  assert.ok(decoded.staticAccountKeys.includes(PM_AMM_PROGRAM_ID));
  assert.ok(decoded.staticAccountKeys.includes(COMPUTE_BUDGET_PROGRAM_ID));
  assert.ok(decoded.staticAccountKeys.includes(SPL_MEMO_V2_PROGRAM_ID));
  assert.equal(decoded.addressTableLookupCount, 0);

  // Tampering a single byte in the serialized wire message MUST fail Ed25519 verification
  const tampered = Uint8Array.from(res.signedTx.wireBytes);
  tampered[tampered.length - 5] ^= 0x01;
  const tamperedCheck = await verifyVersionedTransactionOffline(tampered);
  assert.equal(tamperedCheck.valid, false);
});

test("22. Pyth Oracle Resolver: YES & NO settlement attestations with deterministic SHA-256 proofs", async () => {
  const basePyth = {
    symbol: "SOL_USD",
    account: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
    feedIdHex: "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    price: 73.25,
    confidence: 0.02,
    exponent: -8,
    publishTime: 1796131800,
    emaPrice: 73.1,
    verificationLevel: "Full",
  };

  const attYes = await evaluatePythResolution({
    marketId: "sol-24h-breakout",
    marketPda: PM_AMM_PROGRAM_ID,
    strikePrice: 71.5,
    pythPrice: basePyth,
    evaluationTs: 1796131810,
  });
  assert.equal(attYes.outcome, "YES");
  assert.equal(attYes.outcomeCode, 1);
  assert.equal(attYes.attestationSha256Hex.length, 64);
  assert.ok(attYes.memoReceipt.startsWith("PERPPULSE_RESOLVE:v1|mkt=sol-24h-breakout|out=YES|"));

  const attNo = await evaluatePythResolution({
    marketId: "sol-24h-breakout",
    marketPda: PM_AMM_PROGRAM_ID,
    strikePrice: 75.0,
    pythPrice: basePyth,
    evaluationTs: 1796131810,
  });
  assert.equal(attNo.outcome, "NO");
  assert.equal(attNo.outcomeCode, 0);
});

test("23. Pyth Oracle Resolver guards reject stale, wide-confidence, and Partial-verification feeds", async () => {
  const validPyth = {
    symbol: "SOL_USD",
    account: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
    feedIdHex: "0xef0d8b6f",
    price: 70.0,
    confidence: 0.02,
    exponent: -8,
    publishTime: 1796131800,
    emaPrice: 70.0,
    verificationLevel: "Full",
  };

  // 1) Stale (>120s)
  await assert.rejects(
    evaluatePythResolution({
      marketId: "m1",
      marketPda: PM_AMM_PROGRAM_ID,
      strikePrice: 70,
      pythPrice: validPyth,
      evaluationTs: 1796132500,
    }),
    /stale/
  );

  // 2) Wide confidence interval (>50 bps)
  await assert.rejects(
    evaluatePythResolution({
      marketId: "m1",
      marketPda: PM_AMM_PROGRAM_ID,
      strikePrice: 70,
      pythPrice: { ...validPyth, confidence: 1.5 },
      evaluationTs: 1796131805,
    }),
    /confidence interval too wide/
  );

  // 3) Partial verification rejected under strict Full policy
  await assert.rejects(
    evaluatePythResolution({
      marketId: "m1",
      marketPda: PM_AMM_PROGRAM_ID,
      strikePrice: 70,
      pythPrice: { ...validPyth, verificationLevel: "Partial" },
      evaluationTs: 1796131805,
    }),
    /verificationLevel/
  );
});

test("24. Pyth Oracle Resolution VersionedTransaction (v0) builds & verifies offline with 0 broadcast", async () => {
  const resolver = await generateDevnetBurnerWallet();
  const att = await evaluatePythResolution({
    marketId: "btc-72h-digital",
    marketPda: PM_AMM_PROGRAM_ID,
    strikePrice: 61000,
    pythPrice: {
      symbol: "BTC_USD",
      account: "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo",
      feedIdHex: "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
      price: 62500,
      confidence: 12,
      exponent: -8,
      publishTime: 1796131800,
      emaPrice: 62400,
      verificationLevel: "Full",
    },
    evaluationTs: 1796131805,
  });

  const built = await buildSignedDryRunResolutionTxV0({
    resolverWallet: resolver,
    attestation: att,
  });
  assert.equal(built.verified, true);
  assert.equal(built.signedTx.broadcasted, false);
  assert.equal(built.resolveDiscriminatorHex.length, 16);
  const decoded = deserializeVersionedTransactionV0(built.signedTx.wireBytes);
  assert.equal(decoded.instructionCount, 3); // CU limit, resolve_market, SPL Memo v2
  assert.ok(decoded.staticAccountKeys.includes("4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo"));
});

test("25. Demo narration script & launch artifacts integrity check", () => {
  const narration = JSON.parse(
    readFileSync(resolve(PROJECT_ROOT, "scripts/demo_narration.json"), "utf8")
  );
  assert.equal(narration.scenes.length, 6);
  assert.equal(narration.resolution.width, 1280);
  assert.equal(narration.resolution.height, 720);
  assert.equal(narration.voice, "en-US-GuyNeural");

  const readme = readFileSync(resolve(PROJECT_ROOT, "README.md"), "utf8");
  const bootstrap = readFileSync(resolve(PROJECT_ROOT, "scripts/devnet-bootstrap.cjs"), "utf8");
  assert.ok(readme.includes(PM_AMM_PROGRAM_ID));
  assert.ok(bootstrap.includes(PM_AMM_PROGRAM_ID));
  assert.ok(bootstrap.includes("devnet-deployments.json"));
});

test("26. UI v0.3 includes VersionedTransaction v0 builder, Pyth Oracle Resolution Kit & dC_t LP chart", () => {
  const html = readFileSync(resolve(PROJECT_ROOT, "ui/index.html"), "utf8");
  assert.ok(html.includes("v0.3 Launch-Ready"));
  assert.ok(html.includes("buildBrowserVersionedTxV0"));
  assert.ok(html.includes("Trustless Pyth PriceUpdateV2 Oracle Resolution Kit"));
  assert.ok(html.includes("svg-dc-schedule"));
  assert.ok(html.includes("data:image/svg+xml"), "Inline favicon prevents 404 console error");
});

test("27. Wave-2 Devnet traction manifest integrity: >=10 markets, >=6 Wave-2 Dec 14-21, >=50 unique Devnet txs", () => {
  const dep = JSON.parse(readFileSync(resolve(PROJECT_ROOT, "data/devnet-deployments.json"), "utf8"));
  assert.equal(dep.network, "solana-devnet");
  assert.equal(dep.programId, PM_AMM_PROGRAM_ID);
  assert.ok(dep.deployed.length >= 10, `Expected >=10 deployed markets, got ${dep.deployed.length}`);
  const wave2 = dep.deployed.filter((m) => m.wave === 2);
  assert.ok(wave2.length >= 6, `Expected >=6 Wave-2 markets, got ${wave2.length}`);
  for (const m of wave2) {
    assert.ok(m.targetExpiryUtc >= "2026-12-14T00:00:00Z" && m.targetExpiryUtc <= "2026-12-22T00:00:00Z", `Wave-2 expiry out of Dec 14-21 range: ${m.targetExpiryUtc}`);
    assert.ok(m.explorerMarketUrl.includes("?cluster=devnet"));
  }
  const uniqueSigs = new Set([
    ...dep.deployed.map((m) => m.signature),
    ...dep.sampleTransactions.map((t) => t.signature),
    ...(dep.settlementTransactions || []).map((s) => s.signature),
  ]);
  assert.ok(uniqueSigs.size >= 50, `Expected >=50 unique verified Devnet txs, got ${uniqueSigs.size}`);
});

test("28. Full end-to-end settlement audit log includes Pyth PriceUpdateV2 + SPL Memo v2 proof & zero residuals", () => {
  const log = JSON.parse(readFileSync(resolve(PROJECT_ROOT, "data/settlement-log.json"), "utf8"));
  assert.ok(log.settlements.length >= 2, `Expected >=2 settled markets, got ${log.settlements.length}`);
  const pythSettle = log.settlements.find((s) => s.marketId === "sol-24h-breakout");
  assert.ok(pythSettle, "Expected Market #1 Pyth V2 settlement record");
  assert.equal(pythSettle.resolvedAfter, true);
  assert.equal(pythSettle.balancesAfter.yesMicro, 0);
  assert.equal(pythSettle.balancesAfter.noMicro, 0);
  assert.ok(pythSettle.oracle.attestation.memoReceipt.startsWith("PERPPULSE_RESOLVE:v1|mkt=sol-24h-breakout|out=NO|"));
  assert.equal(pythSettle.oracle.pythPrice.verificationLevel, "Full");
  assert.ok(pythSettle.mUsdcDelta > 200, "Expected >200 mUSDC redeemed from Market #1 settlement");
});

test("29. Live snapshot markets expose all 6 Wave-2 Devnet markets first with on-chain reserves & settled proofs", () => {
  const snap = JSON.parse(readFileSync(resolve(PROJECT_ROOT, "data/live-snapshot.json"), "utf8"));
  assert.ok(snap.markets.length >= 10, `Expected >=10 markets, got ${snap.markets.length}`);
  const firstSix = snap.markets.slice(0, 6);
  for (const m of firstSix) {
    assert.equal(m.wave, 2, `Expected Wave-2 market in top 6, got ${m.id}`);
    assert.equal(m.status, "LIVE_WAVE2");
    assert.ok(m.marketPda && m.marketPda.length >= 32, `Missing marketPda on ${m.id}`);
    assert.ok(m.poolProbYes > 0 && m.poolProbYes < 1, `Expected live on-chain poolProbYes in (0,1) for ${m.id}`);
    assert.equal(m.onChainSynced, true, `Expected on-chain sync for ${m.id}`);
  }
  const settled = snap.markets.filter((m) => m.status === "SETTLED");
  assert.ok(settled.length >= 2, `Expected >=2 settled markets in snapshot, got ${settled.length}`);
  assert.ok(settled.some((m) => m.id === "sol-24h-breakout" && m.settlement?.memoReceipt?.startsWith("PERPPULSE_RESOLVE:v1|")));
});

test("30. UI exposes Wave-2 market filter tabs, judge video quick-links & verified Pyth settlement receipt", () => {
  for (const rel of ["index.html", "ui/index.html"]) {
    const html = readFileSync(resolve(PROJECT_ROOT, rel), "utf8");
    assert.ok(html.includes("Wave-2 Live"), `${rel} missing Wave-2 Live badge/tab`);
    assert.ok(html.includes("market-filter-tabs"), `${rel} missing market filter tabs`);
    assert.ok(html.includes("demo.mp4"), `${rel} missing pitch video quick link`);
    assert.ok(html.includes("tech-walkthrough.mp4"), `${rel} missing technical walkthrough quick link`);
    assert.ok(html.includes("pyth-settled-receipt"), `${rel} missing verified Pyth settlement receipt panel`);
  }
});
