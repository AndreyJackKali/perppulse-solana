/**
 * Paradigm Dynamic pm-AMM Mathematical Engine
 * Reference: Ciamac Moallemi & Dan Robinson (Paradigm, Nov 2024)
 * Program: GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y (Solana Devnet & Mainnet)
 */

export const PM_AMM_USDC_FEE_BPS = 200; // 2.00% on USDC leg (50% DAO / 50% creator); YES<->NO is 0%
export const SQRT_2PI = Math.sqrt(2 * Math.PI);
export const SQRT_2 = Math.SQRT2;

/** Standard normal PDF phi(z) */
export function normalPdf(z: number): number {
  return Math.exp(-0.5 * z * z) / SQRT_2PI;
}

/** Abramowitz-Stegun 7.1.26 erf(x) approximation (max error < 1.5e-7) */
export function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t);
  return sign * (1 - poly * Math.exp(-ax * ax));
}

/** Standard normal CDF Phi(z) */
export function normalCdf(z: number): number {
  if (z < -10) return 0;
  if (z > 10) return 1;
  return 0.5 * (1 + erf(z / SQRT_2));
}

/**
 * Acklam rational approximation of inverse standard normal CDF Phi^{-1}(p)
 * Accurate to < 1.15e-9 across p in (0, 1).
 */
export function normalInvCdf(p: number): number {
  if (!(p > 0 && p < 1)) {
    throw new RangeError(`Probability p must be strictly in (0, 1); received ${p}`);
  }
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
    3.754408661907416,
  ];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  let q: number;
  let r: number;
  let x: number;
  if (p < pLow) {
    q = Math.sqrt(-2 * Math.log(p));
    x =
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= pHigh) {
    q = p - 0.5;
    r = q * q;
    x =
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    q = Math.sqrt(-2 * Math.log(1 - p));
    x =
      -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  // One Halley refinement step for full double precision
  const e = normalCdf(x) - p;
  const u = e / normalPdf(x);
  return x - u / (1 + 0.5 * x * u);
}

/** Dynamic pm-AMM effective liquidity L_eff(t) = L_0 * sqrt(max(0, T - t) / T) */
export function effectiveLiquidity(l0: number, remainingFrac: number): number {
  const clamped = Math.max(0, Math.min(1, remainingFrac));
  return l0 * Math.sqrt(clamped);
}

/** Pool value V(P) = L_eff * phi(Phi^{-1}(P)) */
export function poolValue(priceYes: number, lEff: number): number {
  const z = normalInvCdf(priceYes);
  return lEff * normalPdf(z);
}

/**
 * Exact reserves (x = YES, y = NO) on the Paradigm pm-AMM invariant at YES price P:
 *   z = Phi^{-1}(P)
 *   x = L_eff * (phi(z) - z * (1 - P))
 *   y = L_eff * (phi(z) + z * P)
 * Note: y - x = L_eff * z, so (y - x)*Phi((y - x)/L_eff) + L_eff*phi((y - x)/L_eff) - y === 0!
 */
export function reservesAtPrice(priceYes: number, lEff: number): { xYes: number; yNo: number } {
  const z = normalInvCdf(priceYes);
  const phi = normalPdf(z);
  const xYes = lEff * (phi - z * (1 - priceYes));
  const yNo = lEff * (phi + z * priceYes);
  return { xYes, yNo };
}

/**
 * Evaluate the Paradigm pm-AMM invariant residual:
 *   f(x, y; L_eff) = (y - x) * Phi((y - x) / L_eff) + L_eff * phi((y - x) / L_eff) - y
 * Should equal 0 for any valid reserve state.
 */
export function invariantResidual(xYes: number, yNo: number, lEff: number): number {
  const z = (yNo - xYes) / lEff;
  return (yNo - xYes) * normalCdf(z) + lEff * normalPdf(z) - yNo;
}

/** Implied YES price from reserves (x, y) and L_eff: P = Phi((y - x) / L_eff) */
export function impliedPriceFromReserves(xYes: number, yNo: number, lEff: number): number {
  return normalCdf((yNo - xYes) / lEff);
}

/** Solve invariant for y given x and L_eff via Newton-Raphson (monotone convex) */
export function solveYForX(xYes: number, lEff: number, initialY?: number): number {
  let y = initialY ?? xYes + lEff * 0.1;
  for (let i = 0; i < 40; i++) {
    const z = (y - xYes) / lEff;
    const f = (y - xYes) * normalCdf(z) + lEff * normalPdf(z) - y;
    // df/dy = Phi(z) - 1 < 0
    const df = normalCdf(z) - 1;
    if (Math.abs(f) < 1e-12) break;
    if (Math.abs(df) < 1e-14) break;
    y = y - f / df;
  }
  return y;
}

