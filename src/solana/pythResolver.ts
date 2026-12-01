/**
 * Trustless Pyth-Verified Oracle Resolution Kit for Paradigm pm-AMM
 *
 * Directly addresses `pm-amm/HACKATHON.md` §7's #1 open gap ("Resolution is manual — there is no oracle"):
 *  - Evaluates binary market rules against on-chain Solana Pyth `PriceUpdateV2` feeds
 *  - Enforces strict verification_level === "Full", staleness guard, and confidence-interval guard
 *  - Produces deterministic SHA-256 settlement attestation digests
 *  - Builds an offline-verifiable Solana VersionedTransaction (v0) combining:
 *      1) ComputeBudget::SetComputeUnitLimit
 *      2) Anchor `pm-AMM::resolve_market` instruction (sha256("global:resolve_market")[0..8])
 *      3) SPL Memo v2 oracle settlement proof receipt (`PERPPULSE_RESOLVE:v1:...`)
 */

import { PM_AMM_PROGRAM_ID, type PythDecodedPrice } from "../feeds/liveMarketConnector.ts";
import {
  buildSetComputeUnitLimitIx,
  buildSplMemoIx,
  compileMessageV0,
  computeAnchorDiscriminator,
  OFFLINE_DRY_RUN_BLOCKHASH,
  type SignedVersionedTxV0,
  signVersionedTransactionOffline,
  verifyVersionedTransactionOffline,
} from "./solanaTxBuilder.ts";
import { type BurnerWallet } from "./walletModule.ts";

export interface OracleResolutionPolicy {
  /** Maximum allowed Pyth publishTime age in seconds relative to evaluationTs */
  maxStalenessSecs?: number;
  /** Maximum allowed Pyth confidence ratio (confidence / price), default 0.005 (50 bps) */
  maxConfidenceRatio?: number;
  /** Require Pyth PriceUpdateV2 verificationLevel === "Full" (default true) */
  requireFullVerification?: boolean;
}

export interface PythResolutionAttestation {
  schema: "perppulse.pyth-resolution-proof.v1";
  marketId: string;
  marketPda: string;
  pythAccount: string;
  pythFeedIdHex: string;
  symbol: string;
  strikePrice: number;
  observedPrice: number;
  confidence: number;
  confidenceBps: number;
  publishTime: number;
  evaluationTs: number;
  verificationLevel: "Full" | "Partial";
  outcome: "YES" | "NO";
  outcomeCode: 1 | 0;
  attestationSha256Hex: string;
  memoReceipt: string;
}

/**
 * Evaluate a Pyth PriceUpdateV2 observation against a market strike and policy guards,
 * returning a deterministic, auditable resolution attestation.
 */
