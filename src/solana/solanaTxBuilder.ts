/**
 * Pure Zero-Dependency Solana VersionedTransaction (v0) & Anchor/Memo Wire-Format Builder
 *
 * Constructs real, spec-compliant Solana VersionedMessageV0 + VersionedTransaction binary wire bytes
 * with Anchor 8-byte SHA-256 instruction discriminators, ComputeBudget, and SPL Memo v2 receipts.
 *
 * Supports 100% offline Ed25519 signing & round-trip wire deserialization verification (0 network broadcast).
 * Ready for direct `sendTransaction` on Solana Devnet post-launch (2026-12-01T13:30:00Z).
 */

import { PM_AMM_DEVNET_MUSDC_MINT, PM_AMM_PROGRAM_ID } from "../feeds/liveMarketConnector.ts";
import { type SwapDirection } from "../math/pmAmmMath.ts";
import { buildSafeSwapPayload, toMicroUsdc } from "./pmAmmAdapter.ts";
import {
  type BurnerWallet,
  decodeBase58,
  encodeBase58,
  signWithBurnerWallet,
  verifyEd25519Signature,
} from "./walletModule.ts";

export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
export const SPL_MEMO_V2_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

/** Deterministic placeholder blockhash for offline dry-run wire verification (32 bytes Base58) */
export const OFFLINE_DRY_RUN_BLOCKHASH = "11111111111111111111111111111111";

export const SWAP_DIRECTION_TAG: Record<SwapDirection, number> = {
  usdcToYes: 0,
  usdcToNo: 1,
  yesToUsdc: 2,
  noToUsdc: 3,
  yesToNo: 4,
  noToYes: 5,
};

export interface SolanaAccountMeta {
  pubkey: string;
  isSigner: boolean;
  isWritable: boolean;
}

export interface SolanaInstruction {
  programId: string;
  keys: SolanaAccountMeta[];
  data: Uint8Array;
}

/** Encode unsigned integer (0..65535) in Solana shortvec / compact-u16 format */
export function encodeCompactU16(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new RangeError(`compact-u16 out of range: ${value}`);
  }
  const bytes: number[] = [];
  let rem = value;
  while (true) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      bytes.push(elem);
      break;
    } else {
      elem |= 0x80;
      bytes.push(elem);
    }
  }
  return Uint8Array.from(bytes);
}

/** Decode Solana compact-u16 from buffer at offset, returning [value, bytesRead] */
export function decodeCompactU16(buf: Uint8Array, offset = 0): [number, number] {
  let val = 0;
  let shift = 0;
  let len = 0;
  while (offset + len < buf.length) {
    const byte = buf[offset + len];
    val |= (byte & 0x7f) << shift;
    len++;
    if ((byte & 0x80) === 0) {
      return [val, len];
    }
    shift += 7;
    if (len > 3) throw new RangeError("compact-u16 exceeds 3 bytes");
  }
  throw new RangeError("Unexpected EOF decoding compact-u16");
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function writeU32LE(val: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, true);
  return b;
}

function writeU64LE(val: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, val, true);
  return b;
}

/** Compute Anchor 8-byte instruction discriminator: sha256("global:<ixName>")[0..8] */
export async function computeAnchorDiscriminator(ixName: string): Promise<Uint8Array> {
  const preimage = new TextEncoder().encode(`global:${ixName}`);
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", preimage));
  return digest.subarray(0, 8);
}

/** ComputeBudget::SetComputeUnitLimit (tag = 2, units: u32 LE) */
export function buildSetComputeUnitLimitIx(units: number): SolanaInstruction {
  return {
    programId: COMPUTE_BUDGET_PROGRAM_ID,
    keys: [],
    data: concatBytes([Uint8Array.of(2), writeU32LE(units)]),
  };
}

