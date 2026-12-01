/**
 * PerpPulse Live Devnet Market #2 Settlement & Lifecycle Closer
 *
 * Settles Market #2 ("Will SOL 8h Cross-Venue Perp Funding Print Positive (> 0 bps)?",
 * PDA `62ciLPo54UrnkjbSE5AmqiPZN5fbpaaQAw6Yt8eJZQF5`) once `nowSec >= endTs` (`2026-12-01T21:30:33Z`),
 * using live cross-venue SOL perp funding rates (Hyperliquid + OKX + Bybit/Binance fallback):
 *   1. Fetches live SOL funding rate across perpetual venues and determines `winningSide` ("yes" if > 0 bps, else "no").
 *   2. Calls `resolveMarket(marketPda, winningSide)` (if not already resolved).
 *   3. Calls `withdrawLiquidity(marketPda, lpPosition.shares)` (with fallback to `claimLpResiduals`) to unwind LP shares.
 *   4. Calls `claimWinnings(marketPda)` to burn YES+NO outcome tokens and redeem winning tokens 1:1 for mUSDC.
 *   5. Appends verified Devnet signatures & Explorer URLs to `data/devnet-deployments.json` and `data/settlement-log.json`.
 *
 * Usage:
 *   node scripts/devnet-resolve-market2.cjs --dry-run
 *   SOLANA_KEYPAIR_PATH=/path/to/keypair.json node scripts/devnet-resolve-market2.cjs --live
 */

const fs = require("node:fs");
const path = require("node:path");

const PROGRAM_ID_STR = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
const DEVNET_MUSDC_MINT_STR = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const MARKET_2_ID = "sol-funding-flip";
const MARKET_2_PDA_STR = "62ciLPo54UrnkjbSE5AmqiPZN5fbpaaQAw6Yt8eJZQF5";
const DEVNET_RPC = process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com";

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchLiveSolFunding8hBps() {
  const venues = [];

  // 1. Hyperliquid (1h funding rate -> 8h bps = rate * 8 * 10_000)
  try {
    const hl = await fetchJson("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
    });
    const universe = hl?.[0]?.universe || [];
    const ctxs = hl?.[1] || [];
    const idx = universe.findIndex((u) => u.name === "SOL");
    if (idx >= 0 && ctxs[idx]?.funding !== undefined) {
      const rate1h = Number(ctxs[idx].funding);
      if (Number.isFinite(rate1h)) {
        venues.push({
          venue: "Hyperliquid",
          rawRate: rate1h,
          intervalHours: 1,
          funding8hBps: Number((rate1h * 8 * 10_000).toFixed(4)),
          markPx: Number(ctxs[idx].markPx || 0),
        });
      }
    }
  } catch (e) {
    venues.push({ venue: "Hyperliquid", error: String(e.message || e) });
  }

  // 2. OKX (8h funding rate -> bps = rate * 10_000)
  try {
    const okx = await fetchJson(
      "https://www.okx.com/api/v5/public/funding-rate?instId=SOL-USDT-SWAP"
    );
    const rate8h = Number(okx?.data?.[0]?.fundingRate);
    if (Number.isFinite(rate8h)) {
      venues.push({
        venue: "OKX",
        rawRate: rate8h,
        intervalHours: 8,
        funding8hBps: Number((rate8h * 10_000).toFixed(4)),
      });
    }
  } catch (e) {
    venues.push({ venue: "OKX", error: String(e.message || e) });
  }

  // 3. Bybit (8h funding rate -> bps = rate * 10_000)
  try {
    const bybit = await fetchJson(
      "https://api.bybit.com/v5/market/tickers?category=linear&symbol=SOLUSDT"
    );
    const rate8h = Number(bybit?.result?.list?.[0]?.fundingRate);
    if (Number.isFinite(rate8h)) {
      venues.push({
        venue: "Bybit",
        rawRate: rate8h,
        intervalHours: 8,
        funding8hBps: Number((rate8h * 10_000).toFixed(4)),
      });
    }
  } catch (e) {
    venues.push({ venue: "Bybit", error: String(e.message || e) });
  }

  const valid = venues.filter((v) => Number.isFinite(v.funding8hBps));
  if (valid.length === 0) {
    throw new Error("Could not fetch live SOL funding rate from any venue.");
  }
  const mean8hBps = Number(
    (valid.reduce((s, v) => s + v.funding8hBps, 0) / valid.length).toFixed(4)
  );
  return {
    fetchedAtUtc: new Date().toISOString(),
    venues,
    validCount: valid.length,
    meanFunding8hBps: mean8hBps,
    winningSide: mean8hBps > 0 ? "yes" : "no",
  };
}

async function getTokenBalanceMicro(connection, owner, mint) {
  const accs = await connection.getParsedTokenAccountsByOwner(owner, { mint });
  return accs.value.reduce(
    (sum, a) => sum + Number(a.account.data.parsed.info.tokenAmount.amount),
    0
  );
}