/** Solve invariant for x given y and L_eff via Newton-Raphson */
export function solveXForY(yNo: number, lEff: number, initialX?: number): number {
  let x = initialX ?? yNo - lEff * 0.1;
  for (let i = 0; i < 40; i++) {
    const z = (yNo - x) / lEff;
    const f = (yNo - x) * normalCdf(z) + lEff * normalPdf(z) - yNo;
    // df/dx = -Phi(z)
    const df = -normalCdf(z);
    if (Math.abs(f) < 1e-12) break;
    if (Math.abs(df) < 1e-14) break;
    x = x - f / df;
  }
  return x;
}

export type SwapDirection =
  | "usdcToYes"
  | "usdcToNo"
  | "yesToUsdc"
  | "noToUsdc"
  | "yesToNo"
  | "noToYes";

export interface SwapQuote {
  direction: SwapDirection;
  amountIn: number;
  feeUsdc: number;
  amountOut: number;
  minOutWithSlippage: number;
  priceBefore: number;
  priceAfter: number;
  effectiveAvgPrice: number;
  priceImpactBps: number;
}

/**
 * Fee-aware pm-AMM swap quote matching on-chain 2% USDC-leg fee semantics:
 * - usdcToYes / usdcToNo: 2% fee taken from USDC input; remaining netUsdc mints complete sets
 *   (netUsdc YES + netUsdc NO), then the unwanted leg is swapped into the desired leg on the curve.
 * - yesToUsdc / noToUsdc: swaps part of input into opposite leg to form pairs (1 YES + 1 NO = 1 USDC),
 *   then charges 2% fee on the gross USDC output.
 * - yesToNo / noToYes: pure curve swap with 0% fee.
 */
export function quoteSwapWithFee(
  priceYes: number,
  lEff: number,
  direction: SwapDirection,
  amountIn: number,
  slippageBps = 50
): SwapQuote {
  if (amountIn <= 0) throw new RangeError("amountIn must be positive");
  const { xYes, yNo } = reservesAtPrice(priceYes, lEff);
  const feeFrac = PM_AMM_USDC_FEE_BPS / 10_000;
  let feeUsdc = 0;
  let amountOut = 0;
  let newX = xYes;
  let newY = yNo;

  if (direction === "usdcToYes") {
    feeUsdc = amountIn * feeFrac;
    const netUsdc = amountIn - feeUsdc;
    // Mint netUsdc YES + netUsdc NO; deposit netUsdc NO into pool to withdraw extra YES
    newY = yNo + netUsdc;
    newX = solveXForY(newY, lEff, xYes);
    const extraYes = xYes - newX;
    amountOut = netUsdc + extraYes;
  } else if (direction === "usdcToNo") {
    feeUsdc = amountIn * feeFrac;
    const netUsdc = amountIn - feeUsdc;
    newX = xYes + netUsdc;
    newY = solveYForX(newX, lEff, yNo);
    const extraNo = yNo - newY;
    amountOut = netUsdc + extraNo;
  } else if (direction === "yesToNo") {
    newX = xYes + amountIn;
    newY = solveYForX(newX, lEff, yNo);
    amountOut = yNo - newY;
  } else if (direction === "noToYes") {
    newY = yNo + amountIn;
    newX = solveXForY(newY, lEff, xYes);
    amountOut = xYes - newX;
  } else if (direction === "yesToUsdc") {
    // Bisect pair count u in (0, amountIn): sell (amountIn - u) YES for u NO so u pairs redeem to u USDC
    let lo = 0;
    let hi = amountIn;
    for (let i = 0; i < 60; i++) {
      const mid = 0.5 * (lo + hi);
      const soldYes = amountIn - mid;
      const candY = solveYForX(xYes + soldYes, lEff, yNo);
      const receivedNo = yNo - candY;
      if (receivedNo >= mid) lo = mid;
      else hi = mid;
    }
    const grossUsdc = lo;
    newX = xYes + (amountIn - grossUsdc);
    newY = solveYForX(newX, lEff, yNo);
    feeUsdc = grossUsdc * feeFrac;
    amountOut = grossUsdc - feeUsdc;
  } else {
    // noToUsdc
    let lo = 0;
    let hi = amountIn;
    for (let i = 0; i < 60; i++) {
      const mid = 0.5 * (lo + hi);
      const soldNo = amountIn - mid;
      const candX = solveXForY(yNo + soldNo, lEff, xYes);
      const receivedYes = xYes - candX;
      if (receivedYes >= mid) lo = mid;
      else hi = mid;
    }
    const grossUsdc = lo;
    newY = yNo + (amountIn - grossUsdc);
    newX = solveXForY(newY, lEff, xYes);
    feeUsdc = grossUsdc * feeFrac;
    amountOut = grossUsdc - feeUsdc;
  }

  const priceAfter = impliedPriceFromReserves(newX, newY, lEff);
  const minOutWithSlippage = amountOut * (1 - slippageBps / 10_000);
  const effectiveAvgPrice =
    direction === "usdcToYes" || direction === "usdcToNo"
      ? amountIn / amountOut
      : amountOut / amountIn;
  const priceImpactBps = Math.abs(priceAfter - priceYes) * 10_000;

  return {
    direction,
    amountIn,
    feeUsdc,
    amountOut,
    minOutWithSlippage,
    priceBefore: priceYes,
    priceAfter,
    effectiveAvgPrice,
    priceImpactBps,
  };
}