/** ComputeBudget::SetComputeUnitPrice (tag = 3, microLamports: u64 LE) */
export function buildSetComputeUnitPriceIx(microLamports: bigint): SolanaInstruction {
  return {
    programId: COMPUTE_BUDGET_PROGRAM_ID,
    keys: [],
    data: concatBytes([Uint8Array.of(3), writeU64LE(microLamports)]),
  };
}

/** SPL Memo v2 verifiable on-chain receipt instruction */
export function buildSplMemoIx(memo: string, signerPubkey?: string): SolanaInstruction {
  return {
    programId: SPL_MEMO_V2_PROGRAM_ID,
    keys: signerPubkey ? [{ pubkey: signerPubkey, isSigner: true, isWritable: false }] : [],
    data: new TextEncoder().encode(memo),
  };
}

/**
 * Build Anchor-encoded `pm-AMM::swap` instruction payload:
 *   [0..8)   Anchor discriminator sha256("global:swap")[0..8]
 *   [8]      direction enum tag (u8)
 *   [9..17)  amount_in (u64 LE, raw 6-dp micro-USDC / outcome units)
 *   [17..25) min_amount_out (u64 LE, slippage-protected after 2% USDC fee)
 */
export async function buildPmAmmSwapIx(params: {
  signer: string;
  marketPda: string;
  userCollateralAta: string;
  vaultAta: string;
  direction: SwapDirection;
  amountInMicro: bigint;
  minOutputMicro: bigint;
}): Promise<{ instruction: SolanaInstruction; discriminatorHex: string }> {
  const disc = await computeAnchorDiscriminator("swap");
  const data = concatBytes([
    disc,
    Uint8Array.of(SWAP_DIRECTION_TAG[params.direction]),
    writeU64LE(params.amountInMicro),
    writeU64LE(params.minOutputMicro),
  ]);
  const discriminatorHex = Array.from(disc)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  return {
    discriminatorHex,
    instruction: {
      programId: PM_AMM_PROGRAM_ID,
      keys: [
        { pubkey: params.signer, isSigner: true, isWritable: true },
        { pubkey: params.marketPda, isSigner: false, isWritable: true },
        { pubkey: params.userCollateralAta, isSigner: false, isWritable: true },
        { pubkey: params.vaultAta, isSigner: false, isWritable: true },
        { pubkey: PM_AMM_DEVNET_MUSDC_MINT, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ],
      data,
    },
  };
}

export interface CompiledInstructionV0 {
  programIdIndex: number;
  accountKeyIndexes: number[];
  data: Uint8Array;
}

export interface CompiledMessageV0 {
  version: 0;
  header: {
    numRequiredSignatures: number;
    numReadonlySignedAccounts: number;
    numReadonlyUnsignedAccounts: number;
  };
  staticAccountKeys: string[];
  recentBlockhash: string;
  compiledInstructions: CompiledInstructionV0[];
  messageBytes: Uint8Array;
}

/**
 * Compile instructions into a canonical Solana VersionedMessageV0 wire byte array:
 *   [0x80] (v0 version prefix)
 *   [header: 3 bytes]
 *   [compact-u16 numKeys][keys: 32 bytes each]
 *   [recentBlockhash: 32 bytes]
 *   [compact-u16 numIxs][ixs...]
 *   [0x00] (addressTableLookups count = 0)
 */
export function compileMessageV0(params: {
  payerKey: string;
  recentBlockhash: string;
  instructions: SolanaInstruction[];
}): CompiledMessageV0 {
  const keyMap = new Map<string, { isSigner: boolean; isWritable: boolean }>();
  const addKey = (pubkey: string, isSigner: boolean, isWritable: boolean) => {
    const raw = decodeBase58(pubkey);
    if (raw.length !== 32) {
      throw new RangeError(`Invalid 32-byte Solana pubkey: ${pubkey} (got ${raw.length} bytes)`);
    }
    const existing = keyMap.get(pubkey);
    if (existing) {
      existing.isSigner = existing.isSigner || isSigner;
      existing.isWritable = existing.isWritable || isWritable;
    } else {
      keyMap.set(pubkey, { isSigner, isWritable });
    }
  };

  // Fee payer is always index 0, writable signer
  addKey(params.payerKey, true, true);
  for (const ix of params.instructions) {
    for (const k of ix.keys) {
      addKey(k.pubkey, k.isSigner, k.isWritable);
    }
    addKey(ix.programId, false, false);
  }

  // Canonical Solana account ordering:
  // 1) Writable signers (payer first)
  // 2) Readonly signers
  // 3) Writable non-signers
  // 4) Readonly non-signers
  const entries = Array.from(keyMap.entries());
  const rank = (pubkey: string, m: { isSigner: boolean; isWritable: boolean }) => {
    if (pubkey === params.payerKey) return 0;
    if (m.isSigner && m.isWritable) return 1;
    if (m.isSigner && !m.isWritable) return 2;
    if (!m.isSigner && m.isWritable) return 3;
    return 4;
  };
  entries.sort((a, b) => rank(a[0], a[1]) - rank(b[0], b[1]));

  const staticAccountKeys = entries.map(([k]) => k);
  const indexOf = new Map<string, number>(staticAccountKeys.map((k, i) => [k, i]));

  let numRequiredSignatures = 0;
  let numReadonlySignedAccounts = 0;
  let numReadonlyUnsignedAccounts = 0;
  for (const [, m] of entries) {
    if (m.isSigner) {
      numRequiredSignatures++;
      if (!m.isWritable) numReadonlySignedAccounts++;
    } else if (!m.isWritable) {
      numReadonlyUnsignedAccounts++;
    }
  }

  const blockhashBytes = decodeBase58(params.recentBlockhash);
  if (blockhashBytes.length !== 32) {
    throw new RangeError(`Invalid 32-byte blockhash: ${params.recentBlockhash}`);
  }

  const compiledInstructions: CompiledInstructionV0[] = params.instructions.map((ix) => ({
    programIdIndex: indexOf.get(ix.programId)!,
    accountKeyIndexes: ix.keys.map((k) => indexOf.get(k.pubkey)!),
    data: ix.data,
  }));

  const parts: Uint8Array[] = [
    Uint8Array.of(0x80), // v0 prefix bit (128 | 0)
    Uint8Array.of(numRequiredSignatures, numReadonlySignedAccounts, numReadonlyUnsignedAccounts),
    encodeCompactU16(staticAccountKeys.length),
    ...staticAccountKeys.map((k) => decodeBase58(k)),
    blockhashBytes,
    encodeCompactU16(compiledInstructions.length),
  ];

  for (const ix of compiledInstructions) {
    parts.push(Uint8Array.of(ix.programIdIndex));
    parts.push(encodeCompactU16(ix.accountKeyIndexes.length));
    parts.push(Uint8Array.from(ix.accountKeyIndexes));
    parts.push(encodeCompactU16(ix.data.length));
    parts.push(ix.data);
  }

  parts.push(encodeCompactU16(0)); // 0 address table lookups

  return {
    version: 0,
    header: {
      numRequiredSignatures,
      numReadonlySignedAccounts,
      numReadonlyUnsignedAccounts,
    },
    staticAccountKeys,
    recentBlockhash: params.recentBlockhash,
    compiledInstructions,
    messageBytes: concatBytes(parts),
  };
}

export interface SignedVersionedTxV0 {
  version: "v0";
  broadcasted: false;
  payer: string;
  signatureBase58: string;
  serializedBase64: string;
  wireByteLength: number;
  compiledMessage: CompiledMessageV0;
  wireBytes: Uint8Array;
}

/** Sign a compiled VersionedMessageV0 offline with Ed25519 burner wallet (0 network broadcast) */
export async function signVersionedTransactionOffline(
  wallet: BurnerWallet,
  compiledMessage: CompiledMessageV0
): Promise<SignedVersionedTxV0> {
  if (compiledMessage.staticAccountKeys[0] !== wallet.publicKeyBase58) {
    throw new Error("Wallet public key must match fee payer (account key index 0)");
  }
  const { signatureBytes, signatureBase58 } = await signWithBurnerWallet(
    wallet,
    compiledMessage.messageBytes
  );
  const wireBytes = concatBytes([
    encodeCompactU16(1),
    signatureBytes,
    compiledMessage.messageBytes,
  ]);
  const serializedBase64 = Buffer.from(wireBytes).toString("base64");
  return {
    version: "v0",
    broadcasted: false,
    payer: wallet.publicKeyBase58,
    signatureBase58,
    serializedBase64,
    wireByteLength: wireBytes.length,
    compiledMessage,
    wireBytes,
  };
}

export interface DeserializedVersionedTxV0 {
  version: number;
  signatures: string[];
  header: {
    numRequiredSignatures: number;
    numReadonlySignedAccounts: number;
    numReadonlyUnsignedAccounts: number;
  };
  staticAccountKeys: string[];
  recentBlockhash: string;
  instructionCount: number;
  instructions: CompiledInstructionV0[];
  addressTableLookupCount: number;
  messageBytes: Uint8Array;
}

/** Deserialize raw Solana VersionedTransaction (v0) wire bytes and verify structural integrity */
export function deserializeVersionedTransactionV0(wireBytes: Uint8Array): DeserializedVersionedTxV0 {
  let off = 0;
  const [sigCount, sigLenBytes] = decodeCompactU16(wireBytes, off);
  off += sigLenBytes;
  const signatures: string[] = [];
  for (let i = 0; i < sigCount; i++) {
    signatures.push(encodeBase58(wireBytes.subarray(off, off + 64)));
    off += 64;
  }

  const messageStart = off;
  const versionPrefix = wireBytes[off++];
  if ((versionPrefix & 0x80) === 0) {
    throw new Error("Expected VersionedTransaction v0 prefix (0x80), received legacy message");
  }
  const version = versionPrefix & 0x7f;

  const numRequiredSignatures = wireBytes[off++];
  const numReadonlySignedAccounts = wireBytes[off++];
  const numReadonlyUnsignedAccounts = wireBytes[off++];

  const [keyCount, keyLenBytes] = decodeCompactU16(wireBytes, off);
  off += keyLenBytes;
  const staticAccountKeys: string[] = [];
  for (let i = 0; i < keyCount; i++) {
    staticAccountKeys.push(encodeBase58(wireBytes.subarray(off, off + 32)));
    off += 32;
  }

  const recentBlockhash = encodeBase58(wireBytes.subarray(off, off + 32));
  off += 32;

  const [ixCount, ixLenBytes] = decodeCompactU16(wireBytes, off);
  off += ixLenBytes;
  const instructions: CompiledInstructionV0[] = [];
  for (let i = 0; i < ixCount; i++) {
    const programIdIndex = wireBytes[off++];
    const [acctCount, acctLenBytes] = decodeCompactU16(wireBytes, off);
    off += acctLenBytes;
    const accountKeyIndexes = Array.from(wireBytes.subarray(off, off + acctCount));
    off += acctCount;
    const [dataLen, dataLenBytes] = decodeCompactU16(wireBytes, off);
    off += dataLenBytes;
    const data = wireBytes.subarray(off, off + dataLen);
    off += dataLen;
    instructions.push({ programIdIndex, accountKeyIndexes, data });
  }

  const [lutCount, lutLenBytes] = decodeCompactU16(wireBytes, off);
  off += lutLenBytes;
  if (off !== wireBytes.length) {
    throw new Error(`Trailing bytes in VersionedTransaction wire payload: ${wireBytes.length - off}`);
  }

  return {
    version,
    signatures,
    header: {
      numRequiredSignatures,
      numReadonlySignedAccounts,
      numReadonlyUnsignedAccounts,
    },
    staticAccountKeys,
    recentBlockhash,
    instructionCount: ixCount,
    instructions,
    addressTableLookupCount: lutCount,
    messageBytes: wireBytes.subarray(messageStart),
  };
}

/** Verify a serialized VersionedTransaction (v0) wire payload's Ed25519 signature completely offline */
export async function verifyVersionedTransactionOffline(wireBytes: Uint8Array): Promise<{
  valid: boolean;
  deserialized: DeserializedVersionedTxV0;
}> {
  const deserialized = deserializeVersionedTransactionV0(wireBytes);
  if (deserialized.signatures.length < 1 || deserialized.staticAccountKeys.length < 1) {
    return { valid: false, deserialized };
  }
  const valid = await verifyEd25519Signature({
    publicKeyBase58: deserialized.staticAccountKeys[0],
    message: deserialized.messageBytes,
    signatureBase58: deserialized.signatures[0],
  });
  return { valid, deserialized };
}

/**
 * End-to-end offline dry-run builder for a PerpPulse pm-AMM Swap VersionedTransaction (v0):
 * Combines ComputeBudget (CU limit + priority fee) + Anchor pm-AMM::swap + SPL Memo v2 receipt.
 */
export async function buildSignedDryRunSwapTransactionV0(params: {
  wallet: BurnerWallet;
  marketId: string;
  marketPda?: string;
  poolPriceYes: number;
  poolLiquidityLeff: number;
  direction: SwapDirection;
  amountInHuman: number;
  slippageBps?: number;
  recentBlockhash?: string;
}): Promise<{
  signedTx: SignedVersionedTxV0;
  verified: boolean;
  discriminatorHex: string;
  memoText: string;
  amountInMicro: string;
  minOutputMicro: string;
}> {
  const marketPda = params.marketPda ?? PM_AMM_PROGRAM_ID;
  const safeSwap = buildSafeSwapPayload({
    marketPda,
    poolPriceYes: params.poolPriceYes,
    poolLiquidityLeff: params.poolLiquidityLeff,
    direction: params.direction,
    amountInHuman: params.amountInHuman,
    slippageBps: params.slippageBps ?? 75,
  });

  const amountInMicro = toMicroUsdc(params.amountInHuman);
  const minOutputMicro = BigInt(safeSwap.minOutputMicro);

  const { instruction: swapIx, discriminatorHex } = await buildPmAmmSwapIx({
    signer: params.wallet.publicKeyBase58,
    marketPda,
    userCollateralAta: params.wallet.publicKeyBase58, // placeholder ATA for offline dry-run
    vaultAta: PM_AMM_DEVNET_MUSDC_MINT,
    direction: params.direction,
    amountInMicro,
    minOutputMicro,
  });

  const memoText = `PERPPULSE:v1|mkt=${params.marketId}|dir=${params.direction}|in=${amountInMicro}|minOut=${minOutputMicro}|zeroLiq=true`;

  const compiled = compileMessageV0({
    payerKey: params.wallet.publicKeyBase58,
    recentBlockhash: params.recentBlockhash ?? OFFLINE_DRY_RUN_BLOCKHASH,
    instructions: [
      buildSetComputeUnitLimitIx(250_000),
      buildSetComputeUnitPriceIx(1_000n),
      swapIx,
      buildSplMemoIx(memoText, params.wallet.publicKeyBase58),
    ],
  });

  const signedTx = await signVersionedTransactionOffline(params.wallet, compiled);
  const { valid } = await verifyVersionedTransactionOffline(signedTx.wireBytes);

  return {
    signedTx,
    verified: valid,
    discriminatorHex,
    memoText,
    amountInMicro: amountInMicro.toString(),
    minOutputMicro: minOutputMicro.toString(),
  };
}
