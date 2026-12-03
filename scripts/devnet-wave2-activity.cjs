/**
 * PerpPulse Wave-2 Diverse On-Chain Solana Devnet Activity Driver
 *
 * Exercises the FULL Paradigm Dynamic pm-AMM instruction lifecycle across all live Wave-2
 * and active Day-1 pools:
 *   - Directional swaps: `usdcToYes`, `usdcToNo` (2% USDC-leg fee)
 *   - Curve-only swaps: `yesToNo`, `noToYes` (0% protocol fee!)
 *   - LP deposits & partial live LP withdrawals: `depositLiquidity`, `withdrawLiquidity`
 *   - Atomic complete-set pair redemptions: `redeemPair` (YES+NO -> 1:1 mUSDC)
 *   - Position closes / exits: `yesToUsdc`, `noToUsdc`
 *   - Dynamic liquidity decay accrual: `accrue` (dC_t streaming)
 *
 * Every confirmed signature is checkpointed incrementally to `data/devnet-deployments.json`
 * and `data/wave2-activity-log.json`.
 */

const fs = require("node:fs");
const path = require("node:path");

const PROGRAM_ID_STR = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
const DEVNET_MUSDC_MINT_STR = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const DEVNET_RPC = process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const explorerTx = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;

async function withRetry(label, fn, maxAttempts = 4) {
  let lastErr;
  for (let a = 1; a <= maxAttempts; a++) {
    try {
      return await fn(a);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err || "");
      console.warn(`[RETRY ${a}/${maxAttempts}] ${label}: ${msg.slice(0, 220)}`);
      if (a === maxAttempts) throw err;
      await sleep(1200 * a * a);
    }
  }
  throw lastErr;
}

async function getTokenBalanceMicro(connection, owner, mint) {
  const accs = await connection.getParsedTokenAccountsByOwner(owner, { mint }, "confirmed");
  return accs.value.reduce((s, a) => s + Number(a.account.data.parsed.info.tokenAmount.amount), 0);
}

