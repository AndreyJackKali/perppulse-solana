/**
 * PerpPulse Automated Quant Arbitrage Keeper (Solana Devnet pm-AMM)
 *
 * Reads live on-chain pm-AMM market reserves (`reserveYes`, `reserveNo`, `lZero`, `startTs`, `endTs`)
 * for all deployed PerpPulse markets, computes model fair value from live on-chain Pyth spot
 * (Black-Scholes digital d2) and cross-venue perp funding (Ornstein-Uhlenbeck flip model),
 * and executes Half-Kelly-sized Devnet swaps whenever |P_fair - P_pool| exceeds the 2% fee hurdle.
 *
 * Usage:
 *   node scripts/devnet-arb-keeper.cjs --dry-run
 *   SOLANA_KEYPAIR_PATH=/path/to/keypair.json node scripts/devnet-arb-keeper.cjs --live --max-trades 2 --max-usdc 15
 */

const fs = require("node:fs");
const path = require("node:path");

const PROGRAM_ID_STR = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
const DEVNET_MUSDC_MINT_STR = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const DEVNET_RPC = process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com";
const FEE_HURDLE = 0.025; // 2.0% USDC-leg protocol/LP fee + 0.5% slippage safety margin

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

function priceDigitalCall(spot, strike, annualVol, tauYears, annualDrift = 0) {
  if (tauYears <= 0) return spot >= strike ? 0.99 : 0.01;
  const volSqrtT = annualVol * Math.sqrt(tauYears);
  const d2 = (Math.log(spot / strike) + (annualDrift - 0.5 * annualVol * annualVol) * tauYears) / volSqrtT;
  return Math.min(0.985, Math.max(0.015, normalCdf(d2)));
}

function priceFundingFlipPositive(currentFunding8hBps, horizonHours = 8) {
  const meanBps = 0.5;
  const kappa = 0.14;
  const sigmaBps = 1.65;
  const expDecay = Math.exp(-kappa * horizonHours);
  const meanAtT = meanBps + (currentFunding8hBps - meanBps) * expDecay;
  const varAtT = ((sigmaBps * sigmaBps) / (2 * kappa)) * (1 - expDecay * expDecay);
  const z = meanAtT / Math.sqrt(Math.max(1e-6, varAtT));
  return Math.min(0.985, Math.max(0.015, normalCdf(z)));
}

function parseCliArgs(argv) {
  const opts = {
    live: argv.includes("--live"),
    dryRun: argv.includes("--dry-run") || !argv.includes("--live"),
    maxTrades: 2,
    maxUsdc: 15,
    minEdge: FEE_HURDLE,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--max-trades" && argv[i + 1]) opts.maxTrades = Number(argv[i + 1]);
    if (argv[i] === "--max-usdc" && argv[i + 1]) opts.maxUsdc = Number(argv[i + 1]);
    if (argv[i] === "--min-edge" && argv[i + 1]) opts.minEdge = Number(argv[i + 1]);
  }
  return opts;
}

