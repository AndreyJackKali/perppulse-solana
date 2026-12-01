/**
 * Client-Side Devnet Burner Wallet & Standard Solana Wallet Adapter Module
 * Zero hardcoded secrets. Works identically in modern browsers (WebCrypto) and Node 22+ (globalThis.crypto.subtle).
 *
 * Features:
 *  - Ephemeral WebCrypto Ed25519 Devnet burner keypair generation + Base58 Solana address encoding
 *  - Ed25519 message signing & signature verification roundtrip
 *  - Phantom / Solflare / Backpack / Wallet-Standard provider detection
 *  - 1-click Devnet Faucet request builder & executor (Spark pm-AMM mUSDC/SOL faucet + Solana RPC airdrop)
 *  - Deterministic, auditable pm-AMM Transaction Preview builder for GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y
 */

import {
  PM_AMM_DEVNET_MUSDC_MINT,
  PM_AMM_PROGRAM_ID,
  SOLANA_DEVNET_RPC,
} from "../feeds/liveMarketConnector.ts";
import { type SwapDirection } from "../math/pmAmmMath.ts";
import {
  buildSafeSwapPayload,
  PM_AMM_DEVNET_FAUCET_URL,
  type SwapInstructionPayload,
} from "./pmAmmAdapter.ts";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map<string, number>(
  Array.from(BASE58_ALPHABET).map((ch, idx) => [ch, idx])
);

/** Pure zero-dependency Base58 encoder (Solana public keys / signatures) */
export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  const digits: number[] = [0];
  for (let i = 0; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let out = "";
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) {
    out += "1";
  }
  for (let i = digits.length - 1; i >= 0; i--) {
    out += BASE58_ALPHABET[digits[i]];
  }
  return out;
}

/** Pure zero-dependency Base58 decoder */
export function decodeBase58(str: string): Uint8Array {
  if (!str) return new Uint8Array(0);
  let leadingZeros = 0;
  while (leadingZeros < str.length && str[leadingZeros] === "1") {
    leadingZeros++;
  }
  if (leadingZeros === str.length) {
    return new Uint8Array(leadingZeros);
  }
  const bytes: number[] = [];
  for (let i = leadingZeros; i < str.length; i++) {
    const val = BASE58_MAP.get(str[i]);
    if (val === undefined) {
      throw new RangeError(`Invalid Base58 character "${str[i]}" at index ${i}`);
    }
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[leadingZeros + i] = bytes[bytes.length - 1 - i];
  }
  return out;
}

export interface BurnerWallet {
  kind: "BURNER_DEVNET";
  network: "devnet";
  publicKeyBase58: string;
  publicKeyBytes: Uint8Array;
  createdAtUtc: string;
  keyPair: CryptoKeyPair;
  ephemeralOnly: true;
}

/**
 * Generate a fresh ephemeral Ed25519 Solana Devnet burner wallet using WebCrypto API.
 * Never persists private key material to git, env, or disk.
 */
export async function generateDevnetBurnerWallet(): Promise<BurnerWallet> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("WebCrypto SubtleCrypto is unavailable in this runtime");
  }
  const keyPair = (await subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const rawPub = new Uint8Array(await subtle.exportKey("raw", keyPair.publicKey));
  if (rawPub.length !== 32) {
    throw new Error(`Expected 32-byte Ed25519 public key, got ${rawPub.length}`);
  }
  return {
    kind: "BURNER_DEVNET",
    network: "devnet",
    publicKeyBase58: encodeBase58(rawPub),
    publicKeyBytes: rawPub,
    createdAtUtc: new Date().toISOString(),
    keyPair,
    ephemeralOnly: true,
  };
}

/** Sign arbitrary UTF-8 or binary payload with an Ed25519 burner wallet */
export async function signWithBurnerWallet(
  wallet: BurnerWallet,
  message: string | Uint8Array
): Promise<{ signatureBytes: Uint8Array; signatureBase58: string }> {
  const bytes = typeof message === "string" ? new TextEncoder().encode(message) : message;
  const sigBuf = await globalThis.crypto.subtle.sign("Ed25519", wallet.keyPair.privateKey, bytes);
  const signatureBytes = new Uint8Array(sigBuf);
  return {
    signatureBytes,
    signatureBase58: encodeBase58(signatureBytes),
  };
}

