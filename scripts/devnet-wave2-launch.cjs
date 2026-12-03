/**
 * PerpPulse Wave-2 Solana Devnet Market Seeder (Expiries: Dec 14–21, 2026)
 *
 * Launches 6 live Wave-2 Paradigm Dynamic pm-AMM markets on Solana Devnet
 * covering SOL/BTC/ETH perp digital calls, funding-rate flips, 5x liquidation shields,
 * and cross-venue OI/volatility regimes — all staying LIVE throughout the Dec 8–15 judging window.
 *
 * Usage:
 *   SOLANA_KEYPAIR_PATH=/path/to/keypair.json node scripts/devnet-wave2-launch.cjs --live
 */

const fs = require("node:fs");
const path = require("node:path");

const PROGRAM_ID_STR = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
const DEVNET_MUSDC_MINT_STR = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const DEVNET_RPC = process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com";
const MAX_MARKET_NAME_BYTES = 64;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const explorerTx = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const explorerAddr = (addr) => `https://explorer.solana.com/address/${addr}?cluster=devnet`;

function normalCdf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t) *
      Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

function priceDigitalCall(spot, strike, annualVol, tauDays, annualDrift = 0) {
  const tauYears = Math.max(1 / 365, tauDays / 365);
  const volSqrtT = annualVol * Math.sqrt(tauYears);
  const d2 = (Math.log(spot / strike) + (annualDrift - 0.5 * annualVol * annualVol) * tauYears) / volSqrtT;
  return Math.min(0.95, Math.max(0.05, normalCdf(d2)));
}

function clampName(name) {
  const clean = String(name || "").trim();
  if (Buffer.byteLength(clean, "utf8") <= MAX_MARKET_NAME_BYTES) return clean;
  let out = clean;
  while (Buffer.byteLength(out, "utf8") > MAX_MARKET_NAME_BYTES) out = out.slice(0, -1);
  return out.trimEnd();
}

async function withRetry(label, fn, maxAttempts = 4) {
  let lastErr;
  for (let a = 1; a <= maxAttempts; a++) {
    try {
      return await fn(a);
    } catch (err) {
      lastErr = err;
      console.warn(`[RETRY ${a}/${maxAttempts}] ${label}: ${err.message || err}`);
      if (a === maxAttempts) throw err;
      await sleep(1500 * a * a);
    }
  }
  throw lastErr;
}

async function fetchLiveSpots() {
  const spots = { SOL: 71.2, BTC: 59350, ETH: 1663, solFunding8hBps: -0.54, btcOiB: 6.31 };
  try {
    const hlRes = await fetch("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
      signal: AbortSignal.timeout(10_000),
    });
    if (hlRes.ok) {
      const [meta, ctxs] = await hlRes.json();
      const idxOf = (c) => (meta?.universe || []).findIndex((u) => u.name === c);
      for (const sym of ["SOL", "BTC", "ETH"]) {
        const i = idxOf(sym);
        if (i >= 0 && Number(ctxs[i]?.markPx) > 0) {
          spots[sym] = Number(ctxs[i].markPx);
          if (sym === "SOL" && Number.isFinite(Number(ctxs[i].funding))) {
            spots.solFunding8hBps = Number((Number(ctxs[i].funding) * 8 * 10_000).toFixed(4));
          }
        }
      }
    }
  } catch (e) {
    console.warn("Using fallback spots:", e.message);
  }
  return spots;
}