export async function evaluatePythResolution(params: {
  marketId: string;
  marketPda: string;
  strikePrice: number;
  pythPrice: PythDecodedPrice;
  evaluationTs?: number;
  policy?: OracleResolutionPolicy;
}): Promise<PythResolutionAttestation> {
  const {
    maxStalenessSecs = 120,
    maxConfidenceRatio = 0.005,
    requireFullVerification = true,
  } = params.policy ?? {};

  const evaluationTs = params.evaluationTs ?? params.pythPrice.publishTime;
  const ageSecs = Math.abs(evaluationTs - params.pythPrice.publishTime);

  if (requireFullVerification && params.pythPrice.verificationLevel !== "Full") {
    throw new Error(
      `Oracle guard rejected resolution: Pyth verificationLevel is "${params.pythPrice.verificationLevel}", expected "Full"`
    );
  }
  if (ageSecs > maxStalenessSecs) {
    throw new Error(
      `Oracle guard rejected resolution: Pyth price is stale (${ageSecs}s > max ${maxStalenessSecs}s)`
    );
  }
  if (!(params.pythPrice.price > 0) || !(params.strikePrice > 0)) {
    throw new RangeError("Observed Pyth price and strikePrice must be positive");
  }
  const confRatio = params.pythPrice.confidence / params.pythPrice.price;
  if (confRatio > maxConfidenceRatio) {
    throw new Error(
      `Oracle guard rejected resolution: Pyth confidence interval too wide (${(confRatio * 10000).toFixed(1)} bps > ${(maxConfidenceRatio * 10000).toFixed(1)} bps)`
    );
  }

  const outcome: "YES" | "NO" = params.pythPrice.price >= params.strikePrice ? "YES" : "NO";
  const outcomeCode: 1 | 0 = outcome === "YES" ? 1 : 0;

  const canonicalPreimage = [
    "perppulse.pyth-resolution-proof.v1",
    params.marketId,
    params.marketPda,
    params.pythPrice.account,
    params.pythPrice.feedIdHex,
    params.strikePrice.toFixed(6),
    params.pythPrice.price.toFixed(6),
    String(params.pythPrice.publishTime),
    outcome,
  ].join("|");

  const hashBuf = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalPreimage))
  );
  const attestationSha256Hex = Array.from(hashBuf)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const memoReceipt = `PERPPULSE_RESOLVE:v1|mkt=${params.marketId}|out=${outcome}|px=${params.pythPrice.price.toFixed(4)}|K=${params.strikePrice.toFixed(4)}|sha=${attestationSha256Hex.slice(0, 16)}`;

  return {
    schema: "perppulse.pyth-resolution-proof.v1",
    marketId: params.marketId,
    marketPda: params.marketPda,
    pythAccount: params.pythPrice.account,
    pythFeedIdHex: params.pythPrice.feedIdHex,
    symbol: params.pythPrice.symbol,
    strikePrice: params.strikePrice,
    observedPrice: params.pythPrice.price,
    confidence: params.pythPrice.confidence,
    confidenceBps: Number((confRatio * 10_000).toFixed(2)),
    publishTime: params.pythPrice.publishTime,
    evaluationTs,
    verificationLevel: params.pythPrice.verificationLevel,
    outcome,
    outcomeCode,
    attestationSha256Hex,
    memoReceipt,
  };
}

/**
 * Build & offline-verify a Solana VersionedTransaction (v0) for Pyth-backed pm-AMM market resolution.
 * ZERO network broadcast — ready for Devnet execution after 2026-12-01T13:30:00Z.
 */
export async function buildSignedDryRunResolutionTxV0(params: {
  resolverWallet: BurnerWallet;
  attestation: PythResolutionAttestation;
  recentBlockhash?: string;
}): Promise<{
  signedTx: SignedVersionedTxV0;
  verified: boolean;
  resolveDiscriminatorHex: string;
}> {
  const disc = await computeAnchorDiscriminator("resolve_market");
  const resolveDiscriminatorHex = Array.from(disc)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  // Anchor instruction data: [8-byte discriminator][1-byte outcome (1=YES, 0=NO)]
  const ixData = new Uint8Array(9);
  ixData.set(disc, 0);
  ixData[8] = params.attestation.outcomeCode;

  const resolveIx = {
    programId: PM_AMM_PROGRAM_ID,
    keys: [
      { pubkey: params.resolverWallet.publicKeyBase58, isSigner: true, isWritable: true },
      { pubkey: params.attestation.marketPda, isSigner: false, isWritable: true },
      { pubkey: params.attestation.pythAccount, isSigner: false, isWritable: false },
    ],
    data: ixData,
  };

  const compiled = compileMessageV0({
    payerKey: params.resolverWallet.publicKeyBase58,
    recentBlockhash: params.recentBlockhash ?? OFFLINE_DRY_RUN_BLOCKHASH,
    instructions: [
      buildSetComputeUnitLimitIx(180_000),
      resolveIx,
      buildSplMemoIx(params.attestation.memoReceipt, params.resolverWallet.publicKeyBase58),
    ],
  });

  const signedTx = await signVersionedTransactionOffline(params.resolverWallet, compiled);
  const { valid } = await verifyVersionedTransactionOffline(signedTx.wireBytes);

  return {
    signedTx,
    verified: valid,
    resolveDiscriminatorHex,
  };
}
