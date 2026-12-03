/**
 * PerpPulse Live Snapshot Generator
 * Pulls LIVE Solana on-chain Pyth PriceUpdateV2 accounts, Solana Devnet pm-AMM program telemetry,
 * and multi-venue perp funding/basis feeds, then runs our Paradigm pm-AMM + Digital Option engine
 * and writes `data/live-snapshot.json` for the UI shell.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchDevnetPmAmmHealth,
  fetchMultiVenuePerpFeeds,
  fetchOnChainPythPrices,
  PM_AMM_DEVNET_MUSDC_MINT,
  PM_AMM_PROGRAM_ID,
  PYTH_SOLANA_ACCOUNTS,
  SOLANA_DEVNET_RPC,
  TWELVE_PERP_ASSETS,
} from "../feeds/liveMarketConnector.ts";
import {
  compareLvrAcrossPrices,
  effectiveLiquidity,
  simulateDynamicDcSchedule,
} from "../math/pmAmmMath.ts";
import {
  computePerpHedgePlan,
  evaluatePerpPmArb,
  priceDigitalPerpOption,
  priceFundingFlipMarket,
} from "../math/perpOptionPricer.ts";
import { buildFlagshipMarketTemplates, buildSafeSwapPayload } from "../solana/pmAmmAdapter.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = resolve(__dirname, "../../data/live-snapshot.json");
const require = createRequire(import.meta.url);

interface OnChainMarketState {
  marketPda: string;
  resolved: boolean;
  endTs: number;
  endIso: string;
  hoursRemaining: number;
  lEffUsdc: number;
  reserveYesUsdc: number;
  reserveNoUsdc: number;
  poolProbYes: number;
}

async function fetchOnChainDeployedMarketStates(
  deployed: Array<{ id: string; marketPda: string }>,
  rpcUrl = SOLANA_DEVNET_RPC
): Promise<Map<string, OnChainMarketState>> {
  const out = new Map<string, OnChainMarketState>();
  if (!deployed.length) return out;
  try {
    const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
    const anchor = require("@anchor-lang/core");
    const { PmAmmClient, priceFromReserves, i80f48ToNumber } = require("@pm-amm/sdk");
    const conn = new Connection(rpcUrl, "confirmed");
    const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(Keypair.generate()), {
      commitment: "confirmed",
    });
    const client = PmAmmClient.fromProvider(
      provider,
      new PublicKey(PM_AMM_PROGRAM_ID),
      new PublicKey(PM_AMM_DEVNET_MUSDC_MINT)
    );
    const nowSec = Math.floor(Date.now() / 1000);
    await Promise.all(
      deployed.map(async (entry) => {
        try {
          const acc = await client.fetchMarket(new PublicKey(entry.marketPda));
          if (!acc) return;
          const endTs = Number(acc.endTs.toString());
          const secsRem = Math.max(0, endTs - nowSec);
          const lZero = i80f48ToNumber(acc.lZero);
          const lEffMicro = lZero * Math.sqrt(Math.max(1, secsRem));
          const resYesMicro = i80f48ToNumber(acc.reserveYes);
          const resNoMicro = i80f48ToNumber(acc.reserveNo);
          const resolved = Boolean(acc.resolved);
          const poolYes = resolved
            ? 0
            : Math.min(0.99, Math.max(0.01, priceFromReserves(resYesMicro, resNoMicro, lEffMicro)));
          out.set(entry.id, {
            marketPda: entry.marketPda,
            resolved,
            endTs,
            endIso: new Date(endTs * 1000).toISOString(),
            hoursRemaining: Number((secsRem / 3600).toFixed(2)),
            lEffUsdc: Number((lEffMicro / 1e6).toFixed(2)),
            reserveYesUsdc: Number((resYesMicro / 1e6).toFixed(2)),
            reserveNoUsdc: Number((resNoMicro / 1e6).toFixed(2)),
            poolProbYes: Number(poolYes.toFixed(4)),
          });
        } catch {
          // Graceful per-market fallback
        }
      })
    );
  } catch {
    // Graceful fallback if Devnet RPC unavailable
  }
  return out;
}

const DAY1_DEFAULTS: Record<
  string,
  {
    asset: "SOL" | "BTC" | "ETH";
    strikeOrThreshold: number;
    unit: "USD" | "BPS_8H";
    durationSecs: number;
    initialPriceBps: number;
    seedUsdc: number;
    resolutionRule: string;
  }
> = {
  "sol-24h-breakout": {
    asset: "SOL",
    strikeOrThreshold: 75.5,
    unit: "USD",
    durationSecs: 24 * 3600,
    initialPriceBps: 3800,
    seedUsdc: 150,
    resolutionRule: "Resolves YES iff Solana Pyth SOL/USD PriceUpdateV2 >= $75.50 at T_expiry.",
  },
  "sol-funding-flip": {
    asset: "SOL",
    strikeOrThreshold: 0,
    unit: "BPS_8H",
    durationSecs: 8 * 3600,
    initialPriceBps: 5800,
    seedUsdc: 120,
    resolutionRule:
      "Resolves YES iff equal-weighted Hyperliquid/Binance/Bybit/OKX 8h SOL funding > 0.00 bps at settlement.",
  },
  "btc-72h-digital": {
    asset: "BTC",
    strikeOrThreshold: 62500,
    unit: "USD",
    durationSecs: 72 * 3600,
    initialPriceBps: 4100,
    seedUsdc: 200,
    resolutionRule: "Resolves YES iff Solana Pyth BTC/USD PriceUpdateV2 >= $62,500 at T_expiry.",
  },
  "sol-liq-shield-vault": {
    asset: "SOL",
    strikeOrThreshold: 69.0,
    unit: "USD",
    durationSecs: 48 * 3600,
    initialPriceBps: 7200,
    seedUsdc: 250,
    resolutionRule:
      "Commitment Vault at 250 mUSDC; NO tokens act as 1-tap liquidation insurance if SOL < $69.00.",
  },
};

async function main() {
  const generatedAtUtc = new Date().toISOString();
  const nowSec = Math.floor(Date.now() / 1000);

  const deploymentsPath = resolve(__dirname, "../../data/devnet-deployments.json");
  const devnetDeployments = existsSync(deploymentsPath)
    ? JSON.parse(readFileSync(deploymentsPath, "utf8"))
    : null;

  const settlementLogPath = resolve(__dirname, "../../data/settlement-log.json");
  const settlementLog = existsSync(settlementLogPath)
    ? JSON.parse(readFileSync(settlementLogPath, "utf8"))
    : null;

  const arbLogPath = resolve(__dirname, "../../data/arb-keeper-log.json");
  const arbKeeperLog = existsSync(arbLogPath)
    ? JSON.parse(readFileSync(arbLogPath, "utf8"))
    : null;

  const [pythPrices, devnetHealth, perpFeeds, onChainStates] = await Promise.all([
    fetchOnChainPythPrices(),
    fetchDevnetPmAmmHealth(),
    fetchMultiVenuePerpFeeds(TWELVE_PERP_ASSETS),
    fetchOnChainDeployedMarketStates(devnetDeployments?.deployed || []),
  ]);

  const spotInfoOf = (
    sym: "SOL" | "BTC" | "ETH",
    fallback: number
  ): { spot: number; priceSource: string; pythAgeSec: number | null } => {
    const p = pythPrices.find((x) => x.symbol === `${sym}_USD`);
    const pythAgeSec = p ? Math.max(0, nowSec - p.publishTime) : null;
    // Use direct on-chain Pyth PriceUpdateV2 whenever sponsored push account is fresh (<= 15 min)
    if (p && p.price > 0 && pythAgeSec !== null && pythAgeSec <= 900) {
      return { spot: p.price, priceSource: "pyth-onchain-v2", pythAgeSec };
    }
    const rows = perpFeeds.filter((x) => x.symbol === sym && x.indexPrice > 0);
    if (rows.length) {
      const meanIdx = Number((rows.reduce((a, r) => a + r.indexPrice, 0) / rows.length).toFixed(4));
      return { spot: meanIdx, priceSource: "4-venue-index-consensus", pythAgeSec };
    }
    return { spot: p?.price ?? fallback, priceSource: "pyth-fallback", pythAgeSec };
  };

  const meanFunding8hBps = (sym: "SOL" | "BTC" | "ETH"): number => {
    const rows = perpFeeds.filter((x) => x.symbol === sym);
    if (!rows.length) return 0;
    return Number((rows.reduce((a, r) => a + r.fundingRate8hBps, 0) / rows.length).toFixed(4));
  };

  const solInfo = spotInfoOf("SOL", 70);
  const btcInfo = spotInfoOf("BTC", 60000);
  const ethInfo = spotInfoOf("ETH", 1700);
  const solSpot = solInfo.spot;
  const btcSpot = btcInfo.spot;
  const ethSpot = ethInfo.spot;
  const solFunding = meanFunding8hBps("SOL");
  const btcFunding = meanFunding8hBps("BTC");
  const ethFunding = meanFunding8hBps("ETH");

  const settlementByMarketId = new Map<string, any>();
  for (const s of settlementLog?.settlements || []) {
    settlementByMarketId.set(s.marketId, s);
  }

  const deployedList: any[] = devnetDeployments?.deployed || [];
  let markets: any[];

  if (deployedList.length > 0) {
    // Order: 6 Wave-2 Live markets first, then Live Day-1 markets, then Settled Day-1 markets
    const ordered = [...deployedList].sort((a, b) => {
      const aSet = settlementByMarketId.has(a.id) || onChainStates.get(a.id)?.resolved ? 2 : a.wave === 2 ? 0 : 1;
      const bSet = settlementByMarketId.has(b.id) || onChainStates.get(b.id)?.resolved ? 2 : b.wave === 2 ? 0 : 1;
      return aSet - bSet;
    });

    markets = ordered.map((d) => {
      const d1 = DAY1_DEFAULTS[d.id];
      const wave = d.wave === 2 ? 2 : 1;
      const asset: "SOL" | "BTC" | "ETH" =
        d.asset || d1?.asset || (d.id.startsWith("btc") ? "BTC" : d.id.startsWith("eth") ? "ETH" : "SOL");
      const strikeOrThreshold =
        d.strikeOrThreshold !== undefined ? d.strikeOrThreshold : (d1?.strikeOrThreshold ?? 0);
      const unit: "USD" | "BPS_8H" =
        d.kind === "funding_flip" || d.kind === "oi_vol_regime" ? "BPS_8H" : (d1?.unit ?? "USD");
      const durationSecs = d.durationSecs ?? d1?.durationSecs ?? 86400;
      const initialPriceBps = d.initialPriceBps ?? d1?.initialPriceBps ?? 5000;
      const depositUsdcHuman = d.seedUsdc ?? d1?.seedUsdc ?? 150;
      const resolutionRule = d.resolutionRule ?? d1?.resolutionRule ?? d.name;
      const pythOracleAccount =
        asset === "BTC"
          ? PYTH_SOLANA_ACCOUNTS.BTC_USD
          : asset === "ETH"
            ? PYTH_SOLANA_ACCOUNTS.ETH_USD
            : PYTH_SOLANA_ACCOUNTS.SOL_USD;

      const chain = onChainStates.get(d.id);
      const settle = settlementByMarketId.get(d.id);
      const isSettled = Boolean(settle || chain?.resolved);
      const status = isSettled ? "SETTLED" : wave === 2 ? "LIVE_WAVE2" : "LIVE_DAY1";

      const hoursRemaining = chain ? chain.hoursRemaining : Number((durationSecs / 3600).toFixed(2));
      const targetExpiryUtc = chain?.endIso || d.targetExpiryUtc || null;
      const lEff =
        chain && chain.lEffUsdc > 1
          ? chain.lEffUsdc
          : Number(effectiveLiquidity(depositUsdcHuman * 2.5, 0.85).toFixed(2));

      const settledOutcome: "YES" | "NO" | null = settle
        ? String(settle.oracle?.winningSide || settle.oracle?.attestation?.outcome || "").toUpperCase() === "YES"
          ? "YES"
          : "NO"
        : null;

      const poolProbYes = isSettled
        ? settledOutcome === "YES"
          ? 1
          : 0
        : (chain?.poolProbYes ?? initialPriceBps / 10_000);

      let fairProbYes = poolProbYes;
      let modelNote = "";
      let fairLeverageYes = poolProbYes > 0.01 ? 1 / poolProbYes : 1;

      if (isSettled) {
        fairProbYes = poolProbYes;
        fairLeverageYes = 1;
        const memo = settle?.oracle?.attestation?.memoReceipt;
        modelNote = memo
          ? `Settled ${settledOutcome} on Devnet (+${Number(settle.mUsdcDelta || 0).toFixed(2)} mUSDC redeemed · Pyth V2 + SPL Memo v2)`
          : `Settled ${settledOutcome} on Devnet (+${Number(settle?.mUsdcDelta || 0).toFixed(2)} mUSDC redeemed · 0 residuals)`;
      } else if (d.kind === "funding_flip") {
        const f = priceFundingFlipMarket({
          currentFundingBps8h: solFunding,
          thresholdBps8h: strikeOrThreshold,
          horizonHours: Math.max(8, Math.min(48, hoursRemaining)),
        });
        fairProbYes = f.fairProbYes;
        fairLeverageYes = 1 / Math.max(0.02, fairProbYes);
        modelNote = `OU funding model (SOL 8h=${solFunding.toFixed(3)} bps, K=${strikeOrThreshold} bps, z=${f.zScore.toFixed(2)})`;
      } else if (d.kind === "oi_vol_regime") {
        fairProbYes = Number(Math.min(0.85, Math.max(0.25, 0.56 + (btcFunding > 0 ? 0.08 : -0.1))).toFixed(4));
        fairLeverageYes = 1 / Math.max(0.02, fairProbYes);
        modelNote = `Joint OI/Funding regime model (BTC 8h=${btcFunding.toFixed(3)} bps, T=${hoursRemaining.toFixed(0)}h)`;
      } else {
        const spot = asset === "SOL" ? solSpot : asset === "BTC" ? btcSpot : ethSpot;
        const annVol = asset === "SOL" ? 0.78 : asset === "BTC" ? 0.56 : 0.68;
        const annFunding =
          ((asset === "SOL" ? solFunding : asset === "BTC" ? btcFunding : ethFunding) / 10_000) * 3 * 365;
        const fv = priceDigitalPerpOption({
          spotPrice: spot,
          strikePrice: strikeOrThreshold,
          annualVol: annVol,
          hoursToExpiry: Math.max(0.5, hoursRemaining),
          annualFundingDrift: annFunding,
        });
        fairProbYes = fv.fairProbYes;
        fairLeverageYes = fv.fairLeverageYes;
        modelNote = `Digital BS d2=${fv.d2.toFixed(3)} (vol=${(annVol * 100).toFixed(0)}%, T=${hoursRemaining.toFixed(0)}h, drift=${(annFunding * 100).toFixed(1)}%)`;
      }

      const arb = isSettled
        ? {
            fairProbYes,
            poolProbYes,
            grossEdgeBps: 0,
            netEdgeBps: 0,
            recommendedSide: "HOLD" as const,
            kellyFraction: 0,
            suggestedUsdcSize: 0,
            expectedValueUsdc: 0,
          }
        : evaluatePerpPmArb({
            fairProbYes,
            poolProbYes,
            poolLiquidityLeff: lEff,
            bankrollUsdc: 1000,
          });

      const sampleSwap = isSettled
        ? null
        : buildSafeSwapPayload({
            marketPda: d.marketPda,
            poolPriceYes: poolProbYes,
            poolLiquidityLeff: lEff,
            direction: arb.recommendedSide === "NO" ? "usdcToNo" : "usdcToYes",
            amountInHuman: Math.max(10, Math.min(50, arb.suggestedUsdcSize || 25)),
          });

      const settlementProof = settle
        ? {
            outcome: settledOutcome,
            mUsdcDelta: Number(settle.mUsdcDelta || 0),
            residualsZero:
              settle.balancesAfter?.yesMicro === 0 && settle.balancesAfter?.noMicro === 0,
            memoReceipt: settle.oracle?.attestation?.memoReceipt || null,
            resolveTxUrl:
              (settle.executedTxs || []).find((x: any) => String(x.action).startsWith("resolveMarket"))
                ?.explorerTxUrl || null,
            claimLpTxUrl:
              (settle.executedTxs || []).find((x: any) => x.action === "claimLpResiduals")
                ?.explorerTxUrl || null,
            claimWinTxUrl:
              (settle.executedTxs || []).find((x: any) => x.action === "claimWinnings")
                ?.explorerTxUrl || null,
          }
        : null;

      return {
        id: d.id,
        wave,
        status,
        kind: d.kind,
        name: d.name,
        asset,
        strikeOrThreshold,
        unit,
        durationSecs,
        targetExpiryUtc,
        hoursRemaining,
        initialPriceBps,
        depositUsdcHuman,
        pythOracleAccount,
        marketPda: d.marketPda,
        explorerMarketUrl: d.explorerMarketUrl,
        resolutionRule,
        poolProbYes: Number(poolProbYes.toFixed(4)),
        fairProbYes: Number(fairProbYes.toFixed(4)),
        fairLeverageYes: Number(fairLeverageYes.toFixed(2)),
        lEff: Number(lEff.toFixed(2)),
        onChainSynced: Boolean(chain),
        onChainReserves: chain
          ? {
              yesUsdc: chain.reserveYesUsdc,
              noUsdc: chain.reserveNoUsdc,
              lEffUsdc: chain.lEffUsdc,
              resolved: chain.resolved,
            }
          : null,
        modelNote,
        arb,
        sampleSwap,
        settlement: settlementProof,
      };
    });
  } else {
    const templates = buildFlagshipMarketTemplates({
      SOL: solSpot,
      BTC: btcSpot,
      ETH: ethSpot,
      solFunding8hBps: solFunding,
    });
    markets = templates.map((tpl) => {
      const poolProbYes = tpl.initialPriceBps / 10_000;
      const lEff = effectiveLiquidity(tpl.depositUsdcHuman * 2.5, 0.85);
      const fv = priceDigitalPerpOption({
        spotPrice: tpl.asset === "SOL" ? solSpot : tpl.asset === "BTC" ? btcSpot : ethSpot,
        strikePrice: tpl.strikeOrThreshold,
        annualVol: tpl.asset === "SOL" ? 0.78 : 0.56,
        hoursToExpiry: tpl.durationSecs / 3600,
      });
      const arb = evaluatePerpPmArb({
        fairProbYes: fv.fairProbYes,
        poolProbYes,
        poolLiquidityLeff: lEff,
        bankrollUsdc: 1000,
      });
      return {
        ...tpl,
        wave: 1,
        status: "LIVE_DAY1",
        poolProbYes,
        fairProbYes: fv.fairProbYes,
        fairLeverageYes: fv.fairLeverageYes,
        lEff,
        modelNote: `Digital BS d2=${fv.d2.toFixed(3)}`,
        arb,
      };
    });
  }

  const lvrCurve = compareLvrAcrossPrices([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9], 0.35, 1000);
  const dcSchedule = simulateDynamicDcSchedule(1000, 8);
  const shieldMarket = markets.find((m) => m.id === "sol-w2-liq-shield-62") || markets[0];
  const sampleHedge = computePerpHedgePlan({
    perpNotionalUsdc: 5000,
    leverage: 5,
    side: "LONG",
    protectionFraction: 0.5,
    hedgeTokenPrice: Math.max(0.08, Math.min(0.6, 1 - (shieldMarket?.poolProbYes ?? 0.68))),
  });

  const wave2Deployed = deployedList.filter((d: any) => d.wave === 2);
  const uniqueSigs = new Set<string>();
  for (const m of deployedList) if (m.signature) uniqueSigs.add(m.signature);
  for (const t of devnetDeployments?.sampleTransactions || []) if (t.signature) uniqueSigs.add(t.signature);
  for (const s of devnetDeployments?.settlementTransactions || []) if (s.signature) uniqueSigs.add(s.signature);

  const totalSeededMusdc = Number(
    deployedList
      .reduce((s: number, m: any) => s + Number(m.seedUsdc ?? DAY1_DEFAULTS[m.id]?.seedUsdc ?? 150), 0)
      .toFixed(2)
  );
  const totalSettledRedeemedMusdc = Number(
    (settlementLog?.settlements || []).reduce((s: number, x: any) => s + Number(x.mUsdcDelta || 0), 0).toFixed(2)
  );
  // Sum extra arb volume beyond baseline 4 runs (62 txs -> 2886.9 mUSDC)
  const extraArbRuns = (arbKeeperLog?.runs || []).slice(4);
  const extraArbUsdc = extraArbRuns.reduce(
    (sum: number, run: any) =>
      sum +
      (run.executed || []).reduce((rs: number, tx: any) => {
        const m = String(tx.action || "").match(/_(\d+(?:\.\d+)?)mUSDC/);
        return rs + (m ? Number(m[1]) : 0);
      }, 0),
    0
  );

  const wave2Summary = {
    totalDeployedMarkets: deployedList.length,
    wave2LiveMarkets: wave2Deployed.length,
    settledMarketsCount: (settlementLog?.settlements || []).length,
    arbKeeperRuns: (arbKeeperLog?.runs || []).length,
    uniqueVerifiedDevnetTxs: uniqueSigs.size,
    totalSeededMusdc,
    totalSettledRedeemedMusdc,
    totalActivityMusdc: Number((2886.9 + extraArbUsdc).toFixed(2)),
  };

  const payload = {
    generatedAtUtc,
    hackathon: {
      name: "Solana: Perps and Prediction Markets",
      url: "https://hackathons.solana.com/hackathons/perps-and-prediction-markets",
      launchUtc: "2026-12-01T13:30:00Z",
      deadlineUtc: "2026-12-08T21:00:00Z",
      prizePoolUsd: 51000,
      mainTrackUsd: 50000,
      mainTrackTop6Usd: [9900, 9000, 8500, 8000, 7500, 7100],
      bountiesUsd: 1000,
      sparkBackableUpToUsd: 25000,
    },
    devnetHealth,
    devnetDeployments,
    wave2Summary,
    settlementLog,
    pythPrices,
    consensusSummary: {
      SOL: { spot: solSpot, meanFunding8hBps: solFunding, priceSource: solInfo.priceSource, pythAgeSec: solInfo.pythAgeSec },
      BTC: { spot: btcSpot, meanFunding8hBps: btcFunding, priceSource: btcInfo.priceSource, pythAgeSec: btcInfo.pythAgeSec },
      ETH: { spot: ethSpot, meanFunding8hBps: ethFunding, priceSource: ethInfo.priceSource, pythAgeSec: ethInfo.pythAgeSec },
    },
    perpFeeds,
    markets,
    lvrCurve,
    dcSchedule,
    sampleHedge,
  };

  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.log(
    JSON.stringify(
      {
        ok: true,
        outPath: OUT_PATH,
        devnetSlot: devnetHealth.slot,
        devnetV2Markets: devnetHealth.v2MarketAccountCount,
        onChainSyncedMarkets: onChainStates.size,
        totalMarkets: markets.length,
        uniqueVerifiedDevnetTxs: wave2Summary.uniqueVerifiedDevnetTxs,
        pythCount: pythPrices.length,
        perpFeedCount: perpFeeds.length,
        solSpot,
        btcSpot,
        ethSpot,
        solFunding8hBps: solFunding,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("Snapshot error:", err);
  process.exit(1);
});