async function main() {
  const isLive = process.argv.includes("--live");
  const root = path.resolve(__dirname, "..");
  const depPath = path.resolve(root, "data/devnet-deployments.json");

  const spots = await fetchLiveSpots();
  console.log("Live reference telemetry:", spots);

  // Target expiries strictly in Dec 14–21, 2026 (LIVE throughout Dec 8–15 judging!)
  const nowSec = Math.floor(Date.now() / 1000);
  const targetDuration = (isoUtc) => Math.max(86400, Math.floor(Date.parse(isoUtc) / 1000) - nowSec);

  const sol80Fair = priceDigitalCall(spots.SOL, 80, 0.78, 11.5);
  const btc65kFair = priceDigitalCall(spots.BTC, 65000, 0.56, 13.5);
  const eth1850Fair = priceDigitalCall(spots.ETH, 1850, 0.68, 15.5);
  const sol62Fair = priceDigitalCall(spots.SOL, 62, 0.78, 16.5);

  const wave2Specs = [
    {
      id: "sol-w2-breakout-80",
      wave: 2,
      kind: "binary_perp_option",
      asset: "SOL",
      strikeOrThreshold: 80,
      name: clampName("SOL > $80.00 by Dec 14 (Wave-2 Pyth Digital Call)"),
      targetExpiryUtc: "2026-12-14T18:00:00Z",
      durationSecs: targetDuration("2026-12-14T18:00:00Z"),
      // Seed slightly above/below BS fair so live quant arb keeper converges the curve
      initialPriceBps: Math.min(8800, Math.max(1200, Math.round((sol80Fair + 0.045) * 10_000))),
      depositUsdc: 150,
      resolutionRule: "YES if on-chain Solana Pyth PriceUpdateV2 SOL/USD >= $80.00 at Dec 14 18:00 UTC.",
    },
    {
      id: "sol-w2-funding-flip",
      wave: 2,
      kind: "funding_flip",
      asset: "SOL",
      strikeOrThreshold: 0.5,
      name: clampName("SOL 8h Perp Funding > +0.5 bps by Dec 15 (Multi-Venue)"),
      targetExpiryUtc: "2026-12-15T18:00:00Z",
      durationSecs: targetDuration("2026-12-15T18:00:00Z"),
      initialPriceBps: 4600,
      depositUsdc: 130,
      resolutionRule: "YES if 4-venue mean SOL 8h perp funding (HL/BN/BB/OKX) > +0.50 bps at Dec 15 18:00 UTC.",
    },
    {
      id: "btc-w2-breakout-65k",
      wave: 2,
      kind: "binary_perp_option",
      asset: "BTC",
      strikeOrThreshold: 65000,
      name: clampName("BTC > $65,000 by Dec 16 (Wave-2 Liquidation-Free Call)"),
      targetExpiryUtc: "2026-12-16T18:00:00Z",
      durationSecs: targetDuration("2026-12-16T18:00:00Z"),
      initialPriceBps: Math.min(8800, Math.max(1200, Math.round((btc65kFair + 0.05) * 10_000))),
      depositUsdc: 150,
      resolutionRule: "YES if on-chain Solana Pyth PriceUpdateV2 BTC/USD >= $65,000 at Dec 16 18:00 UTC.",
    },
    {
      id: "eth-w2-breakout-1850",
      wave: 2,
      kind: "binary_perp_option",
      asset: "ETH",
      strikeOrThreshold: 1850,
      name: clampName("ETH > $1,850 by Dec 18 (Wave-2 Pyth Digital Call)"),
      targetExpiryUtc: "2026-12-18T18:00:00Z",
      durationSecs: targetDuration("2026-12-18T18:00:00Z"),
      initialPriceBps: Math.min(8800, Math.max(1200, Math.round((eth1850Fair - 0.045) * 10_000))),
      depositUsdc: 140,
      resolutionRule: "YES if on-chain Solana Pyth PriceUpdateV2 ETH/USD >= $1,850 at Dec 18 18:00 UTC.",
    },
    {
      id: "sol-w2-liq-shield-62",
      wave: 2,
      kind: "commitment_vault",
      asset: "SOL",
      strikeOrThreshold: 62,
      name: clampName("SOL Holds > $62.00 thru Dec 19 (5x Perp Liq Shield)"),
      targetExpiryUtc: "2026-12-19T18:00:00Z",
      durationSecs: targetDuration("2026-12-19T18:00:00Z"),
      initialPriceBps: Math.min(8800, Math.max(1200, Math.round((sol62Fair - 0.055) * 10_000))),
      depositUsdc: 140,
      resolutionRule: "YES if Pyth V2 SOL/USD settles >= $62.00 at Dec 19 18:00 UTC (NO shields 5x LONG perps).",
    },
    {
      id: "btc-w2-oi-vol-regime",
      wave: 2,
      kind: "oi_volatility",
      asset: "BTC",
      strikeOrThreshold: 6.5,
      name: clampName("BTC Perp OI > $6.5B & Funding > 0 bps (Dec 21)"),
      targetExpiryUtc: "2026-12-21T18:00:00Z",
      durationSecs: targetDuration("2026-12-21T18:00:00Z"),
      initialPriceBps: 5400,
      depositUsdc: 130,
      resolutionRule: "YES if HL+Bybit BTC perp OI > $6.5B and mean 8h funding > 0 bps at Dec 21 18:00 UTC.",
    },
  ];

  if (!isLive) {
    console.log(JSON.stringify({ mode: "DRY_RUN", wave2Specs }, null, 2));
    return;
  }

  const web3 = require("@solana/web3.js");
  const anchor = require("@anchor-lang/core");
  const pmAmm = require("@pm-amm/sdk");

  const kpPath = process.env.SOLANA_KEYPAIR_PATH;
  if (!kpPath || !fs.existsSync(kpPath)) {
    throw new Error("Set SOLANA_KEYPAIR_PATH to your Devnet keypair JSON (never commit secrets).");
  }
  const secret = Uint8Array.from(JSON.parse(fs.readFileSync(kpPath, "utf8")));
  const keypair = web3.Keypair.fromSecretKey(secret);
  const connection = new web3.Connection(DEVNET_RPC, {
    commitment: "confirmed",
    confirmTransactionInitialTimeout: 60_000,
  });
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(keypair), {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const client = pmAmm.PmAmmClient.fromProvider(
    provider,
    new web3.PublicKey(PROGRAM_ID_STR),
    new web3.PublicKey(DEVNET_MUSDC_MINT_STR)
  );

  const deployments = JSON.parse(fs.readFileSync(depPath, "utf8"));
  deployments.deployed = deployments.deployed || [];
  const existingById = new Map(deployments.deployed.map((m) => [m.id, m]));

  const created = [];
  for (const spec of wave2Specs) {
    if (existingById.has(spec.id)) {
      console.log(`[SKIP] Wave-2 market ${spec.id} already deployed at ${existingById.get(spec.id).marketPda}`);
      continue;
    }
    console.log(
      `Creating Wave-2 pm-AMM market: "${spec.name}" (${Buffer.byteLength(spec.name, "utf8")}B, p0=${spec.initialPriceBps}bps, ${spec.depositUsdc} mUSDC, expiry=${spec.targetExpiryUtc})...`
    );
    const res = await withRetry(`createMarket:${spec.id}`, () =>
      client.send.createMarket({
        name: spec.name,
        durationSecs: spec.durationSecs,
        initialPriceBps: spec.initialPriceBps,
        depositUsdc: spec.depositUsdc,
      })
    );
    const marketPda = typeof res.marketPda === "string" ? res.marketPda : res.marketPda.toBase58();
    const signature = typeof res.signature === "string" ? res.signature : String(res.signature);
    const rec = {
      id: spec.id,
      wave: 2,
      kind: spec.kind,
      asset: spec.asset,
      strikeOrThreshold: spec.strikeOrThreshold,
      name: spec.name,
      targetExpiryUtc: spec.targetExpiryUtc,
      durationSecs: spec.durationSecs,
      initialPriceBps: spec.initialPriceBps,
      seedUsdc: spec.depositUsdc,
      resolutionRule: spec.resolutionRule,
      marketId: res.marketId?.toString?.() ?? String(res.marketId),
      marketPda,
      signature,
      explorerMarketUrl: explorerAddr(marketPda),
      explorerTxUrl: explorerTx(signature),
      deployedAtUtc: new Date().toISOString(),
    };
    deployments.deployed.push(rec);
    deployments.wave2LaunchedAtUtc = new Date().toISOString();
    existingById.set(spec.id, rec);
    created.push(rec);
    fs.writeFileSync(depPath, JSON.stringify(deployments, null, 2) + "\n");
    console.log(`  ✓ Deployed ${spec.id}: PDA=${marketPda} | tx=${signature}`);
    await sleep(1800);
  }

  console.log(JSON.stringify({ ok: true, createdCount: created.length, totalDeployed: deployments.deployed.length, created }, null, 2));
}

main().catch((err) => {
  console.error("WAVE2_LAUNCH_FATAL:", err);
  process.exit(1);
});
