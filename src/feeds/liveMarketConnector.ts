/**
 * Live Multi-Venue Perp & Solana On-Chain Pyth Oracle Connector
 * Zero API keys required. Direct Solana RPC Borsh decoding of Pyth PriceUpdateV2 accounts
 * + Jupiter Lite Price v3 + Hyperliquid / Binance / Bybit / OKX Perp Funding & Basis feeds.
 */

export const SOLANA_MAINNET_RPC =
  process.env.SOLANA_MAINNET_RPC_URL ?? "https://api.mainnet-beta.solana.com";
export const SOLANA_DEVNET_RPC =
  process.env.SOLANA_DEVNET_RPC_URL ?? "https://api.devnet.solana.com";

export const PM_AMM_PROGRAM_ID = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
export const PM_AMM_DEVNET_MUSDC_MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
export const PM_AMM_MAINNET_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export const PYTH_SOLANA_ACCOUNTS = {
  SOL_USD: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
  BTC_USD: "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo",
  ETH_USD: "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC",
} as const;

export interface PythDecodedPrice {
  symbol: string;
  account: string;
  feedIdHex: string;
  price: number;
  confidence: number;
  exponent: number;
  publishTime: number;
  emaPrice: number;
  verificationLevel: "Full" | "Partial";
}

export interface PerpVenueSnapshot {
  venue: "Hyperliquid" | "Binance" | "Bybit" | "OKX";
  symbol: string;
  markPrice: number;
  indexPrice: number;
  basisBps: number;
  fundingRate8hBps: number;
  fundingAprPct: number;
  openInterestUsd?: number;
}

export interface DevnetPmAmmHealth {
  rpcUrl: string;
  slot: number;
  programId: string;
  programExecutable: boolean;
  v2MarketAccountCount: number;
}

/**
 * Pure binary Borsh decoder for Pyth Solana Receiver `PriceUpdateV2` account data.
 * Layout:
 *   [0..8)   Anchor discriminator
 *   [8..40)  write_authority (Pubkey)
 *   [40]     verification_level enum tag: 0 = Partial { num_signatures: u8 } (2 bytes), 1 = Full (1 byte)
 *   [off..off+32) feed_id ([u8; 32])
 *   +32: price (i64 LE)
 *   +40: conf (u64 LE)
 *   +48: exponent (i32 LE)
 *   +52: publish_time (i64 LE)
 *   +60: prev_publish_time (i64 LE)
 *   +68: ema_price (i64 LE)
 *   +76: ema_conf (u64 LE)
 */
export function decodePythPriceUpdateV2(
  rawBase64: string,
  symbol: string,
  account: string
): PythDecodedPrice {
  const buf = Buffer.from(rawBase64, "base64");
  if (buf.length < 120) {
    throw new Error(`Pyth PriceUpdateV2 buffer too short (${buf.length} bytes)`);
  }
  const vTag = buf.readUInt8(40);
  const offset = vTag === 1 ? 41 : 42;
  const feedIdHex = "0x" + buf.subarray(offset, offset + 32).toString("hex");
  const priceRaw = Number(buf.readBigInt64LE(offset + 32));
  const confRaw = Number(buf.readBigUInt64LE(offset + 40));
  const exponent = buf.readInt32LE(offset + 48);
  const publishTime = Number(buf.readBigInt64LE(offset + 52));
  const emaPriceRaw = Number(buf.readBigInt64LE(offset + 68));
  const scale = Math.pow(10, exponent);

  return {
    symbol,
    account,
    feedIdHex,
    price: Number((priceRaw * scale).toFixed(6)),
    confidence: Number((confRaw * scale).toFixed(6)),
    exponent,
    publishTime,
    emaPrice: Number((emaPriceRaw * scale).toFixed(6)),
    verificationLevel: vTag === 1 ? "Full" : "Partial",
  };
}

async function fetchJson<T>(url: string, init?: RequestInit, timeoutMs = 9000): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: {
        "User-Agent": "PerpPulse/0.1",
        Accept: "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function solanaRpc<T>(rpcUrl: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetchJson<{ result?: T; error?: { message: string } }>(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (res.error) throw new Error(`Solana RPC ${method} error: ${res.error.message}`);
  return res.result as T;
}

/** Read live Pyth PriceUpdateV2 feeds directly from Solana RPC (zero API key) */
export async function fetchOnChainPythPrices(
  rpcUrl = SOLANA_MAINNET_RPC
): Promise<PythDecodedPrice[]> {
  const entries = Object.entries(PYTH_SOLANA_ACCOUNTS);
  const accounts = entries.map(([, addr]) => addr);
  const result = await solanaRpc<{ value: Array<{ data: [string, string] } | null> }>(
    rpcUrl,
    "getMultipleAccounts",
    [accounts, { encoding: "base64" }]
  );
  const decoded: PythDecodedPrice[] = [];
  entries.forEach(([symbol, addr], idx) => {
    const acc = result.value[idx];
    if (acc?.data?.[0]) {
      decoded.push(decodePythPriceUpdateV2(acc.data[0], symbol, addr));
    }
  });
  return decoded;
}

