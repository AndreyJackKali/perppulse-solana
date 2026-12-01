/**
 * PerpPulse Devnet Bootstrap Script (CommonJS — required by @anchor-lang/core under Node)
 *
 * CRITICAL EMBARGO / LAUNCH RULE:
 *   Run ONLY AFTER official hackathon launch: 2026-12-01T13:30:00Z!
 *
 * Launch-Day Execution (`2026-12-01 13:30 UTC`):
 *   npm i @pm-amm/sdk @solana/web3.js @anchor-lang/core @solana/spl-token
 *   SOLANA_KEYPAIR_PATH=/path/to/devnet_keypair.json node scripts/devnet-bootstrap.cjs
 *
 * Verified against @pm-amm/sdk@0.2.0:
 *   - client.send.createMarket({ name, durationSecs, initialPriceBps, depositUsdc })
 *       -> returns { marketId: number, marketPda: string, signature: string }
 *       -> Market.name on-chain is [u8; 64] (error 6016 if >64 UTF-8 bytes)
 *   - client.send.swap(marketPdaPubkey, direction, amountInMicro, minOutputMicro)
 *       -> POSITIONAL args, returns signature string!
 *   - client.send.depositLiquidity(marketPdaPubkey, amountUsdcHuman)
 *       -> POSITIONAL args, returns signature string!
 *
 * Built-in Resilience:
 *   - Hard UTC embargo guard (exits code 2 before 2026-12-01T13:30:00Z)
 *   - Pre-flight mUSDC balance check + faucet retry + on-chain settlement poll
 *   - Exponential-backoff retry wrapper on transient Devnet RPC/429/blockhash errors
 *   - Idempotent incremental checkpointing to `data/devnet-deployments.json`
 */

const fs = require("node:fs");
const path = require("node:path");

const LAUNCH_UTC_MS = Date.parse("2026-12-01T13:30:00Z");
const PROGRAM_ID_STR = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
const DEVNET_MUSDC_MINT_STR = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const DEVNET_RPC = process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com";
const FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";
const MAX_MARKET_NAME_BYTES = 64;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function explorerTx(sig) {
  return `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
}

function explorerAddr(addr) {
  return `https://explorer.solana.com/address/${addr}?cluster=devnet`;
}

function clampMarketName(name) {
  const clean = String(name || "").trim();
  if (Buffer.byteLength(clean, "utf8") <= MAX_MARKET_NAME_BYTES) return clean;
  let out = clean;
  while (Buffer.byteLength(out, "utf8") > MAX_MARKET_NAME_BYTES - 1 && out.length > 1) {
    out = out.slice(0, -1);
  }
  return out.trimEnd();
}

function normalizePda(pda) {
  return typeof pda === "string" ? pda : pda.toBase58();
}

function normalizeSig(res) {
  if (typeof res === "string") return res;
  if (res && typeof res.signature === "string") return res.signature;
  return String(res);
}

function isRetryableRpcError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    msg.includes("429") ||
    msg.includes("too many requests") ||
    msg.includes("blockhash") ||
    msg.includes("blockheight") ||
    msg.includes("expired") ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("fetch failed") ||
    msg.includes("econnreset") ||
    msg.includes("socket") ||
    msg.includes("market not found") ||
    msg.includes("502") ||
    msg.includes("503") ||
    msg.includes("504")
  );
}

async function withRetry(label, fn, maxAttempts = 4) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      const retryable = isRetryableRpcError(err);
      console.warn(
        `[RETRY ${attempt}/${maxAttempts}] ${label} failed (${retryable ? "retryable" : "non-retryable"}): ${err.message || err}`
      );
      if (!retryable || attempt === maxAttempts) throw err;
      const backoffMs = Math.min(10_000, 1500 * attempt * attempt);
      await sleep(backoffMs);
    }
  }
  throw lastErr;
}

async function getMusdcBalanceHuman(connection, ownerPubkey, mintPubkey) {
  const res = await withRetry("getParsedTokenAccountsByOwner", () =>
    connection.getParsedTokenAccountsByOwner(ownerPubkey, { mint: mintPubkey }, "confirmed")
  );
  let total = 0;
  for (const acc of res.value || []) {
    const uiAmt = acc?.account?.data?.parsed?.info?.tokenAmount?.uiAmount;
    if (typeof uiAmt === "number" && Number.isFinite(uiAmt)) total += uiAmt;
  }
  return total;
}

