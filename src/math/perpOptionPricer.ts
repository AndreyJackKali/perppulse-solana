/**
 * Perp-to-Prediction-Market Fair-Value, Arbitrage & Hedge Engine
 * Bridges live perpetual swap mark/index/funding feeds with Paradigm pm-AMM pools.
 */

import { normalCdf, normalPdf, PM_AMM_USDC_FEE_BPS, quoteSwapWithFee } from "./pmAmmMath.ts";

export interface DigitalOptionInput {
  spotPrice: number;
  strikePrice: number;
  /** Annualized implied or realized volatility (e.g. 0.75 = 75%) */
  annualVol: number;
  /** Time to expiry in hours */
  hoursToExpiry: number;
  /** Annualized perp funding drift (e.g. +0.10 = +10% APR) */
  annualFundingDrift?: number;
}

export interface DigitalOptionFairValue {
  fairProbYes: number;
  fairProbNo: number;
  d2: number;
  /** Digital delta: dP_fair / dS (change in probability per $1 move in underlying) */
  digitalDelta: number;
  /** Implied breakeven leverage multiple if buying YES at fair value: 1 / P_fair */
  fairLeverageYes: number;
  fairLeverageNo: number;
}

/**
 * Cash-or-nothing digital call probability under risk-neutral perp drift:
 *   P(S_T > K) = Phi(d2),  d2 = (ln(S/K) + (mu - 0.5*sigma^2)*T) / (sigma * sqrt(T))
 */
export function priceDigitalPerpOption(input: DigitalOptionInput): DigitalOptionFairValue {
  const { spotPrice, strikePrice, annualVol, hoursToExpiry, annualFundingDrift = 0 } = input;
  if (spotPrice <= 0 || strikePrice <= 0) throw new RangeError("Prices must be positive");
  if (annualVol <= 0) throw new RangeError("Volatility must be positive");

  const tYears = Math.max(hoursToExpiry, 1e-6) / 8760;
  const sqrtT = Math.sqrt(tYears);
  const d2 =
    (Math.log(spotPrice / strikePrice) +
      (annualFundingDrift - 0.5 * annualVol * annualVol) * tYears) /
    (annualVol * sqrtT);

  const fairProbYes = Math.min(0.995, Math.max(0.005, normalCdf(d2)));
  const fairProbNo = 1 - fairProbYes;
  const digitalDelta = normalPdf(d2) / (spotPrice * annualVol * sqrtT);

  return {
    fairProbYes,
    fairProbNo,
    d2,
    digitalDelta,
    fairLeverageYes: 1 / fairProbYes,
    fairLeverageNo: 1 / fairProbNo,
  };
}

/**
 * Probability that average/next 8h perpetual funding rate prints above `thresholdBps`
 * given current cross-venue mean funding (bps per 8h), dispersion/vol, and mean-reversion.
 */
export function priceFundingFlipMarket(params: {
  currentFundingBps8h: number;
  thresholdBps8h: number;
  fundingVolBps8h?: number;
  periodsRemaining?: number;
}): { fairProbYes: number; zScore: number } {
  const {
    currentFundingBps8h,
    thresholdBps8h,
    fundingVolBps8h = 0.85,
    periodsRemaining = 1,
  } = params;
  // Mild OU mean-reversion toward +0.50 bps baseline funding over remaining 8h windows
  const longRunMeanBps = 0.5;
  const decay = Math.exp(-0.22 * Math.max(0.1, periodsRemaining));
  const expectedFunding = longRunMeanBps + (currentFundingBps8h - longRunMeanBps) * decay;
  const std = Math.max(0.15, fundingVolBps8h * Math.sqrt(Math.max(0.25, periodsRemaining)));
  const zScore = (expectedFunding - thresholdBps8h) / std;
  const fairProbYes = Math.min(0.99, Math.max(0.01, normalCdf(zScore)));
  return { fairProbYes, zScore };
}

export interface ArbSignal {
  recommendedSide: "YES" | "NO" | "HOLD";
  fairProbYes: number;
  poolProbYes: number;
  grossEdgeBps: number;
  netEdgeBps: number;
  halfKellyFraction: number;
  suggestedUsdcSize: number;
  expectedValueUsdc: number;
}

/**
 * Evaluate net-of-2%-fee arbitrage edge between perp-implied fair probability and pm-AMM pool price.
 */