/** Verify an Ed25519 signature against a CryptoKey public key or Base58 Solana address */
export async function verifyEd25519Signature(params: {
  publicKeyBase58: string;
  message: string | Uint8Array;
  signatureBase58: string;
}): Promise<boolean> {
  const rawPub = decodeBase58(params.publicKeyBase58);
  const sigBytes = decodeBase58(params.signatureBase58);
  if (rawPub.length !== 32 || sigBytes.length !== 64) return false;
  const pubKey = await globalThis.crypto.subtle.importKey(
    "raw",
    rawPub,
    { name: "Ed25519" },
    false,
    ["verify"]
  );
  const msgBytes =
    typeof params.message === "string" ? new TextEncoder().encode(params.message) : params.message;
  return globalThis.crypto.subtle.verify("Ed25519", pubKey, sigBytes, msgBytes);
}

export type SupportedAdapterName = "Phantom" | "Solflare" | "Backpack";

export interface DetectedWalletAdapter {
  name: SupportedAdapterName;
  installed: boolean;
  readyState: "Installed" | "NotDetected";
  installUrl: string;
}

export interface InjectedSolanaWindowLike {
  phantom?: { solana?: { isPhantom?: boolean; connect?: () => Promise<unknown> } };
  solana?: { isPhantom?: boolean; isBackpack?: boolean; connect?: () => Promise<unknown> };
  solflare?: { isSolflare?: boolean; connect?: () => Promise<unknown> };
  backpack?: { isBackpack?: boolean; solana?: { connect?: () => Promise<unknown> } };
}

/** Detect installed standard Solana browser wallet adapters (Phantom, Solflare, Backpack) */
export function detectInjectedSolanaWallets(
  win: InjectedSolanaWindowLike | undefined = (globalThis as unknown as InjectedSolanaWindowLike)
): DetectedWalletAdapter[] {
  const hasPhantom = Boolean(win?.phantom?.solana?.isPhantom || win?.solana?.isPhantom);
  const hasSolflare = Boolean(win?.solflare?.isSolflare);
  const hasBackpack = Boolean(
    win?.backpack?.isBackpack || win?.backpack?.solana || win?.solana?.isBackpack
  );

  return [
    {
      name: "Phantom",
      installed: hasPhantom,
      readyState: hasPhantom ? "Installed" : "NotDetected",
      installUrl: "https://phantom.app/",
    },
    {
      name: "Solflare",
      installed: hasSolflare,
      readyState: hasSolflare ? "Installed" : "NotDetected",
      installUrl: "https://solflare.com/",
    },
    {
      name: "Backpack",
      installed: hasBackpack,
      readyState: hasBackpack ? "Installed" : "NotDetected",
      installUrl: "https://backpack.app/",
    },
  ];
}

export interface DevnetFaucetRequestSpec {
  walletAddress: string;
  pmAmmFaucetUrl: string;
  pmAmmFaucetBody: { wallet: string };
  expectedGrant: { mUsdc: number; sol: number };
  solanaRpcFallbackUrl: string;
  solanaRpcAirdropBody: {
    jsonrpc: "2.0";
    id: number;
    method: "requestAirdrop";
    params: [string, number];
  };
}

/** Build a 1-click Devnet faucet request spec (Spark pm-AMM mUSDC+SOL faucet + Solana RPC fallback) */
export function buildDevnetFaucetRequest(
  walletAddress: string,
  rpcUrl = SOLANA_DEVNET_RPC
): DevnetFaucetRequestSpec {
  const decoded = decodeBase58(walletAddress);
  if (decoded.length !== 32) {
    throw new RangeError(`Invalid Solana public key (expected 32 bytes, got ${decoded.length})`);
  }
  return {
    walletAddress,
    pmAmmFaucetUrl: PM_AMM_DEVNET_FAUCET_URL,
    pmAmmFaucetBody: { wallet: walletAddress },
    expectedGrant: { mUsdc: 1000, sol: 0.2 },
    solanaRpcFallbackUrl: rpcUrl,
    solanaRpcAirdropBody: {
      jsonrpc: "2.0",
      id: 1,
      method: "requestAirdrop",
      params: [walletAddress, 1_000_000_000], // 1 SOL in lamports
    },
  };
}