async function ensureMusdcFunded(connection, ownerPubkey, mintPubkey, requiredHuman) {
  let bal = await getMusdcBalanceHuman(connection, ownerPubkey, mintPubkey);
  console.log(`Current Devnet mUSDC balance: ${bal.toFixed(2)} (need >= ${requiredHuman.toFixed(2)})`);
  if (bal >= requiredHuman) return bal;

  for (let attempt = 1; attempt <= 3; attempt++) {
    console.log(
      `Requesting Devnet mUSDC faucet (attempt ${attempt}/3) for ${ownerPubkey.toBase58()}...`
    );
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20_000);
      try {
        const fRes = await fetch(FAUCET_URL, {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "PerpPulse-Bootstrap/1.0" },
          body: JSON.stringify({ wallet: ownerPubkey.toBase58() }),
          signal: ctrl.signal,
        });
        const txt = await fRes.text();
        console.log(`Faucet response [HTTP ${fRes.status}]:`, txt.slice(0, 300));
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      console.warn(`Faucet request attempt ${attempt} warning:`, err.message || err);
    }

    // Poll up to 24s for on-chain mUSDC balance settlement
    for (let p = 0; p < 8; p++) {
      await sleep(3000);
      bal = await getMusdcBalanceHuman(connection, ownerPubkey, mintPubkey);
      console.log(`  Polled Devnet mUSDC balance: ${bal.toFixed(2)}`);
      if (bal >= requiredHuman) return bal;
    }
  }

  if (bal < requiredHuman) {
    throw new Error(
      `Insufficient Devnet mUSDC after faucet attempts: have ${bal.toFixed(2)}, need ${requiredHuman.toFixed(2)}`
    );
  }
  return bal;
}

function saveCheckpoint(outPath, deployerPubkey, deployedMarkets, sampleTransactions) {
  const deploymentRecord = {
    schema: "perppulse.devnet-deployments.v1",
    deployedAtUtc: new Date().toISOString(),
    network: "solana-devnet",
    rpcUrl: DEVNET_RPC,
    programId: PROGRAM_ID_STR,
    collateralMint: DEVNET_MUSDC_MINT_STR,
    deployerPublicKey: deployerPubkey,
    deployed: deployedMarkets,
    sampleTransactions,
  };
  fs.writeFileSync(outPath, JSON.stringify(deploymentRecord, null, 2) + "\n");
}

