/**
 * Typed @pm-amm/sdk Adapter & PerpPulse Market Factory Templates
 * Enforces exact on-chain SDK conventions:
 *  - Program ID: GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y (Devnet + Mainnet)
 *  - Devnet mUSDC: 3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ (6 decimals)
 *  - send.createMarket / send.depositLiquidity use HUMAN USDC (e.g. 100)
 *  - send.swap / send.redeemPair use RAW 6-dp micro-units (e.g. 5_000_000)
 *  - 2% fee applies on USDC leg only; YES<->NO is 0% fee
 */

import {
  PM_AMM_DEVNET_MUSDC_MINT,
  PM_AMM_PROGRAM_ID,
  PYTH_SOLANA_ACCOUNTS,
} from "../feeds/liveMarketConnector.ts";
import { quoteSwapWithFee, type SwapDirection, type SwapQuote } from "../math/pmAmmMath.ts";

export const USDC_DECIMALS = 6;
export const PM_AMM_V2_MARKET_BYTE_SIZE = 443;
export const PM_AMM_DEVNET_FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";

export function toMicroUsdc(humanUsdc: number): bigint {
  if (!Number.isFinite(humanUsdc) || humanUsdc < 0) {
    throw new RangeError(`Invalid human USDC amount: ${humanUsdc}`);
  }
  return BigInt(Math.round(humanUsdc * 10 ** USDC_DECIMALS));
}

export function fromMicroUsdc(micro: bigint | number): number {
  return Number(micro) / 10 ** USDC_DECIMALS;
}

export type MarketKind = "binary_perp_option" | "funding_flip" | "commitment_vault" | "multi_outcome_regime";

export interface PerpPulseMarketTemplate {
  id: string;
  kind: MarketKind;
  name: string;
  asset: "SOL" | "BTC" | "ETH";
  strikeOrThreshold: number;
  unit: "USD" | "BPS_8H";
  durationSecs: number;
  initialPriceBps: number;
  depositUsdcHuman: number;
  pythOracleAccount: string;
  resolutionRule: string;
  outcomes?: string[];
}

/**
 * Generate the 4 flagship PerpPulse Devnet markets dynamically anchored around live Pyth spot prices.
 * Seeded after hackathon launch (2026-12-01T13:30:00Z) via `scripts/devnet-bootstrap.cjs`.
 */
export function buildFlagshipMarketTemplates(liveSpots: {
  SOL: number;
  BTC: number;
  ETH: number;
  solFunding8hBps: number;
}): PerpPulseMarketTemplate[] {
  const solStrike = Math.round(liveSpots.SOL * 1.03 * 2) / 2; // +3% OTM 24h digital call
  const btcStrike = Math.round((liveSpots.BTC * 1.025) / 500) * 500; // +2.5% OTM 72h digital call
  const solCrashStrike = Math.round(liveSpots.SOL * 0.94 * 2) / 2; // -6% liquidation hedge

  return [
    {
      id: "sol-24h-breakout",
      kind: "binary_perp_option",
      name: `SOL > $${solStrike.toFixed(2)} in 24h (Pyth Settlement)`,
      asset: "SOL",
      strikeOrThreshold: solStrike,
      unit: "USD",
      durationSecs: 24 * 3600,
      initialPriceBps: 3800, // 38% seed YES
      depositUsdcHuman: 150,
      pythOracleAccount: PYTH_SOLANA_ACCOUNTS.SOL_USD,
      resolutionRule: `Resolves YES iff Solana Pyth SOL/USD PriceUpdateV2 >= $${solStrike.toFixed(2)} at T_expiry.`,
    },
    {
      id: "sol-funding-flip",
      kind: "funding_flip",
      name: "Will SOL 8h Cross-Venue Perp Funding Print Positive (> 0 bps)?",
      asset: "SOL",
      strikeOrThreshold: 0,
      unit: "BPS_8H",
      durationSecs: 8 * 3600,
      initialPriceBps: liveSpots.solFunding8hBps >= 0 ? 5800 : 4200,
      depositUsdcHuman: 120,
      pythOracleAccount: PYTH_SOLANA_ACCOUNTS.SOL_USD,
      resolutionRule:
        "Resolves YES iff equal-weighted Hyperliquid/Binance/Bybit/OKX 8h SOL funding > 0.00 bps at settlement.",
    },
    {
      id: "btc-72h-digital",
      kind: "binary_perp_option",
      name: `BTC > $${btcStrike.toLocaleString("en-US")} in 72h (Liquidation-Free Call)`,
      asset: "BTC",
      strikeOrThreshold: btcStrike,
      unit: "USD",
      durationSecs: 72 * 3600,
      initialPriceBps: 4100,
      depositUsdcHuman: 200,
      pythOracleAccount: PYTH_SOLANA_ACCOUNTS.BTC_USD,
      resolutionRule: `Resolves YES iff Solana Pyth BTC/USD PriceUpdateV2 >= $${btcStrike} at T_expiry.`,
    },
    {
      id: "sol-liq-shield-vault",
      kind: "commitment_vault",
      name: `Crowd Vault: SOL Holds Above $${solCrashStrike.toFixed(2)} (48h Perp Liq Shield)`,
      asset: "SOL",
      strikeOrThreshold: solCrashStrike,
      unit: "USD",
      durationSecs: 48 * 3600,
      initialPriceBps: 7200,
      depositUsdcHuman: 250,
      pythOracleAccount: PYTH_SOLANA_ACCOUNTS.SOL_USD,
      resolutionRule: `Commitment Vault launches at 250 mUSDC; NO tokens act as 1-tap liquidation insurance if SOL < $${solCrashStrike.toFixed(2)}.`,
    },
  ];
}

export interface SwapInstructionPayload {
  programId: string;
  collateralMint: string;
  marketPda: string;
  direction: SwapDirection;
  amountInMicro: string;
  minOutputMicro: string;
  quote: SwapQuote;
}

/** Build a verified, fee-aware micro-unit swap payload ready for `@pm-amm/sdk` `client.send.swap(...)` */
export function buildSafeSwapPayload(params: {
  marketPda: string;
  poolPriceYes: number;
  poolLiquidityLeff: number;
  direction: SwapDirection;
  amountInHuman: number;
  slippageBps?: number;
}): SwapInstructionPayload {
  const quote = quoteSwapWithFee(
    params.poolPriceYes,
    params.poolLiquidityLeff,
    params.direction,
    params.amountInHuman,
    params.slippageBps ?? 75
  );
  return {
    programId: PM_AMM_PROGRAM_ID,
    collateralMint: PM_AMM_DEVNET_MUSDC_MINT,
    marketPda: params.marketPda,
    direction: params.direction,
    amountInMicro: toMicroUsdc(params.amountInHuman).toString(),
    minOutputMicro: toMicroUsdc(quote.minOutWithSlippage).toString(),
    quote,
  };
}