async function main() {
  const root = path.resolve(__dirname, "..");
  const depPath = path.resolve(root, "data/devnet-deployments.json");
  const actLogPath = path.resolve(root, "data/wave2-activity-log.json");

  const web3 = require("@solana/web3.js");
  const anchor = require("@anchor-lang/core");
  const pmAmm = require("@pm-amm/sdk");

  const kpPath = process.env.SOLANA_KEYPAIR_PATH;
  if (!kpPath || !fs.existsSync(kpPath)) {
    throw new Error("Set SOLANA_KEYPAIR_PATH to your Devnet keypair JSON (never commit secrets).");
  }
  const secret = Uint8Array.from(JSON.parse(fs.readFileSync(kpPath, "utf8")));
  const keypair = web3.Keypair.fromSecretKey(secret);
  const connection = new web3.Connection(DEVNET_RPC, {
    commitment: "confirmed",
    confirmTransactionInitialTimeout: 60_000,
  });
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(keypair), {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const client = pmAmm.PmAmmClient.fromProvider(
    provider,
    new web3.PublicKey(PROGRAM_ID_STR),
    new web3.PublicKey(DEVNET_MUSDC_MINT_STR)
  );

  const deployments = JSON.parse(fs.readFileSync(depPath, "utf8"));
  deployments.sampleTransactions = deployments.sampleTransactions || [];
  const byId = new Map((deployments.deployed || []).map((m) => [m.id, m]));
  const doneTags = new Set(
    deployments.sampleTransactions.map((t) => `${t.marketId}::${t.action}`)
  );

  const recorded = [];
  const recordTx = (marketId, action, sig, notionalUsdc = 0, category = "trade") => {
    const signature = typeof sig === "string" ? sig : sig.signature;
    const m = byId.get(marketId);
    const entry = {
      executedAtUtc: new Date().toISOString(),
      wave: 2,
      category,
      action,
      marketId,
      marketPda: m.marketPda,
      notionalUsdc: Number(notionalUsdc.toFixed(2)),
      signature,
      explorerTxUrl: explorerTx(signature),
    };
    recorded.push(entry);
    deployments.sampleTransactions.push({
      action: entry.action,
      marketId: entry.marketId,
      marketPda: entry.marketPda,
      signature: entry.signature,
      explorerTxUrl: entry.explorerTxUrl,
    });
    fs.writeFileSync(depPath, JSON.stringify(deployments, null, 2) + "\n");
    doneTags.add(`${marketId}::${action}`);
    console.log(`  ✓ [${recorded.length}] ${marketId} :: ${action} -> ${signature}`);
  };

  const runIfNeeded = async (marketId, action, notionalUsdc, category, fn) => {
    if (doneTags.has(`${marketId}::${action}`)) {
      console.log(`  [SKIP] ${marketId} :: ${action}`);
      return;
    }
    const sig = await withRetry(`${marketId}:${action}`, fn);
    recordTx(marketId, action, sig, notionalUsdc, category);
    await sleep(1100);
  };

  // Phase 1: Directional Buy YES & Buy NO across ALL 6 Wave-2 markets (12 TXs)
  const directionalSwaps = [
    ["sol-w2-breakout-80", "usdcToYes", 30],
    ["sol-w2-breakout-80", "usdcToNo", 35],
    ["sol-w2-funding-flip", "usdcToNo", 28],
    ["sol-w2-funding-flip", "usdcToYes", 22],
    ["btc-w2-breakout-65k", "usdcToYes", 32],
    ["btc-w2-breakout-65k", "usdcToNo", 38],
    ["eth-w2-breakout-1850", "usdcToYes", 30],
    ["eth-w2-breakout-1850", "usdcToNo", 24],
    ["sol-w2-liq-shield-62", "usdcToNo", 25],
    ["sol-w2-liq-shield-62", "usdcToYes", 30],
    ["btc-w2-oi-vol-regime", "usdcToYes", 26],
    ["btc-w2-oi-vol-regime", "usdcToNo", 20],
  ];

  console.log("=== Phase 1: Directional Swaps (usdcToYes / usdcToNo) ===");
  for (const [id, dir, usdc] of directionalSwaps) {
    const pda = new web3.PublicKey(byId.get(id).marketPda);
    await runIfNeeded(id, `w2_${dir}_${usdc}mUSDC`, usdc, "swap_usdc", () =>
      client.send.swap(pda, dir, Math.round(usdc * 1e6), 1)
    );
  }

  // Phase 2: Add LP liquidity across 4 Wave-2 pools (4 TXs)
  const lpDeposits = [
    ["sol-w2-breakout-80", 40],
    ["btc-w2-breakout-65k", 40],
    ["eth-w2-breakout-1850", 35],
    ["sol-w2-liq-shield-62", 35],
  ];

  console.log("=== Phase 2: LP Liquidity Deposits (depositLiquidity) ===");
  for (const [id, usdc] of lpDeposits) {
    const pda = new web3.PublicKey(byId.get(id).marketPda);
    await runIfNeeded(id, `w2_depositLiquidity_${usdc}mUSDC`, usdc, "lp_deposit", () =>
      client.send.depositLiquidity(pda, usdc)
    );
  }

  // Phase 3: 0%-fee Curve Swaps (yesToNo / noToYes) (4 TXs)
  const curveSwaps = [
    ["sol-w2-breakout-80", "yesToNo", 10],
    ["sol-w2-funding-flip", "noToYes", 10],
    ["btc-w2-breakout-65k", "yesToNo", 10],
    ["eth-w2-breakout-1850", "noToYes", 8],
  ];

  console.log("=== Phase 3: 0%-Fee Curve Swaps (yesToNo / noToYes) ===");
  for (const [id, dir, tokens] of curveSwaps) {
    const pda = new web3.PublicKey(byId.get(id).marketPda);
    await runIfNeeded(id, `w2_curve_${dir}_${tokens}tok`, tokens, "curve_swap_0fee", () =>
      client.send.swap(pda, dir, Math.round(tokens * 1e6), 1)
    );
  }

  // Phase 4: Atomic Complete-Set Pair Redemptions (redeemPair -> 1:1 mUSDC) (4 TXs)
  const pairRedeems = [
    ["sol-w2-breakout-80", 15],
    ["sol-w2-funding-flip", 12],
    ["btc-w2-breakout-65k", 15],
    ["sol-w2-liq-shield-62", 12],
  ];

  console.log("=== Phase 4: Atomic Pair Redemptions (redeemPair) ===");
  for (const [id, pairs] of pairRedeems) {
    const pda = new web3.PublicKey(byId.get(id).marketPda);
    const acc = await client.fetchMarket(pda);
    const yesMicro = await getTokenBalanceMicro(connection, keypair.publicKey, acc.yesMint);
    const noMicro = await getTokenBalanceMicro(connection, keypair.publicKey, acc.noMint);
    const maxRedeemMicro = Math.min(yesMicro, noMicro, Math.round(pairs * 1e6));
    if (maxRedeemMicro >= 1_000_000) {
      const uiPairs = Number((maxRedeemMicro / 1e6).toFixed(2));
      await runIfNeeded(id, `w2_redeemPair_${uiPairs}mUSDC`, uiPairs, "redeem_pair", () =>
        client.send.redeemPair(pda, maxRedeemMicro)
      );
    }
  }

  // Phase 5: Close / Profit-Take Exits (yesToUsdc / noToUsdc) (4 TXs)
  const exits = [
    ["sol-w2-breakout-80", "noToUsdc", 15],
    ["btc-w2-breakout-65k", "noToUsdc", 15],
    ["eth-w2-breakout-1850", "yesToUsdc", 15],
    ["btc-w2-oi-vol-regime", "yesToUsdc", 12],
  ];

  console.log("=== Phase 5: Position Closes / Exits (yesToUsdc / noToUsdc) ===");
  for (const [id, dir, tokens] of exits) {
    const pda = new web3.PublicKey(byId.get(id).marketPda);
    const acc = await client.fetchMarket(pda);
    const mint = dir === "yesToUsdc" ? acc.yesMint : acc.noMint;
    const balMicro = await getTokenBalanceMicro(connection, keypair.publicKey, mint);
    const sellMicro = Math.min(balMicro, Math.round(tokens * 1e6));
    if (sellMicro >= 1_000_000) {
      const uiTok = Number((sellMicro / 1e6).toFixed(2));
      await runIfNeeded(id, `w2_close_${dir}_${uiTok}tok`, uiTok, "close_position", () =>
        client.send.swap(pda, dir, sellMicro, 1)
      );
    }
  }

  // Phase 6: Partial Live LP Withdrawals (2 TXs) + Dynamic dC_t Accruals (2 TXs)
  console.log("=== Phase 6: Live LP Partial Withdrawals & Dynamic dC_t Accrual ===");
  for (const id of ["sol-w2-breakout-80", "sol-w2-liq-shield-62"]) {
    const pda = new web3.PublicKey(byId.get(id).marketPda);
    const lp = await client.fetchLpPosition(pda, keypair.publicKey);
    if (lp && lp.shares && lp.shares.gt(new anchor.BN(0))) {
      // Burn 15% of LP shares while market is live
      const shares15Pct = lp.shares.mul(new anchor.BN(15)).div(new anchor.BN(100));
      await runIfNeeded(id, "w2_withdrawLiquidity_15pct", 25, "lp_withdraw", () =>
        client.send.withdrawLiquidity(pda, shares15Pct)
      );
    }
  }

  for (const id of ["btc-72h-digital", "sol-liq-shield-vault"]) {
    const pda = new web3.PublicKey(byId.get(id).marketPda);
    await runIfNeeded(id, "w2_accrue_dynamicDc", 0, "accrue_dc", async () => {
      const ix = await client.ix.accrue({ market: pda });
      return client.sendIxs([
        web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        ix,
      ]);
    });
  }

  const musdcAfterMicro = await getTokenBalanceMicro(
    connection,
    keypair.publicKey,
    new web3.PublicKey(DEVNET_MUSDC_MINT_STR)
  );
  const solAfter = (await connection.getBalance(keypair.publicKey)) / 1e9;

  const summary = {
    executedAtUtc: new Date().toISOString(),
    wallet: keypair.publicKey.toBase58(),
    txsExecutedThisRun: recorded.length,
    totalDeployedMarkets: deployments.deployed.length,
    totalSampleTransactions: deployments.sampleTransactions.length,
    totalVerifiedDevnetTxs: deployments.deployed.length + deployments.sampleTransactions.length,
    wave2NotionalUsdcThisRun: Number(
      recorded.reduce((s, r) => s + (r.notionalUsdc || 0), 0).toFixed(2)
    ),
    balancesAfter: {
      sol: Number(solAfter.toFixed(6)),
      mUsdc: Number((musdcAfterMicro / 1e6).toFixed(4)),
    },
    transactions: recorded,
  };

  fs.writeFileSync(actLogPath, JSON.stringify(summary, null, 2) + "\n");
  console.log("\n=== WAVE-2 ACTIVITY COMPLETE ===");
  console.log(
    JSON.stringify(
      {
        txsExecutedThisRun: summary.txsExecutedThisRun,
        totalDeployedMarkets: summary.totalDeployedMarkets,
        totalSampleTransactions: summary.totalSampleTransactions,
        totalVerifiedDevnetTxs: summary.totalVerifiedDevnetTxs,
        wave2NotionalUsdcThisRun: summary.wave2NotionalUsdcThisRun,
        balancesAfter: summary.balancesAfter,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("WAVE2_ACTIVITY_FATAL:", err);
  process.exit(1);
});