async function main() {
  const argv = process.argv.slice(2);
  const isLive = argv.includes("--live");
  const root = path.resolve(__dirname, "..");
  const depPath = path.resolve(root, "data/devnet-deployments.json");
  const settleLogPath = path.resolve(root, "data/settlement-log.json");

  const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
  const anchor = require("@anchor-lang/core");
  const { PmAmmClient } = require("@pm-amm/sdk");

  const kpPath =
    process.env.SOLANA_KEYPAIR_PATH ||
    "/home/ubuntu/gemini neon/gemini4-neon-vps-autonomy/secrets/solana_keypair.json";

  let signer;
  if (isLive) {
    if (!fs.existsSync(kpPath)) {
      throw new Error(`Keypair not found at ${kpPath}`);
    }
    const raw = JSON.parse(fs.readFileSync(kpPath, "utf8"));
    signer = Keypair.fromSecretKey(Uint8Array.from(Array.isArray(raw) ? raw : raw.secretKey));
  } else if (fs.existsSync(kpPath)) {
    const raw = JSON.parse(fs.readFileSync(kpPath, "utf8"));
    signer = Keypair.fromSecretKey(Uint8Array.from(Array.isArray(raw) ? raw : raw.secretKey));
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

  const marketPda = new PublicKey(MARKET_2_PDA_STR);
  const m = await client.fetchMarket(marketPda);
  if (!m) throw new Error(`Market ${MARKET_2_PDA_STR} not found on Devnet.`);

  const lp = await client.fetchLpPosition(marketPda, signer.publicKey);
  const nowSec = Math.floor(Date.now() / 1000);
  const endTs = Number(m.endTs.toString());
  const secsUntilExpiry = endTs - nowSec;

  const oracle = await fetchLiveSolFunding8hBps();

  const balBefore = {
    yesMicro: await getTokenBalanceMicro(connection, signer.publicKey, m.yesMint),
    noMicro: await getTokenBalanceMicro(connection, signer.publicKey, m.noMint),
    mUsdcMicro: await getTokenBalanceMicro(
      connection,
      signer.publicKey,
      new PublicKey(DEVNET_MUSDC_MINT_STR)
    ),
  };

  const summary = {
    mode: isLive ? "LIVE_DEVNET" : "DRY_RUN",
    marketId: MARKET_2_ID,
    marketPda: MARKET_2_PDA_STR,
    authority: m.authority.toBase58(),
    signer: signer.publicKey.toBase58(),
    resolvedBefore: Boolean(m.resolved),
    endTs,
    endIso: new Date(endTs * 1000).toISOString(),
    nowIso: new Date(nowSec * 1000).toISOString(),
    secsUntilExpiry,
    expired: secsUntilExpiry <= 0,
    lpSharesBefore: lp?.shares ? lp.shares.toString() : "0",
    balancesBefore: balBefore,
    oracle,
    executedTxs: [],
  };

  if (!isLive) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (secsUntilExpiry > 0 && !m.resolved) {
    throw new Error(
      `Market #2 has not expired yet (${secsUntilExpiry}s remaining until ${summary.endIso}).`
    );
  }

  const pushTx = (action, sig) => {
    const signature = typeof sig === "string" ? sig : sig.signature;
    summary.executedTxs.push({
      executedAtUtc: new Date().toISOString(),
      action,
      marketId: MARKET_2_ID,
      marketPda: MARKET_2_PDA_STR,
      signature,
      explorerTxUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
    });
  };

  // Step 1: Resolve market
  if (!m.resolved) {
    const sig = await client.send.resolveMarket(marketPda, oracle.winningSide);
    pushTx(`resolveMarket_${oracle.winningSide}`, sig);
  }

  // Step 2: Withdraw LP shares (or fallback to claimLpResiduals if pool rejects post-resolve withdraw)
  if (lp && lp.shares && lp.shares.gt(new anchor.BN(0))) {
    try {
      const sig = await client.send.withdrawLiquidity(marketPda, lp.shares);
      pushTx("withdrawLiquidity_all", sig);
    } catch (e) {
      summary.withdrawLiquidityNote = String(e.message || e);
      try {
        const sigRes = await client.send.claimLpResiduals(marketPda);
        pushTx("claimLpResiduals", sigRes);
      } catch (e2) {
        summary.claimLpResidualsNote = String(e2.message || e2);
      }
    }
  }

  // Step 3: Claim winnings (burns YES+NO atomically and redeems winning side 1:1 for mUSDC)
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
    mUsdcMicro: await getTokenBalanceMicro(
      connection,
      signer.publicKey,
      new PublicKey(DEVNET_MUSDC_MINT_STR)
    ),
  };
  summary.resolvedAfter = Boolean(mAfter?.resolved);
  summary.winningSideAfter = mAfter?.winningSide;
  summary.balancesAfter = balAfter;
  summary.mUsdcDelta = Number(((balAfter.mUsdcMicro - balBefore.mUsdcMicro) / 1e6).toFixed(4));

  // Persist to devnet-deployments.json & settlement-log.json
  if (summary.executedTxs.length > 0) {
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
    fs.writeFileSync(depPath, JSON.stringify(deployments, null, 2));

    const prevLog = fs.existsSync(settleLogPath)
      ? JSON.parse(fs.readFileSync(settleLogPath, "utf8"))
      : { settlements: [] };
    prevLog.settlements.push(summary);
    fs.writeFileSync(settleLogPath, JSON.stringify(prevLog, null, 2));
  }

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("RESOLVE_M2_FATAL:", err);
  process.exit(1);
});