export function evaluatePerpPmArb(params: {
  fairProbYes: number;
  poolProbYes: number;
  poolLiquidityLeff: number;
  bankrollUsdc: number;
  maxPositionFraction?: number;
}): ArbSignal {
  const {
    fairProbYes,
    poolProbYes,
    poolLiquidityLeff,
    bankrollUsdc,
    maxPositionFraction = 0.25,
  } = params;

  const feeFrac = PM_AMM_USDC_FEE_BPS / 10_000;
  const diff = fairProbYes - poolProbYes;
  const grossEdgeBps = Math.abs(diff) * 10_000;

  // Buying YES at poolProbYes costs poolProbYes / (1 - feeFrac) effective USDC per $1 payout
  const buyYesCost = poolProbYes / (1 - feeFrac);
  const buyNoCost = (1 - poolProbYes) / (1 - feeFrac);
  const evPerDollarYes = fairProbYes / buyYesCost - 1;
  const evPerDollarNo = (1 - fairProbYes) / buyNoCost - 1;

  let recommendedSide: "YES" | "NO" | "HOLD" = "HOLD";
  let netEdgeFrac = 0;
  let winProb = 0.5;
  let effectiveCost = 0.5;

  if (evPerDollarYes > 0.01 && evPerDollarYes >= evPerDollarNo) {
    recommendedSide = "YES";
    netEdgeFrac = fairProbYes - buyYesCost;
    winProb = fairProbYes;
    effectiveCost = buyYesCost;
  } else if (evPerDollarNo > 0.01) {
    recommendedSide = "NO";
    netEdgeFrac = 1 - fairProbYes - buyNoCost;
    winProb = 1 - fairProbYes;
    effectiveCost = buyNoCost;
  }

  if (recommendedSide === "HOLD") {
    return {
      recommendedSide: "HOLD",
      fairProbYes,
      poolProbYes,
      grossEdgeBps,
      netEdgeBps: 0,
      halfKellyFraction: 0,
      suggestedUsdcSize: 0,
      expectedValueUsdc: 0,
    };
  }

  // Binary Kelly fraction f* = (p - c) / (1 - c); use conservative Half-Kelly capped at maxPositionFraction
  const fullKelly = Math.max(0, (winProb - effectiveCost) / Math.max(0.01, 1 - effectiveCost));
  const halfKellyFraction = Math.min(maxPositionFraction, 0.5 * fullKelly);
  const rawSize = bankrollUsdc * halfKellyFraction;
  // Cap size so price impact stays below half the net edge
  const maxImpactSize = Math.max(5, poolLiquidityLeff * Math.abs(netEdgeFrac) * 0.5);
  const suggestedUsdcSize = Math.min(rawSize, maxImpactSize);

  const quote = quoteSwapWithFee(
    poolProbYes,
    poolLiquidityLeff,
    recommendedSide === "YES" ? "usdcToYes" : "usdcToNo",
    Math.max(1, suggestedUsdcSize)
  );
  const expectedValueUsdc = quote.amountOut * winProb - Math.max(1, suggestedUsdcSize);

  return {
    recommendedSide,
    fairProbYes,
    poolProbYes,
    grossEdgeBps,
    netEdgeBps: netEdgeFrac * 10_000,
    halfKellyFraction,
    suggestedUsdcSize: Number(suggestedUsdcSize.toFixed(2)),
    expectedValueUsdc: Number(expectedValueUsdc.toFixed(2)),
  };
}

/**
 * Compute perp-trader liquidation / funding hedge sizing using binary outcome tokens.
 * E.g. a 5x LONG SOL perp trader with $1,000 margin faces liquidation near strike K_liq:
 * buying NO tokens on "SOL > K_liq" pays $1 per token on crash, capping net portfolio loss.
 */
export function computePerpHedgePlan(params: {
  perpNotionalUsdc: number;
  leverage: number;
  side: "LONG" | "SHORT";
  protectionFraction: number; // e.g. 0.5 = recover 50% of margin if stop/strike breaches
  hedgeTokenPrice: number;
}): {
  marginUsdc: number;
  targetPayoutUsdc: number;
  hedgeCostUsdc: number;
  hedgeTokenSide: "NO" | "YES";
  effectiveNetLeverage: number;
} {
  const marginUsdc = params.perpNotionalUsdc / params.leverage;
  const targetPayoutUsdc = marginUsdc * params.protectionFraction;
  const hedgeCostUsdc = targetPayoutUsdc * (params.hedgeTokenPrice / (1 - PM_AMM_USDC_FEE_BPS / 10_000));
  const hedgeTokenSide = params.side === "LONG" ? "NO" : "YES";
  const effectiveNetLeverage = params.perpNotionalUsdc / (marginUsdc + hedgeCostUsdc);
  return {
    marginUsdc: Number(marginUsdc.toFixed(2)),
    targetPayoutUsdc: Number(targetPayoutUsdc.toFixed(2)),
    hedgeCostUsdc: Number(hedgeCostUsdc.toFixed(2)),
    hedgeTokenSide,
    effectiveNetLeverage: Number(effectiveNetLeverage.toFixed(2)),
  };
}