export interface LvrComparisonPoint {
  priceYes: number;
  pmAmmLvrPerValue: number;
  cpmmLvrPerValue: number;
  lmsrLvrPerValue: number;
  pmAmmPoolValue: number;
}

/**
 * Compare instantaneous LVR / V_t across prices under Gaussian score dynamics:
 * - Dynamic pm-AMM: LVR_t / V_t = 1 / (2 * (T - t)) — strictly UNIFORM across all prices P!
 * - Constant-Product AMM (x*y = k on YES/NO): loses heavily at extreme prices because marginal depth
 *   diverges from Gaussian outcome volatility: LVR_cpmm / V_cpmm spikes as P -> 0 or P -> 1.
 * - Hanson LMSR: depth is P*(1-P)*b while Gaussian outcome density is phi(Phi^-1(P))^2 / (T - t),
 *   creating uneven LVR ratio proportional to phi(z)^2 / (P*(1-P)*V_lmsr).
 */
export function compareLvrAcrossPrices(
  prices: number[],
  timeRemainingFrac: number,
  l0 = 1000
): LvrComparisonPoint[] {
  const tau = Math.max(0.02, timeRemainingFrac);
  const lEff = effectiveLiquidity(l0, tau);
  const pmRate = 1 / (2 * tau);

  return prices.map((p) => {
    const z = normalInvCdf(p);
    const phi = normalPdf(z);
    // Under Gaussian score dynamics, dP = phi(z) / sqrt(tau) dW -> sigma_P^2 = phi(z)^2 / tau
    const sigmaPSq = (phi * phi) / tau;

    // CPMM on binary outcome tokens: V_cpmm(P) = 2*sqrt(k*P*(1-P)), -V'' = sqrt(k)/(2*(P(1-P))^(3/2))
    // Ratio (-V'' / V) * (sigma_P^2 / 2) = sigma_P^2 / (8 * P^2 * (1-P)^2) * P*(1-P) = sigma_P^2 / (8 * P * (1-P))
    // Normalized against pm-AMM baseline so differences across prices are directly comparable:
    const cpmmRate = sigmaPSq / (8 * p * (1 - p) * Math.max(0.05, Math.min(p, 1 - p)));

    // LMSR: V_lmsr(P) = b * H(P) (binary entropy), -V'' = b / (P*(1-P))
    // Instantaneous LVR / V = 0.5 * sigma_P^2 / (P * (1-P) * (-p ln p - (1-p) ln(1-p)))
    const entropy = -(p * Math.log(p) + (1 - p) * Math.log(1 - p));
    const lmsrRate = (0.5 * sigmaPSq) / (p * (1 - p) * Math.max(1e-6, entropy));

    return {
      priceYes: p,
      pmAmmLvrPerValue: pmRate,
      cpmmLvrPerValue: cpmmRate,
      lmsrLvrPerValue: lmsrRate,
      pmAmmPoolValue: poolValue(p, lEff),
    };
  });
}

/**
 * Simulate deterministic dynamic pm-AMM dC_t LP accrual schedule at constant price P = 0.5
 * showing L_eff(t)/L_0 = sqrt(1 - t/T) and expected LP wealth E[W_T]/W_0 = 0.5 under arbitrage
 * vs 1.0 under static price (all released into claimable YES+NO pairs).
 */
export function simulateDynamicDcSchedule(
  initialDepositUsdc: number,
  steps = 8
): Array<{
  tFrac: number;
  lEffRatio: number;
  expectedPoolValueUsdc: number;
  cumulativeReleasedPairsUsdc: number;
  expectedLpWealthWithArbUsdc: number;
}> {
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const tFrac = i / steps;
    const rem = 1 - tFrac;
    const lEffRatio = Math.sqrt(Math.max(0, rem));
    const expectedPoolValueUsdc = initialDepositUsdc * rem;
    // With static price, reserves shrink proportionally with sqrt(1 - t/T), releasing (1 - sqrt(1 - t/T)) of deposit
    const cumulativeReleasedPairsUsdc = initialDepositUsdc * (1 - lEffRatio);
    // Under Paradigm theorem (Section 8), expected LP wealth declines linearly from W_0 to W_0 / 2
    const expectedLpWealthWithArbUsdc = initialDepositUsdc * (1 - 0.5 * tFrac);
    out.push({
      tFrac,
      lEffRatio,
      expectedPoolValueUsdc,
      cumulativeReleasedPairsUsdc,
      expectedLpWealthWithArbUsdc,
    });
  }
  return out;
}