async function main() {
  if (Date.now() < LAUNCH_UTC_MS) {
    console.error(
      `[EMBARGO GUARD] Hackathon launches at 2026-12-01T13:30:00Z (now=${new Date().toISOString()}). Refusing all Devnet broadcasts pre-launch.`
    );
    process.exit(2);
  }

  let web3, anchor, pmAmm;
  try {
    web3 = require("@solana/web3.js");
    anchor = require("@anchor-lang/core");
    pmAmm = require("@pm-amm/sdk");
  } catch (err) {
    console.error(
      "Missing Solana SDK deps. On launch day run:\n  npm i @pm-amm/sdk @solana/web3.js @anchor-lang/core @solana/spl-token"
    );
    process.exit(1);
  }

  const keypairPath = process.env.SOLANA_KEYPAIR_PATH;
  if (!keypairPath || !fs.existsSync(keypairPath)) {
    throw new Error("Set SOLANA_KEYPAIR_PATH to your Devnet keypair JSON (never commit secrets).");
  }
  const secret = Uint8Array.from(JSON.parse(fs.readFileSync(keypairPath, "utf8")));
  const keypair = web3.Keypair.fromSecretKey(secret);
  const deployerStr = keypair.publicKey.toBase58();
  const connection = new web3.Connection(DEVNET_RPC, {
    commitment: "confirmed",
    confirmTransactionInitialTimeout: 60_000,
  });

  const balLamports = await withRetry("getBalance", () => connection.getBalance(keypair.publicKey));
  const solBal = balLamports / 1e9;
  console.log(`Deployer: ${deployerStr} | Balance: ${solBal.toFixed(4)} Devnet SOL`);
  if (solBal < 0.15) {
    throw new Error(`Low Devnet SOL balance (${solBal.toFixed(4)} SOL). Need >= 0.15 SOL for 4 markets + txs.`);
  }

  // Load latest live snapshot market templates + existing checkpoint if resuming
  const snapPath = path.resolve(__dirname, "../data/live-snapshot.json");
  const outPath = path.resolve(__dirname, "../data/devnet-deployments.json");
  const snap = JSON.parse(fs.readFileSync(snapPath, "utf8"));

  let deployedMarkets = [];
  let sampleTransactions = [];
  if (fs.existsSync(outPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(outPath, "utf8"));
      if (prev.deployerPublicKey === deployerStr && Array.isArray(prev.deployed)) {
        deployedMarkets = prev.deployed;
        sampleTransactions = Array.isArray(prev.sampleTransactions) ? prev.sampleTransactions : [];
        console.log(
          `Resuming checkpoint: ${deployedMarkets.length} deployed markets, ${sampleTransactions.length} sample txs.`
        );
      }
    } catch (e) {
      console.warn("Ignoring unreadable prior checkpoint:", e.message);
    }
  }

  const deployedById = new Map(deployedMarkets.map((m) => [m.id, m]));
  const remainingMarketUsdc = snap.markets
    .filter((m) => !deployedById.has(m.id))
    .reduce((acc, m) => acc + Number(m.depositUsdcHuman || 0), 0);
  const remainingTxUsdc = sampleTransactions.length >= 3 ? 0 : 70;
  const requiredUsdc = remainingMarketUsdc + remainingTxUsdc;

  const programPubkey = new web3.PublicKey(PROGRAM_ID_STR);
  const mintPubkey = new web3.PublicKey(DEVNET_MUSDC_MINT_STR);

  // 1. Ensure sufficient Devnet mUSDC via headless faucet + confirmation poll
  if (requiredUsdc > 0) {
    await ensureMusdcFunded(connection, keypair.publicKey, mintPubkey, requiredUsdc);
  }

  // 2. Initialize signing PmAmmClient
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(keypair), {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const client = pmAmm.PmAmmClient.fromProvider(provider, programPubkey, mintPubkey);

  // 3. Seed flagship Devnet pm-AMM markets (idempotent + incremental checkpoint)
  for (const m of snap.markets) {
    if (deployedById.has(m.id)) {
      console.log(`[SKIP] Market ${m.id} already deployed at ${deployedById.get(m.id).marketPda}`);
      continue;
    }
    const safeName = clampMarketName(m.name);
    console.log(
      `Creating Devnet pm-AMM market: "${safeName}" (${Buffer.byteLength(safeName, "utf8")}B, ${m.depositUsdcHuman} mUSDC)...`
    );
    const res = await withRetry(`createMarket:${m.id}`, () =>
      client.send.createMarket({
        name: safeName,
        durationSecs: m.durationSecs,
        initialPriceBps: m.initialPriceBps,
        depositUsdc: m.depositUsdcHuman,
      })
    );
    const marketPda = normalizePda(res.marketPda);
    const signature = normalizeSig(res.signature);
    const rec = {
      id: m.id,
      kind: m.kind,
      name: safeName,
      marketId: res.marketId?.toString?.() ?? String(res.marketId),
      marketPda,
      signature,
      explorerMarketUrl: explorerAddr(marketPda),
      explorerTxUrl: explorerTx(signature),
    };
    deployedMarkets.push(rec);
    deployedById.set(m.id, rec);
    saveCheckpoint(outPath, deployerStr, deployedMarkets, sampleTransactions);
    console.log(`  ✓ Deployed ${m.id}: PDA=${marketPda} | tx=${signature}`);
    await sleep(1500); // gentle pacing for public Devnet RPC
  }

  // 4. Execute initial verifiable Devnet swaps + LP deposit on Market #0 and #1
  //    @pm-amm/sdk@0.2.0 POSITIONAL signatures:
  //      client.send.swap(marketPubkey, direction, amountInMicro, minOutputMicro) -> Promise<string>
  //      client.send.depositLiquidity(marketPubkey, amountUsdcHuman) -> Promise<string>
  const doneActions = new Set(sampleTransactions.map((t) => t.action));
  if (deployedMarkets.length >= 2) {
    await sleep(2000); // ensure freshly created market accounts are visible on all RPC nodes

    const m0 = deployedMarkets[0];
    const m1 = deployedMarkets[1];

    const tasks = [
      {
        action: "swap_usdcToYes_25mUSDC",
        market: m0,
        run: () =>
          client.send.swap(new web3.PublicKey(m0.marketPda), "usdcToYes", 25_000_000, 1),
      },
      {
        action: "swap_usdcToNo_20mUSDC",
        market: m1,
        run: () =>
          client.send.swap(new web3.PublicKey(m1.marketPda), "usdcToNo", 20_000_000, 1),
      },
      {
        action: "depositLiquidity_25mUSDC",
        market: m0,
        run: () =>
          client.send.depositLiquidity(new web3.PublicKey(m0.marketPda), 25),
      },
    ];

    for (const t of tasks) {
      if (doneActions.has(t.action)) {
        console.log(`[SKIP] Sample tx ${t.action} already recorded.`);
        continue;
      }
      try {
        console.log(`Executing verifiable Devnet tx ${t.action} on ${t.market.id}...`);
        const rawRes = await withRetry(t.action, t.run);
        const sig = normalizeSig(rawRes);
        sampleTransactions.push({
          action: t.action,
          marketId: t.market.id,
          marketPda: t.market.marketPda,
          signature: sig,
          explorerTxUrl: explorerTx(sig),
        });
        saveCheckpoint(outPath, deployerStr, deployedMarkets, sampleTransactions);
        console.log(`  ✓ ${t.action}: tx=${sig}`);
        await sleep(1500);
      } catch (txErr) {
        console.warn(`Non-fatal warning on ${t.action} (markets remain deployed):`, txErr.message || txErr);
      }
    }
  }

  saveCheckpoint(outPath, deployerStr, deployedMarkets, sampleTransactions);
  console.log(
    `Saved ${deployedMarkets.length} live Devnet markets + ${sampleTransactions.length} verified txs to ${outPath}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
