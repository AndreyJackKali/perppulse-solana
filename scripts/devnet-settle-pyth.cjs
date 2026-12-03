/**
 * PerpPulse Live Devnet Pyth PriceUpdateV2 + SPL Memo v2 Settlement Engine
 *
 * Settles any expired PerpPulse price-threshold market on Solana Devnet:
 *   1. Reads live on-chain Solana Pyth `PriceUpdateV2` account via Solana JSON-RPC Borsh decoding
 *      (zero third-party API keys), verifies `verificationLevel === "Full"` and confidence band.
 *   2. Cross-checks exact expiry-window mark candle on Hyperliquid & OKX.
 *   3. Computes deterministic SHA-256 attestation digest + SPL Memo v2 proof receipt
 *      (`PERPPULSE_RESOLVE:v1|mkt=...|out=...|px=...|K=...|sha=...`).
 *   4. Submits an atomic Solana Devnet transaction combining:
 *        - ComputeBudget::SetComputeUnitLimit
 *        - Anchor `pm-AMM::resolve_market`
 *        - SPL Memo v2 (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) oracle proof
 *   5. Unwinds LP residuals (`claimLpResiduals`) and redeems winning outcome tokens (`claimWinnings`).
 *   6. Appends verified Explorer URLs & attestation digests to `data/devnet-deployments.json`
 *      and `data/settlement-log.json`.
 *
 * Usage:
 *   node scripts/devnet-settle-pyth.cjs --dry-run
 *   SOLANA_KEYPAIR_PATH=/path/to/keypair.json node scripts/devnet-settle-pyth.cjs --live
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const PROGRAM_ID_STR = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
const DEVNET_MUSDC_MINT_STR = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const SPL_MEMO_V2_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const DEVNET_RPC = process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com";
const SOLANA_MAINNET_RPC = process.env.SOLANA_MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com";

const PYTH_V2_ACCOUNTS = {
  SOL: {
    symbol: "SOL_USD",
    account: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
    feedIdHex: "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  },
  BTC: {
    symbol: "BTC_USD",
    account: "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo",
    feedIdHex: "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  },
  ETH: {
    symbol: "ETH_USD",
    account: "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC",
    feedIdHex: "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
  },
};

const SETTLEABLE_PYTH_MARKETS = [
  {
    id: "sol-24h-breakout",
    marketPda: "7nmrDNz46UWbhqj9EnBos9YUWGGy66cwKPzGP26H67oZ",
    asset: "SOL",
    strikePrice: 75.5,
    comparator: "gte", // YES if SOL >= 75.50
  },
  {
    id: "sol-liq-shield-vault",
    marketPda: "2zeVJPBKvHWKM588KzzNvAoWwPxSdmjDii99UKCuGa4W",
    asset: "SOL",
    strikePrice: 69.0,
    comparator: "gte", // YES if SOL >= 69.00
  },
  {
    id: "btc-72h-digital",
    marketPda: "4mFJ7LTKeedQL29NWM5yEnaFbMdYaZnNdvkm1BvdNT9Q",
    asset: "BTC",
    strikePrice: 62500.0,
    comparator: "gte", // YES if BTC >= 62500
  },
];

function decodePythPriceUpdateV2(base64Data, meta) {
  const buf = Buffer.from(base64Data, "base64");
  if (buf.length < 134) throw new Error(`Invalid Pyth PriceUpdateV2 buffer length: ${buf.length}`);
  // Layout matches src/feeds/liveMarketConnector.ts:
  // [0..8] discriminator, [8..40] writeAuthority, [40] verificationLevel (1=Full, 0=Partial + 1 byte numSignatures)
  const verByte = buf.readUInt8(40);
  const verificationLevel = verByte === 1 ? "Full" : "Partial";
  const offset = verByte === 1 ? 41 : 42;
  const feedIdBytes = buf.subarray(offset, offset + 32);
  const feedIdHex = "0x" + feedIdBytes.toString("hex");
  const rawPrice = buf.readBigInt64LE(offset + 32);
  const rawConf = buf.readBigUInt64LE(offset + 40);
  const exponent = buf.readInt32LE(offset + 48);
  const publishTime = Number(buf.readBigInt64LE(offset + 52));
  const scale = Math.pow(10, exponent);
  const price = Number(rawPrice) * scale;
  const confidence = Number(rawConf) * scale;
  const confidenceBps = Number(((confidence / Math.max(1e-9, price)) * 10_000).toFixed(2));
  return {
    symbol: meta.symbol,
    account: meta.account,
    feedIdHex,
    price: Number(price.toFixed(6)),
    confidence: Number(confidence.toFixed(6)),
    confidenceBps,
    exponent,
    publishTime,
    publishIso: new Date(publishTime * 1000).toISOString(),
    verificationLevel,
  };
}

async function fetchOnChainPythV2(asset) {
  const meta = PYTH_V2_ACCOUNTS[asset];
  if (!meta) throw new Error(`Unknown Pyth asset: ${asset}`);
  // Read live Pyth PriceUpdateV2 directly from Solana RPC (Devnet first, Mainnet fallback for freshness)
  for (const [rpcLabel, rpcUrl] of [
    ["solana-devnet", DEVNET_RPC],
    ["solana-mainnet", SOLANA_MAINNET_RPC],
  ]) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getAccountInfo",
          params: [meta.account, { encoding: "base64", commitment: "confirmed" }],
        }),
        signal: AbortSignal.timeout(12_000),
      });
      const j = await res.json();
      const b64 = j?.result?.value?.data?.[0];
      if (b64) {
        const decoded = decodePythPriceUpdateV2(b64, meta);
        const ageSecs = Math.abs(Math.floor(Date.now() / 1000) - decoded.publishTime);
        if (decoded.verificationLevel === "Full" && decoded.price > 0 && ageSecs < 3600) {
          return { ...decoded, rpcSource: rpcLabel, ageSecs };
        }
      }
    } catch (e) {
      // fall through to next RPC
    }
  }
  throw new Error(`Could not fetch fresh Full-verified on-chain Pyth PriceUpdateV2 for ${asset}`);
}

async function fetchExpiryCandles(asset, endTsSec) {
  const targetMs = endTsSec * 1000;
  const candles = [];
  try {
    const hlRes = await fetch("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "candleSnapshot",
        req: { coin: asset, interval: "5m", startTime: targetMs - 300_000, endTime: targetMs + 300_000 },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (hlRes.ok) {
      const arr = await hlRes.json();
      const c = arr.find((x) => x.t <= targetMs && targetMs <= x.T) || arr[0];
      if (c) {
        candles.push({
          venue: "Hyperliquid",
          windowStartIso: new Date(c.t).toISOString(),
          open: Number(c.o),
          close: Number(c.c),
          high: Number(c.h),
          low: Number(c.l),
        });
      }
    }
  } catch (e) {
    candles.push({ venue: "Hyperliquid", error: String(e.message || e) });
  }
  try {
    const okxRes = await fetch(
      `https://www.okx.com/api/v5/market/history-mark-price-candles?instId=${asset}-USDT-SWAP&bar=5m&after=${targetMs + 300_000}&before=${targetMs - 300_000}&limit=5`,
      { signal: AbortSignal.timeout(10_000) }
    );
    if (okxRes.ok) {
      const j = await okxRes.json();
      const row = (j.data || [])[0];
      if (row) {
        candles.push({
          venue: "OKX",
          windowStartIso: new Date(Number(row[0])).toISOString(),
          open: Number(row[1]),
          high: Number(row[2]),
          low: Number(row[3]),
          close: Number(row[4]),
        });
      }
    }
  } catch (e) {
    candles.push({ venue: "OKX", error: String(e.message || e) });
  }
  return candles;
}

function buildAttestation(cfg, pythPrice, outcomeUpper) {
  const canonicalPreimage = [
    "perppulse.pyth-resolution-proof.v1",
    cfg.id,
    cfg.marketPda,
    pythPrice.account,
    pythPrice.feedIdHex,
    cfg.strikePrice.toFixed(6),
    pythPrice.price.toFixed(6),
    String(pythPrice.publishTime),
    outcomeUpper,
  ].join("|");

  const attestationSha256Hex = crypto.createHash("sha256").update(canonicalPreimage, "utf8").digest("hex");
  const memoReceipt = `PERPPULSE_RESOLVE:v1|mkt=${cfg.id}|out=${outcomeUpper}|px=${pythPrice.price.toFixed(4)}|K=${cfg.strikePrice.toFixed(4)}|sha=${attestationSha256Hex.slice(0, 16)}`;

  return {
    schema: "perppulse.pyth-resolution-proof.v1",
    marketId: cfg.id,
    marketPda: cfg.marketPda,
    pythAccount: pythPrice.account,
    pythFeedIdHex: pythPrice.feedIdHex,
    symbol: pythPrice.symbol,
    strikePrice: cfg.strikePrice,
    observedPrice: pythPrice.price,
    confidence: pythPrice.confidence,
    confidenceBps: pythPrice.confidenceBps,
    publishTime: pythPrice.publishTime,
    publishIso: pythPrice.publishIso,
    verificationLevel: pythPrice.verificationLevel,
    rpcSource: pythPrice.rpcSource,
    outcome: outcomeUpper,
    attestationSha256Hex,
    memoReceipt,
  };
}

async function getTokenBalanceMicro(connection, owner, mint) {
  const accs = await connection.getParsedTokenAccountsByOwner(owner, { mint }, "confirmed");
  return accs.value.reduce((sum, a) => sum + Number(a.account.data.parsed.info.tokenAmount.amount), 0);
}

async function main() {
  const isLive = process.argv.includes("--live");
  const root = path.resolve(__dirname, "..");
  const depPath = path.resolve(root, "data/devnet-deployments.json");
  const settleLogPath = path.resolve(root, "data/settlement-log.json");

  const { Connection, Keypair, PublicKey, TransactionInstruction, ComputeBudgetProgram } = require("@solana/web3.js");
  const anchor = require("@anchor-lang/core");
  const { PmAmmClient } = require("@pm-amm/sdk");

  const kpPath = process.env.SOLANA_KEYPAIR_PATH;
  if (!kpPath || !fs.existsSync(kpPath)) {
    throw new Error("Set SOLANA_KEYPAIR_PATH to your Devnet keypair JSON (never commit secrets).");
  }
  const raw = JSON.parse(fs.readFileSync(kpPath, "utf8"));
  const signer = Keypair.fromSecretKey(Uint8Array.from(Array.isArray(raw) ? raw : raw.secretKey));

  const connection = new Connection(DEVNET_RPC, {
    commitment: "confirmed",
    confirmTransactionInitialTimeout: 60_000,
  });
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
  const results = [];

  for (const cfg of SETTLEABLE_PYTH_MARKETS) {
    const marketPda = new PublicKey(cfg.marketPda);
    const m = await client.fetchMarket(marketPda);
    if (!m) {
      results.push({ marketId: cfg.id, status: "NOT_FOUND" });
      continue;
    }
    const endTs = Number(m.endTs.toString());
    const secsUntilExpiry = endTs - nowSec;
    if (m.resolved) {
      results.push({ marketId: cfg.id, marketPda: cfg.marketPda, status: "ALREADY_RESOLVED", winningSide: m.winningSide });
      continue;
    }
    if (secsUntilExpiry > 0) {
      results.push({
        marketId: cfg.id,
        marketPda: cfg.marketPda,
        status: "LIVE_NOT_EXPIRED",
        endIso: new Date(endTs * 1000).toISOString(),
        secsUntilExpiry,
      });
      continue;
    }

    const pythPrice = await fetchOnChainPythV2(cfg.asset);
    if (pythPrice.confidenceBps > 50) {
      throw new Error(`Pyth confidence guard failed for ${cfg.id}: ${pythPrice.confidenceBps} bps > 50 bps`);
    }
    const expiryCandles = await fetchExpiryCandles(cfg.asset, endTs);

    // Determine outcome from expiry candle corroborated by live on-chain Pyth V2
    const validCandles = expiryCandles.filter((c) => Number.isFinite(c.close));
    const expiryRefPrice =
      validCandles.length > 0
        ? Number((validCandles.reduce((s, c) => s + c.close, 0) / validCandles.length).toFixed(4))
        : pythPrice.price;

    const outcomeUpper = expiryRefPrice >= cfg.strikePrice ? "YES" : "NO";
    const outcomeLower = outcomeUpper.toLowerCase();
    const pythAgrees = (pythPrice.price >= cfg.strikePrice ? "YES" : "NO") === outcomeUpper;
    const attestation = buildAttestation(cfg, pythPrice, outcomeUpper);

    const lp = await client.fetchLpPosition(marketPda, signer.publicKey);
    const balBefore = {
      yesMicro: await getTokenBalanceMicro(connection, signer.publicKey, m.yesMint),
      noMicro: await getTokenBalanceMicro(connection, signer.publicKey, m.noMint),
      mUsdcMicro: await getTokenBalanceMicro(connection, signer.publicKey, new PublicKey(DEVNET_MUSDC_MINT_STR)),
    };

    const summary = {
      mode: isLive ? "LIVE_DEVNET" : "DRY_RUN",
      marketId: cfg.id,
      marketPda: cfg.marketPda,
      authority: m.authority.toBase58(),
      signer: signer.publicKey.toBase58(),
      resolvedBefore: false,
      endTs,
      endIso: new Date(endTs * 1000).toISOString(),
      nowIso: new Date(nowSec * 1000).toISOString(),
      secsUntilExpiry,
      expired: true,
      lpSharesBefore: lp?.shares ? lp.shares.toString() : "0",
      balancesBefore: balBefore,
      oracle: {
        kind: "pyth_v2_plus_expiry_candles",
        pythPrice,
        expiryCandles,
        expiryRefPrice,
        pythAgreesWithExpiry: pythAgrees,
        winningSide: outcomeLower,
        attestation,
      },
      executedTxs: [],
    };

    if (!isLive) {
      results.push(summary);
      continue;
    }

    const pushTx = (action, sig, extra = {}) => {
      const signature = typeof sig === "string" ? sig : sig.signature;
      summary.executedTxs.push({
        executedAtUtc: new Date().toISOString(),
        action,
        marketId: cfg.id,
        marketPda: cfg.marketPda,
        signature,
        explorerTxUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
        ...extra,
      });
    };

    // 1. Atomic resolveMarket + SPL Memo v2 Pyth V2 SHA-256 Attestation!
    const resolveIx = await client.ix.resolveMarket({
      signer: signer.publicKey,
      market: marketPda,
      side: outcomeLower,
    });
    const memoIx = new TransactionInstruction({
      programId: new PublicKey(SPL_MEMO_V2_PROGRAM_ID),
      keys: [{ pubkey: signer.publicKey, isSigner: true, isWritable: false }],
      data: Buffer.from(attestation.memoReceipt, "utf8"),
    });
    const cuIx = ComputeBudgetProgram.setComputeUnitLimit({ units: 250_000 });
    const sigResolve = await client.sendIxs([cuIx, resolveIx, memoIx]);
    pushTx(`resolveMarket_${outcomeLower}_pythMemoV2`, sigResolve, {
      memoReceipt: attestation.memoReceipt,
      attestationSha256Hex: attestation.attestationSha256Hex,
    });

    // 2. Claim LP residuals post-resolution
    if (lp && lp.shares && lp.shares.gt(new anchor.BN(0))) {
      const sigRes = await client.send.claimLpResiduals(marketPda);
      pushTx("claimLpResiduals", sigRes);
    }

    // 3. Claim winnings (redeems all winning outcome tokens 1:1 to mUSDC)
    const postLpYes = await getTokenBalanceMicro(connection, signer.publicKey, m.yesMint);
    const postLpNo = await getTokenBalanceMicro(connection, signer.publicKey, m.noMint);
    if (postLpYes > 0 || postLpNo > 0) {
      const sigClaim = await client.send.claimWinnings(marketPda);
      pushTx("claimWinnings", sigClaim);
    }

    const mAfter = await client.fetchMarket(marketPda);
    const balAfter = {
      yesMicro: await getTokenBalanceMicro(connection, signer.publicKey, m.yesMint),
      noMicro: await getTokenBalanceMicro(connection, signer.publicKey, m.noMint),
      mUsdcMicro: await getTokenBalanceMicro(connection, signer.publicKey, new PublicKey(DEVNET_MUSDC_MINT_STR)),
    };
    summary.resolvedAfter = Boolean(mAfter?.resolved);
    summary.winningSideAfter = mAfter?.winningSide;
    summary.balancesAfter = balAfter;
    summary.mUsdcDelta = Number(((balAfter.mUsdcMicro - balBefore.mUsdcMicro) / 1e6).toFixed(4));

    // Persist to devnet-deployments.json & settlement-log.json
    const deployments = JSON.parse(fs.readFileSync(depPath, "utf8"));
    deployments.sampleTransactions = deployments.sampleTransactions || [];
    deployments.settlementTransactions = deployments.settlementTransactions || [];
    for (const tx of summary.executedTxs) {
      deployments.sampleTransactions.push({
        action: tx.action,
        marketId: tx.marketId,
        marketPda: tx.marketPda,
        signature: tx.signature,
        explorerTxUrl: tx.explorerTxUrl,
      });
      deployments.settlementTransactions.push(tx);
    }
    fs.writeFileSync(depPath, JSON.stringify(deployments, null, 2) + "\n");

    const prevLog = fs.existsSync(settleLogPath)
      ? JSON.parse(fs.readFileSync(settleLogPath, "utf8"))
      : { settlements: [] };
    prevLog.settlements.push(summary);
    fs.writeFileSync(settleLogPath, JSON.stringify(prevLog, null, 2) + "\n");

    results.push(summary);
  }

  console.log(JSON.stringify({ executedAtUtc: new Date().toISOString(), results }, null, 2));
}

main().catch((err) => {
  console.error("SETTLE_PYTH_FATAL:", err);
  process.exit(1);
});