/** Execute 1-click Devnet faucet call (supports dryRun=true for offline/pre-launch verification) */
export async function requestDevnetFaucetFunding(
  walletAddress: string,
  options: { dryRun?: boolean; rpcUrl?: string } = {}
): Promise<{
  ok: boolean;
  dryRun: boolean;
  spec: DevnetFaucetRequestSpec;
  responseStatus?: number;
  message: string;
}> {
  const spec = buildDevnetFaucetRequest(walletAddress, options.rpcUrl);
  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      spec,
      message: `Dry-run faucet request prepared for ${walletAddress} (1,000 mUSDC + 0.2 SOL).`,
    };
  }
  const res = await fetch(spec.pmAmmFaucetUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(spec.pmAmmFaucetBody),
  });
  return {
    ok: res.ok,
    dryRun: false,
    spec,
    responseStatus: res.status,
    message: res.ok
      ? `Faucet funded ${walletAddress} (1,000 mUSDC + 0.2 SOL).`
      : `Faucet HTTP ${res.status} — fallback to Solana RPC requestAirdrop available.`,
  };
}

export interface OrderTransactionPreview {
  schema: "perppulse.devnet-tx-preview.v1";
  network: "solana-devnet";
  launchGateUtc: "2026-12-01T13:30:00Z";
  signerPublicKey: string;
  walletMode: "BURNER_DEVNET" | SupportedAdapterName;
  programId: string;
  collateralMint: string;
  marketPda: string;
  marketName: string;
  instructionName: "swap";
  payload: SwapInstructionPayload;
  estimatedNetworkFeeLamports: number;
  maxLossUsdc: number;
  maxPayoutUsdc: number;
  impliedLeverage: number;
  zeroLiquidationGuarantee: true;
  createdAtUtc: string;
}

/**
 * Build a complete, human-auditable pm-AMM swap transaction preview before signing.
 * Enforces exact micro-USDC units and 2% USDC-leg fee deduction.
 */
export function buildOrderTransactionPreview(params: {
  signerPublicKey: string;
  walletMode: "BURNER_DEVNET" | SupportedAdapterName;
  marketPda: string;
  marketName: string;
  poolPriceYes: number;
  poolLiquidityLeff: number;
  direction: SwapDirection;
  amountInHuman: number;
  slippageBps?: number;
}): OrderTransactionPreview {
  const decoded = decodeBase58(params.signerPublicKey);
  if (decoded.length !== 32) {
    throw new RangeError("Invalid signerPublicKey Base58 address");
  }
  const payload = buildSafeSwapPayload({
    marketPda: params.marketPda,
    poolPriceYes: params.poolPriceYes,
    poolLiquidityLeff: params.poolLiquidityLeff,
    direction: params.direction,
    amountInHuman: params.amountInHuman,
    slippageBps: params.slippageBps ?? 75,
  });

  const isUsdcIn = params.direction === "usdcToYes" || params.direction === "usdcToNo";
  const maxLossUsdc = isUsdcIn ? params.amountInHuman : params.amountInHuman * params.poolPriceYes;
  const maxPayoutUsdc = isUsdcIn ? payload.quote.amountOut : payload.quote.amountOut;
  const impliedLeverage = maxLossUsdc > 0 ? maxPayoutUsdc / maxLossUsdc : 1;

  return {
    schema: "perppulse.devnet-tx-preview.v1",
    network: "solana-devnet",
    launchGateUtc: "2026-12-01T13:30:00Z",
    signerPublicKey: params.signerPublicKey,
    walletMode: params.walletMode,
    programId: PM_AMM_PROGRAM_ID,
    collateralMint: PM_AMM_DEVNET_MUSDC_MINT,
    marketPda: params.marketPda,
    marketName: params.marketName,
    instructionName: "swap",
    payload,
    estimatedNetworkFeeLamports: 5_000,
    maxLossUsdc: Number(maxLossUsdc.toFixed(4)),
    maxPayoutUsdc: Number(maxPayoutUsdc.toFixed(4)),
    impliedLeverage: Number(impliedLeverage.toFixed(2)),
    zeroLiquidationGuarantee: true,
    createdAtUtc: new Date().toISOString(),
  };
}