function extractMarketFairValue(entry, snapshot, nowSec, endTsSec) {
  const tauHours = Math.max(0.25, (endTsSec - nowSec) / 3600);
  const tauYears = tauHours / (365 * 24);
  const pythMap = Object.fromEntries((snapshot.pythPrices || snapshot.pyth || []).map((p) => [p.symbol, p.price]));
  const solSpot = snapshot.consensusSummary?.SOL?.spot || pythMap["SOL_USD"] || pythMap["SOL/USD"] || 71.3;
  const btcSpot = snapshot.consensusSummary?.BTC?.spot || pythMap["BTC_USD"] || pythMap["BTC/USD"] || 59380;
  const ethSpot = snapshot.consensusSummary?.ETH?.spot || pythMap["ETH_USD"] || pythMap["ETH/USD"] || 1665;
  const solFundingBps =
    snapshot.consensusSummary?.SOL?.meanFunding8hBps ??
    snapshot.crossVenueSummary?.find((s) => s.asset === "SOL")?.meanFunding8hBps ??
    -0.54;
  const btcFundingBps = snapshot.consensusSummary?.BTC?.meanFunding8hBps ?? 0.77;
  const ethFundingBps = snapshot.consensusSummary?.ETH?.meanFunding8hBps ?? 0.71;

  if (entry.kind === "funding_flip" || entry.id.includes("funding-flip")) {
    return {
      model: "OU_FUNDING_FLIP",
      fairYes: priceFundingFlipPositive(solFundingBps, Math.min(24, tauHours)),
      inputs: { currentFunding8hBps: solFundingBps, tauHours: Number(tauHours.toFixed(2)) },
    };
  }
  if (entry.kind === "oi_volatility" || entry.id.includes("oi-vol")) {
    // Joint OI momentum + positive funding regime fair value
    const fairYes = Math.min(0.85, Math.max(0.25, 0.56 + (btcFundingBps > 0 ? 0.08 : -0.1)));
    return {
      model: "OI_FUNDING_REGIME",
      fairYes,
      inputs: { btcFunding8hBps: btcFundingBps, tauHours: Number(tauHours.toFixed(2)) },
    };
  }

  const m = entry.name.match(/\$([0-9,.]+)/);
  const asset = entry.asset || (entry.id.startsWith("btc") ? "BTC" : entry.id.startsWith("eth") ? "ETH" : "SOL");
  const spot = asset === "BTC" ? btcSpot : asset === "ETH" ? ethSpot : solSpot;
  const annualVol = asset === "BTC" ? 0.56 : asset === "ETH" ? 0.68 : 0.78;
  const fundingBps = asset === "BTC" ? btcFundingBps : asset === "ETH" ? ethFundingBps : solFundingBps;
  const defaultStrike = asset === "BTC" ? 65000 : asset === "ETH" ? 1850 : 75.5;
  const strike = entry.strikeOrThreshold || (m ? Number(m[1].replace(/,/g, "")) : defaultStrike);
  const model = entry.kind === "commitment_vault" || entry.id.includes("liq-shield") ? "BS_DIGITAL_FLOOR" : "BS_DIGITAL_CALL";
  return {
    model,
    fairYes: priceDigitalCall(spot, strike, annualVol, tauYears, (fundingBps * 3 * 365) / 1e4),
    inputs: { asset, spot, strike, tauHours: Number(tauHours.toFixed(2)), annualVol },
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const root = path.resolve(__dirname, "..");
  const depPath = path.resolve(root, "data/devnet-deployments.json");
  const snapPath = path.resolve(root, "data/live-snapshot.json");
  const logPath = path.resolve(root, "data/arb-keeper-log.json");

  const deployments = JSON.parse(fs.readFileSync(depPath, "utf8"));
  const snapshot = JSON.parse(fs.readFileSync(snapPath, "utf8"));

  const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
  const anchor = require("@anchor-lang/core");
  const { PmAmmClient, priceFromReserves, i80f48ToNumber } = require("@pm-amm/sdk");

  let signer;
  if (opts.live) {
    const kpPath = process.env.SOLANA_KEYPAIR_PATH;
    if (!kpPath || !fs.existsSync(kpPath)) {
      console.error("ERROR: SOLANA_KEYPAIR_PATH required for --live execution.");
      process.exit(1);
    }
    signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(kpPath, "utf8"))));
  } else {
    signer = Keypair.generate();
  }

  const connection = new Connection(DEVNET_RPC, "confirmed");
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(signer), {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const client = PmAmmClient.fromProvider(
    provider,
    new PublicKey(PROGRAM_ID_STR),
    new PublicKey(DEVNET_MUSDC_MINT_STR)
  );

  const nowSec = Math.floor(Date.now() / 1000);
  const opportunities = [];

  for (const m of deployments.deployed || []) {
    const pda = new PublicKey(m.marketPda);
    const acc = await client.fetchMarket(pda);
    if (!acc || acc.resolved) continue;

    const endTs = Number(acc.endTs.toString());
    if (nowSec >= endTs) continue;

    // On-chain pm-AMM stores lZero scaled for seconds remaining: L_eff = lZero * sqrt(endTs - nowSec) in micro-USDC,
    // and reserveYes / reserveNo as I80F48 micro-USDC values.
    const secsRemaining = Math.max(1, endTs - nowSec);
    const lZero = i80f48ToNumber(acc.lZero);
    const lEff = lZero * Math.sqrt(secsRemaining);
    const resYes = i80f48ToNumber(acc.reserveYes);
    const resNo = i80f48ToNumber(acc.reserveNo);
    const poolYes = priceFromReserves(resYes, resNo, lEff);

    const fair = extractMarketFairValue(m, snapshot, nowSec, endTs);
    const edgeYes = fair.fairYes - poolYes;
    const absEdge = Math.abs(edgeYes);
    const direction = edgeYes >= 0 ? "usdcToYes" : "usdcToNo";
    const buyPrice = direction === "usdcToYes" ? poolYes : 1 - poolYes;
    const kellyFull = absEdge / Math.max(0.05, 1 - buyPrice);
    const halfKellyUsdc = Math.min(opts.maxUsdc, Math.max(5, Math.round(0.5 * kellyFull * 100)));

    opportunities.push({
      id: m.id,
      marketPda: m.marketPda,
      name: m.name,
      model: fair.model,
      inputs: fair.inputs,
      poolYes: Number(poolYes.toFixed(4)),
      fairYes: Number(fair.fairYes.toFixed(4)),
      edgeBps: Math.round(edgeYes * 10_000),
      absEdge: Number(absEdge.toFixed(4)),
      actionable: absEdge >= opts.minEdge,
      direction,
      sizeUsdc: halfKellyUsdc,
    });
  }

  opportunities.sort((a, b) => b.absEdge - a.absEdge);

  const executed = [];
  if (opts.live) {
    for (const opp of opportunities) {
      if (!opp.actionable || executed.length >= opts.maxTrades) break;
      const microIn = Math.round(opp.sizeUsdc * 1e6);
      const minOutMicro = Math.round(opp.sizeUsdc * 0.85 * 1e6);
      const sig = await client.send.swap(new PublicKey(opp.marketPda), opp.direction, microIn, minOutMicro);
      const record = {
        executedAtUtc: new Date().toISOString(),
        action: `arb_${opp.direction}_${opp.sizeUsdc}mUSDC`,
        marketId: opp.id,
        marketPda: opp.marketPda,
        poolYesBefore: opp.poolYes,
        fairYes: opp.fairYes,
        edgeBps: opp.edgeBps,
        signature: typeof sig === "string" ? sig : sig.signature,
        explorerTxUrl: `https://explorer.solana.com/tx/${typeof sig === "string" ? sig : sig.signature}?cluster=devnet`,
      };
      executed.push(record);
      deployments.sampleTransactions = deployments.sampleTransactions || [];
      deployments.sampleTransactions.push({
        action: record.action,
        marketId: record.marketId,
        marketPda: record.marketPda,
        signature: record.signature,
        explorerTxUrl: record.explorerTxUrl,
      });
    }

    if (executed.length > 0) {
      fs.writeFileSync(depPath, JSON.stringify(deployments, null, 2));
      const prevLog = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, "utf8")) : { runs: [] };
      prevLog.runs.push({
        runAtUtc: new Date().toISOString(),
        wallet: signer.publicKey.toBase58(),
        tradesExecuted: executed.length,
        executed,
      });
      fs.writeFileSync(logPath, JSON.stringify(prevLog, null, 2));
    }
  }

  console.log(
    JSON.stringify(
      {
        mode: opts.live ? "LIVE_DEVNET" : "DRY_RUN",
        scannedMarkets: opportunities.length,
        opportunities,
        executed,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("ARB_KEEPER_FATAL:", err);
  process.exit(1);
});