/** Verify live Solana Devnet pm-AMM program & count active v2 443-byte market accounts */
export async function fetchDevnetPmAmmHealth(
  rpcUrl = SOLANA_DEVNET_RPC
): Promise<DevnetPmAmmHealth> {
  const [slot, progAcc, marketAccs] = await Promise.all([
    solanaRpc<number>(rpcUrl, "getSlot", []),
    solanaRpc<{ value: { executable: boolean } | null }>(rpcUrl, "getAccountInfo", [
      PM_AMM_PROGRAM_ID,
      { encoding: "base64" },
    ]),
    solanaRpc<Array<{ pubkey: string }>>(rpcUrl, "getProgramAccounts", [
      PM_AMM_PROGRAM_ID,
      { dataSlice: { offset: 0, length: 0 }, filters: [{ dataSize: 443 }] },
    ]),
  ]);

  return {
    rpcUrl,
    slot,
    programId: PM_AMM_PROGRAM_ID,
    programExecutable: Boolean(progAcc.value?.executable),
    v2MarketAccountCount: marketAccs.length,
  };
}

export const TWELVE_PERP_ASSETS = [
  "SOL",
  "BTC",
  "ETH",
  "SUI",
  "XRP",
  "DOGE",
  "AVAX",
  "LINK",
  "ARB",
  "OP",
  "AAVE",
  "HYPE",
] as const;

export type TrackedPerpAsset = (typeof TWELVE_PERP_ASSETS)[number];

/** Fetch live perp funding & basis across Hyperliquid, Binance, Bybit, and OKX */
export async function fetchMultiVenuePerpFeeds(
  symbols: readonly string[] = TWELVE_PERP_ASSETS
): Promise<PerpVenueSnapshot[]> {
  const snapshots: PerpVenueSnapshot[] = [];

  // 1. Hyperliquid (1h funding -> scale x8 to 8h bps for cross-venue comparability)
  try {
    const [meta, ctxs] = await fetchJson<
      [
        { universe: Array<{ name: string }> },
        Array<{ funding: string; markPx: string; oraclePx: string; openInterest: string }>,
      ]
    >("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
    });
    for (const sym of symbols) {
      const idx = meta.universe.findIndex((u) => u.name === sym);
      if (idx >= 0 && ctxs[idx]) {
        const c = ctxs[idx];
        const mark = Number(c.markPx);
        const index = Number(c.oraclePx);
        const f1h = Number(c.funding);
        const f8hBps = f1h * 8 * 10_000;
        snapshots.push({
          venue: "Hyperliquid",
          symbol: sym,
          markPrice: mark,
          indexPrice: index,
          basisBps: Number((((mark - index) / index) * 10_000).toFixed(2)),
          fundingRate8hBps: Number(f8hBps.toFixed(4)),
          fundingAprPct: Number((f1h * 24 * 365 * 100).toFixed(2)),
          openInterestUsd: Math.round(Number(c.openInterest) * mark),
        });
      }
    }
  } catch {
    // Non-fatal; other venues remain live
  }

  // 2. Binance Futures
  await Promise.all(
    symbols.map(async (sym) => {
      try {
        const d = await fetchJson<{
          markPrice: string;
          indexPrice: string;
          lastFundingRate: string;
        }>(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${sym}USDT`);
        const mark = Number(d.markPrice);
        const index = Number(d.indexPrice);
        const f8h = Number(d.lastFundingRate);
        snapshots.push({
          venue: "Binance",
          symbol: sym,
          markPrice: mark,
          indexPrice: index,
          basisBps: Number((((mark - index) / index) * 10_000).toFixed(2)),
          fundingRate8hBps: Number((f8h * 10_000).toFixed(4)),
          fundingAprPct: Number((f8h * 3 * 365 * 100).toFixed(2)),
        });
      } catch {
        // Non-fatal
      }
    })
  );

  // 3. Bybit Linear Perps
  await Promise.all(
    symbols.map(async (sym) => {
      try {
        const d = await fetchJson<{
          result?: {
            list?: Array<{
              markPrice: string;
              indexPrice: string;
              fundingRate: string;
              openInterestValue: string;
            }>;
          };
        }>(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${sym}USDT`);
        const item = d.result?.list?.[0];
        if (item) {
          const mark = Number(item.markPrice);
          const index = Number(item.indexPrice);
          const f8h = Number(item.fundingRate);
          snapshots.push({
            venue: "Bybit",
            symbol: sym,
            markPrice: mark,
            indexPrice: index,
            basisBps: Number((((mark - index) / index) * 10_000).toFixed(2)),
            fundingRate8hBps: Number((f8h * 10_000).toFixed(4)),
            fundingAprPct: Number((f8h * 3 * 365 * 100).toFixed(2)),
            openInterestUsd: Math.round(Number(item.openInterestValue)),
          });
        }
      } catch {
        // Non-fatal
      }
    })
  );

  // 4. OKX Perpetual Swaps (funding rate)
  await Promise.all(
    symbols.map(async (sym) => {
      try {
        const d = await fetchJson<{
          data?: Array<{ fundingRate: string }>;
        }>(`https://www.okx.com/api/v5/public/funding-rate?instId=${sym}-USDT-SWAP`);
        const f8h = Number(d.data?.[0]?.fundingRate);
        if (Number.isFinite(f8h)) {
          const ref = snapshots.find((s) => s.symbol === sym);
          snapshots.push({
            venue: "OKX",
            symbol: sym,
            markPrice: ref?.markPrice ?? 0,
            indexPrice: ref?.indexPrice ?? 0,
            basisBps: 0,
            fundingRate8hBps: Number((f8h * 10_000).toFixed(4)),
            fundingAprPct: Number((f8h * 3 * 365 * 100).toFixed(2)),
          });
        }
      } catch {
        // Non-fatal
      }
    })
  );

  return snapshots;
}
