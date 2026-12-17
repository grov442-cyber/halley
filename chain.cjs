// Solana devnet side of Halley: pm-AMM markets through the open @pm-amm/sdk.
// CommonJS on purpose: @anchor-lang/core is CJS and the SDK's ESM build fails under raw Node.
// The builder key (HALLEY_BUILDER_KEY, devnet only) lives in a Railway variable and never leaves this process.
"use strict";
const { Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction } = require("@solana/spl-token");
const { PmAmmClient, deriveLpPosition } = require("@pm-amm/sdk");
const { capitalPhi, phi, i80f48ToNumber } = require("@pm-amm/sdk/math");

const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"); // devnet mock USDC, 6 dp
const FAUCET = "https://pm-amm-devnet.vercel.app/api/faucet";
const RPC = process.env.SOLANA_RPC || "https://api.devnet.solana.com";
if (/mainnet/i.test(RPC)) throw new Error("devnet only");

const connection = new Connection(RPC, "confirmed");
let builder = null, client = null, reader = null;
function keypair() {
  if (builder) return builder;
  const raw = process.env.HALLEY_BUILDER_KEY;
  if (!raw) return null;
  builder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
  return builder;
}
function signer() {
  if (client) return client;
  const kp = keypair(); if (!kp) throw Object.assign(new Error("chain_not_configured"), { status: 503 });
  const provider = new AnchorProvider(connection, new Wallet(kp), { commitment: "confirmed" });
  client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
  return client;
}
function ro() { return reader ??= PmAmmClient.readOnly(connection, PROGRAM_ID, USDC_MINT); }
const pk = (s) => { try { return new PublicKey(s); } catch { throw Object.assign(new Error("bad_address"), { status: 400 }); } };

/* ---------- exact quotes (port of the pm-AMM helpers: accrual to now, 2% fee on the USDC leg) ---------- */
const FEE_BPS = 200, Z_CLAMP = 5.9;
function marketState(m, now = Math.floor(Date.now() / 1000)) {
  const endTs = m.endTs.toNumber(), lZero = i80f48ToNumber(m.lZero);
  const secondsLeft = Math.max(endTs - now, 0);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
  const scale = lLast > 0 ? lEff / lLast : 0;
  const x = i80f48ToNumber(m.reserveYes) * scale, y = i80f48ToNumber(m.reserveNo) * scale;
  const winner = m.winningSide === 1 ? "yes" : m.winningSide === 2 ? "no" : null;
  const price = winner ? (winner === "yes" ? 1 : 0) : lEff > 0 ? capitalPhi((y - x) / lEff) : 0.5;
  return { x, y, lEff, price, secondsLeft, expired: secondsLeft === 0, resolved: Boolean(m.resolved), winner };
}
const base = (u) => u * capitalPhi(u) + phi(u);
function solveU(f, target, increasing) {
  let lo = -40, hi = 40;
  for (let i = 0; i < 200; i++) { const mid = (lo + hi) / 2, v = f(mid); if (increasing ? v < target : v > target) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}
const xFromY = (y, L) => y - L * solveU(base, y / L, true);
const yFromX = (x, L) => x + solveU((v) => base(v) - v, x / L, false) * L;
function curveOut(s, dir, dIn) {
  const { x, y, lEff: L } = s, clampZ = (z) => Math.max(-Z_CLAMP, Math.min(Z_CLAMP, z));
  switch (dir) {
    case "usdcToYes": return dIn + (x - xFromY(y + dIn, L));
    case "usdcToNo": return dIn + (y - yFromX(x + dIn, L));
    case "yesToUsdc": return y - L * base(clampZ((y - x - dIn) / L));
    case "noToUsdc": { const z = clampZ((y - x + dIn) / L); return x - L * (base(z) - z); }
  }
  throw new Error("bad_direction");
}
function quoteSwap(m, dir, amountIn) {
  const s = marketState(m);
  if (s.resolved || s.expired) throw Object.assign(new Error("market_closed"), { status: 409 });
  const usdcIn = dir === "usdcToYes" || dir === "usdcToNo", usdcOut = dir === "yesToUsdc" || dir === "noToUsdc";
  const feeIn = usdcIn ? Math.floor((amountIn * FEE_BPS) / 10_000) : 0;
  const gross = Math.max(Math.floor(curveOut(s, dir, amountIn - feeIn)), 0);
  const feeOut = usdcOut ? Math.floor((gross * FEE_BPS) / 10_000) : 0;
  return { out: gross - feeOut, fee: feeIn + feeOut };
}

/* ---------- builder wallet ---------- */
async function builderStatus() {
  const kp = keypair(); if (!kp) return { configured: false };
  const [lamports, usdc] = await Promise.all([connection.getBalance(kp.publicKey), tokenBalance(kp.publicKey, USDC_MINT)]);
  return { configured: true, address: kp.publicKey.toBase58(), sol: lamports / LAMPORTS_PER_SOL, usdc };
}
async function tokenBalance(owner, mint) {
  try { return Number((await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, owner))).value.uiAmount) || 0; }
  catch { return 0; }
}
async function faucet(wallet, role) {
  const res = await fetch(FAUCET, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(role ? { wallet, role } : { wallet }), signal: AbortSignal.timeout(20000) });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, ...body };
}
/** Halley's own test-funds fallback: when the public faucet is rate limited, the builder sends a small amount of its
 *  mUSDC stock to a new wallet (it pays the fee and the token account). Never below a reserve kept for seeding markets. */
async function grantUsdc(wallet, amount = 25, reserve = 300) {
  const kp = keypair(); if (!kp) return { ok: false, error: "chain_not_configured" };
  if ((await tokenBalance(kp.publicKey, USDC_MINT)) < reserve + amount) return { ok: false, error: "stock_low" };
  const owner = pk(wallet), to = getAssociatedTokenAddressSync(USDC_MINT, owner), from = getAssociatedTokenAddressSync(USDC_MINT, kp.publicKey);
  const tx = new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, to, owner, USDC_MINT),
    createTransferCheckedInstruction(from, USDC_MINT, to, kp.publicKey, Math.round(amount * 1e6), 6));
  const { sendAndConfirmTransaction } = require("@solana/web3.js");
  const sig = await sendAndConfirmTransaction(connection, tx, [kp], { commitment: "confirmed" });
  return { ok: true, amount, signature: sig, source: "halley" };
}
/** Keep the builder stocked with mUSDC (faucet: once an hour). */
async function topUpBuilder(minUsdc = 300) {
  const kp = keypair(); if (!kp) return null;
  if ((await tokenBalance(kp.publicKey, USDC_MINT)) >= minUsdc) return null;
  return faucet(kp.publicKey.toBase58());
}

/* ---------- markets ---------- */
async function createMarket({ name, durationSecs, initialPriceBps, depositUsdc }) {
  const c = signer();
  const r = await c.send.createMarket({ name, durationSecs, initialPriceBps, depositUsdc });
  return { marketId: Number(r.marketId), pda: String(r.marketPda), signature: r.signature };
}
async function readMarkets(pdas) {
  if (!pdas.length) return [];
  const ms = await ro().program.account.market.fetchMultiple(pdas.map(pk));
  return ms.map((m, i) => {
    if (!m) return null;
    const s = marketState(m);
    return { pda: pdas[i], price: s.price, secondsLeft: s.secondsLeft, expired: s.expired, resolved: s.resolved, winner: s.winner,
      endTs: m.endTs.toNumber(), liquidity: (s.x + s.y) / 1e6, authority: m.authority.toBase58() };
  });
}
async function depositLiquidity(pda, usdc) { return signer().send.depositLiquidity(pk(pda), usdc); }
async function resolveMarket(pda, side) { return signer().send.resolveMarket(pk(pda), side); }

/** Unsigned trade transaction for the user's own wallet (the user pays the fee and signs). */
async function buildTrade(user, pda, action, amount, opts = {}) {
  const owner = pk(user), market = pk(pda), c = ro();
  // Sponsored: Halley's devnet wallet pays the network fee and token-account rent, so a fresh wallet needs no SOL.
  const kp = keypair();
  const sponsor = Boolean(opts.sponsor && kp && (await connection.getBalance(owner)) < 0.01 * LAMPORTS_PER_SOL);
  const payer = sponsor ? kp.publicKey : owner;
  const m = await c.fetchMarket(market);
  if (!m) throw Object.assign(new Error("not_found"), { status: 404 });
  const yesMint = c.yesMint(market), noMint = c.noMint(market);
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })];
  let summary;
  if (action === "claim") {
    if (!m.resolved) throw Object.assign(new Error("not_resolved"), { status: 409 });
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, getAssociatedTokenAddressSync(USDC_MINT, owner), owner, USDC_MINT));
    ixs.push(await c.ix.claimWinnings({ signer: owner, market }));
    summary = { action };
  } else {
    const dir = { buyYes: "usdcToYes", buyNo: "usdcToNo", sellYes: "yesToUsdc", sellNo: "noToUsdc" }[action];
    if (!dir) throw Object.assign(new Error("bad_action"), { status: 400 });
    const raw = Math.round(amount * 1e6);
    if (!(raw >= 100_000 && raw <= 500_000_000)) throw Object.assign(new Error("bad_amount"), { status: 400 });
    const q = quoteSwap(m, dir, raw);
    if (q.out <= 0) throw Object.assign(new Error("too_small"), { status: 400 });
    const minOut = Math.floor((q.out * 9_900) / 10_000);
    for (const mint of [yesMint, noMint, USDC_MINT])
      ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, getAssociatedTokenAddressSync(mint, owner), owner, mint));
    ixs.push(await c.ix.swap({ signer: owner, market, direction: dir, amountIn: raw, minOutput: minOut, creatorAuthority: m.authority }));
    summary = { action, amount, out: q.out / 1e6, fee: q.fee / 1e6 };
  }
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(...ixs);
  const message = tx.serializeMessage();
  return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    message: message.toString("base64"), summary: { ...summary, sponsored: sponsor } };
}

/** Halley's treasury on devnet: the market creator wallet. pm-AMM pays the creator half of every swap fee here, and Pro payments land here. */
function treasury() { const kp = keypair(); return kp ? kp.publicKey.toBase58() : null; }
/** Unsigned mUSDC payment from the user to the treasury (the user signs; Halley may pay the network fee). */
async function buildPayment(user, amount, opts = {}) {
  const owner = pk(user), kp = keypair();
  if (!kp) throw Object.assign(new Error("chain_not_configured"), { status: 503 });
  const raw = Math.round(amount * 1e6);
  if (!(raw > 0)) throw Object.assign(new Error("bad_amount"), { status: 400 });
  if ((await tokenBalance(owner, USDC_MINT)) < amount) throw Object.assign(new Error("insufficient_funds"), { status: 409 });
  const sponsor = Boolean(opts.sponsor && (await connection.getBalance(owner)) < 0.01 * LAMPORTS_PER_SOL);
  const payer = sponsor ? kp.publicKey : owner;
  const from = getAssociatedTokenAddressSync(USDC_MINT, owner), to = getAssociatedTokenAddressSync(USDC_MINT, kp.publicKey);
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(
    createAssociatedTokenAccountIdempotentInstruction(payer, to, kp.publicKey, USDC_MINT),
    createTransferCheckedInstruction(from, USDC_MINT, to, owner, raw, 6));
  return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    message: tx.serializeMessage().toString("base64"), summary: { action: "pay", amount, sponsored: sponsor } };
}

/* ---------- keeper: a pool's price does not follow the spot by itself. When the price of a live policy drifts from
   the engine's price now, the treasury trades it back toward it, within small caps (the method Tripwire uses). The
   size is solved on the same curve the program uses, so one trade lands near the target. */
function priceAfter(s, dir, usdc) {
  const d = usdc * (1 - FEE_BPS / 10_000), L = s.lEff;
  if (dir === "usdcToYes") { const y = s.y + d, x = xFromY(y, L); return capitalPhi((y - x) / L); }
  const x = s.x + d, y = yFromX(x, L); return capitalPhi((y - x) / L);
}
async function keeperNudge(pda, target, maxUsdc) {
  const market = pk(pda), m = await ro().program.account.market.fetch(market);
  const s = marketState(m);
  if (s.resolved || s.expired) return { note: "closed" };
  const dir = target > s.price ? "usdcToYes" : "usdcToNo";
  const want = (p) => dir === "usdcToYes" ? p < target : p > target;
  let lo = 0, hi = maxUsdc * 1e6;
  if (want(priceAfter(s, dir, hi))) lo = hi;                     // even the cap does not reach the target: trade the cap
  else for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (want(priceAfter(s, dir, mid))) lo = mid; else hi = mid; }
  const raw = Math.floor(lo);
  if (raw < 100_000) return { note: "small", from: s.price };
  const qt = quoteSwap(m, dir, raw);
  const sig = await signer().send.swap(market, dir, raw, Math.floor(qt.out * 0.99));
  return { note: "traded", dir, usdc: raw / 1e6, from: s.price, to: priceAfter(s, dir, raw), tx: typeof sig === "string" ? sig : null };
}
/* exit clock (the idea Exitra builds on): pm-AMM liquidity shrinks as √(time left), so the same YES sells for less as the
   close nears even if the price does not move. Value of selling n YES now and later, at today's price. */
async function exitClock(pda, n = 10) {
  const m = await ro().program.account.market.fetch(pk(pda));
  const end = m.endTs.toNumber(), now = Math.floor(Date.now() / 1000);
  if (m.resolved || end <= now + 60) return null;
  const at = [0, 3600, 6 * 3600, 24 * 3600].map(d => now + d).filter(t => t < end - 600).concat([end - 600]).filter(t => t >= now);
  return at.map(t => {
    const s = marketState(m, t), raw = Math.round(n * 1e6);
    const gross = Math.max(Math.floor(curveOut(s, "yesToUsdc", raw)), 0), net = gross - Math.floor((gross * FEE_BPS) / 10_000);
    return { at: new Date(t * 1000).toISOString(), inMin: Math.round((t - now) / 60), usdc: net / 1e6, perToken: net / raw, price: s.price };
  });
}
async function treasuryUsdc() { const kp = keypair(); return kp ? (await tokenBalance(kp.publicKey, USDC_MINT)) : null; }

/* ---------- pre-registration: one memo transaction from the treasury carries the hash of a batch of forecasts, so the
   forecasts are on Solana before anyone knows how they end. */
const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
async function memo(text) {
  const kp = keypair(); if (!kp) throw new Error("no key");
  const { TransactionInstruction, sendAndConfirmTransaction } = require("@solana/web3.js");
  const ix = new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [{ pubkey: kp.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(text, "utf8") });
  return sendAndConfirmTransaction(connection, new Transaction().add(ix), [kp], { commitment: "confirmed" });
}

/* ---------- close on touch: the level of a policy was touched, so YES is certain at the close. Halley is the only
   liquidity provider; it withdraws its shares and the program then rejects buys (no liquidity), so nobody can buy a
   known winner at the old price. Holders keep their tokens and claim after the close as usual. */
/* thin: withdraw a share of Halley's own liquidity from a live market. The market stays open with a shallower pool;
   other underwriters' positions are not touched. Used when the maker's mUSDC stock runs low and the faucet is down. */
async function thinMarket(pda, frac = 0.5) {
  const c = signer(), kp = keypair(), market = pk(pda);
  const m = await c.fetchMarket(market);
  if (!m || m.resolved) return { note: "closed", got: 0 };
  const lp = await ro().program.account.lpPosition.fetchNullable(deriveLpPosition(PROGRAM_ID, market, kp.publicKey)).catch(() => null);
  if (!lp || lp.shares.isZero()) return { note: "no liquidity", got: 0 };
  const take = lp.shares.muln(Math.round(frac * 1000)).divn(1000);
  if (take.isZero()) return { note: "too small", got: 0 };
  const before = await tokenBalance(kp.publicKey, USDC_MINT);
  const sig = await c.send.withdrawLiquidity(market, take);
  await redeemPairs(pda).catch(() => null);   // the withdrawal comes back as YES + NO: burn the pairs back into mUSDC
  const after = await tokenBalance(kp.publicKey, USDC_MINT);
  return { note: "thinned", tx: typeof sig === "string" ? sig : null, got: after - before };
}
/** Burn every YES+NO pair the builder holds in a market back into mUSDC (1 pair = 1 mUSDC). */
async function redeemPairs(pda) {
  const c = signer(), kp = keypair(), market = pk(pda);
  const raw = async mint => { try { return BigInt((await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, kp.publicKey))).value.amount); } catch { return 0n; } };
  const [y, n] = await Promise.all([raw(c.yesMint(market)), raw(c.noMint(market))]);
  const pairs = y < n ? y : n;
  if (pairs < 10000n) return { pairs: 0 };
  const sig = await c.send.redeemPair(market, Number(pairs));
  return { pairs: Number(pairs) / 1e6, tx: typeof sig === "string" ? sig : null };
}

async function closeMarket(pda) {
  const c = signer(), kp = keypair(), market = pk(pda);
  const m = await c.fetchMarket(market);
  if (!m) return { note: "gone" };
  if (m.resolved) return { note: "resolved" };
  const lp = await ro().program.account.lpPosition.fetchNullable(deriveLpPosition(PROGRAM_ID, market, kp.publicKey)).catch(() => null);
  if (!lp || lp.shares.isZero()) return { note: "no liquidity" };
  const sig = await c.send.withdrawLiquidity(market, lp.shares);
  return { note: "withdrew", tx: typeof sig === "string" ? sig : null };
}

/* ---------- reclaim: after a market is resolved, Halley takes its liquidity back into the maker's stock ----------
   pm-AMM pays the liquidity out to the LP as YES and NO tokens while the market runs (it decays to the close), and the
   rest stays in the LP shares. Halley withdraws the shares (or claims the residuals), then claims: the winning side
   pays 1 USDC each, the losing side is burned. */
async function reclaimMarket(pda) {
  const c = signer(), kp = keypair(), market = pk(pda);
  const m = await c.fetchMarket(market);
  if (!m) return { done: true, got: 0, note: "gone" };
  if (!m.resolved) return { done: false, note: "not_resolved" };
  const before = await tokenBalance(kp.publicKey, USDC_MINT), notes = [];
  const lpPda = deriveLpPosition(PROGRAM_ID, market, kp.publicKey);
  const lp = await ro().program.account.lpPosition.fetchNullable(lpPda).catch(() => null);
  if (lp && !lp.shares.isZero()) {
    try { await c.send.withdrawLiquidity(market, lp.shares); notes.push("withdrew"); }
    catch (e) { notes.push("withdraw: " + String(e?.message).split("\n")[0].slice(0, 80)); try { await c.send.claimLpResiduals(market); notes.push("residuals"); } catch {} }
  } else if (lp) { try { await c.send.claimLpResiduals(market); notes.push("residuals"); } catch {} }
  const [yes, no] = await Promise.all([tokenBalance(kp.publicKey, c.yesMint(market)), tokenBalance(kp.publicKey, c.noMint(market))]);
  if (yes > 0 || no > 0) { await c.send.claimWinnings(market); notes.push(`claimed ${yes.toFixed(2)} yes / ${no.toFixed(2)} no`); }
  const after = await tokenBalance(kp.publicKey, USDC_MINT);
  return { done: true, got: Math.max(0, after - before), note: notes.join("; ") || "nothing left" };
}

/* ---------- Pacifica testnet funding: test USDC minted by Pacifica's own devnet program, then deposited ----------
   Pacifica's testnet runs its program on Solana devnet with a test USDC mint anyone may mint from (a capped amount per
   wallet). Halley pays the network fee and the rent of the two new accounts, the user signs both steps. */
const PAC_PROGRAM = new PublicKey("peRPsYCcB1J9jvrs29jiGdjkytxs8uHLmSPLKKP9ptm");
const PAC_STATE = new PublicKey("2zPRq1Qvdq5A4Ld6WsH7usgCge4ApZRYfhhf5VAjfXxv");
const PAC_USDC = new PublicKey("USDPqRbLidFGufty2s3oizmDEKdqx7ePTqzDMbf5ZKM");
const { TransactionInstruction, SystemProgram, VersionedTransaction } = require("@solana/web3.js");
const { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } = require("@solana/spl-token");
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const meta = (list) => list.map(([pubkey, s, w]) => ({ pubkey, isSigner: Boolean(s), isWritable: Boolean(w) }));
async function buildPacificaFund(user, amount) {
  const owner = pk(user), kp = keypair();
  if (!kp) throw Object.assign(new Error("chain_not_configured"), { status: 503 });
  const raw = Math.round(amount * 1e6);
  if (!(raw >= 10e6 && raw <= 1000e6)) throw Object.assign(new Error("bad_amount"), { status: 400 });
  const ata = getAssociatedTokenAddressSync(PAC_USDC, owner), vault = getAssociatedTokenAddressSync(PAC_USDC, PAC_STATE, true);
  const [userAcct] = PublicKey.findProgramAddressSync([Buffer.from("user_account"), owner.toBuffer()], PAC_PROGRAM);
  const [events] = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], PAC_PROGRAM);
  const [lamports, ataInfo, uaInfo] = await Promise.all([connection.getBalance(owner), connection.getAccountInfo(ata), connection.getAccountInfo(userAcct)]);
  const rent = (ataInfo ? 0 : 2_039_280) + (uaInfo ? 0 : 1_002_240) + 10_000;
  const ixs = [];
  if (lamports < rent) ixs.push(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: owner, lamports: rent - lamports }));
  ixs.push(new TransactionInstruction({ programId: PAC_PROGRAM, data: Buffer.concat([Buffer.from([118, 144, 78, 118, 155, 214, 185, 186]), u64le(raw)]),
    keys: meta([[owner, 1, 1], [userAcct, 0, 1], [ata, 0, 1], [PAC_USDC, 0, 1], [PAC_STATE, 0, 0], [ASSOCIATED_TOKEN_PROGRAM_ID, 0, 0], [TOKEN_PROGRAM_ID, 0, 0], [SystemProgram.programId, 0, 0]]) }));
  ixs.push(new TransactionInstruction({ programId: PAC_PROGRAM, data: Buffer.concat([Buffer.from([242, 35, 198, 137, 82, 225, 242, 182]), u64le(raw)]),
    keys: meta([[owner, 1, 1], [ata, 0, 1], [PAC_STATE, 0, 1], [vault, 0, 1], [TOKEN_PROGRAM_ID, 0, 0], [ASSOCIATED_TOKEN_PROGRAM_ID, 0, 0], [PAC_USDC, 0, 0], [SystemProgram.programId, 0, 0], [events, 0, 0], [PAC_PROGRAM, 0, 0]]) }));
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: kp.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  const sim = await connection.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false });   // a wallet over Pacifica's mint cap fails here, before anyone signs
  if (sim.value.err) {
    const logs = (sim.value.logs || []).join(" ");
    throw Object.assign(new Error(/MintLimitExceeded|6009/.test(logs) ? "pacifica_mint_cap" : "tx_failed"), { status: 409 });
  }
  return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    message: tx.serializeMessage().toString("base64"), summary: { action: "pacifica_fund", amount, sponsored: true } };
}

/** Submit a transaction we built: either a fully signed one, or our message plus the user's signature. */
async function submit({ tx, signature, signed, user }) {
  let t;
  if (signed) t = Transaction.from(Buffer.from(signed, "base64"));
  else { t = Transaction.from(Buffer.from(tx, "base64")); t.addSignature(pk(user), Buffer.from(signature, "base64")); }
  const kp = keypair();
  if (kp && t.feePayer && t.feePayer.equals(kp.publicKey)) t.partialSign(kp); // only ever on transactions we built (checked by the caller)
  if (!t.verifySignatures()) throw Object.assign(new Error("bad_signature"), { status: 400 });
  let sig;
  try { sig = await connection.sendRawTransaction(t.serialize(), { skipPreflight: false, maxRetries: 3 }); }
  catch (e) {
    const logs = (e && e.logs) || [];
    console.error("send failed", String(e && e.message).split("\n")[0], logs.slice(-3).join(" | "));
    const slip = logs.some((l) => /SlippageExceeded|6007/.test(l));
    const funds = logs.some((l) => /insufficient/i.test(l)) || /insufficient|0x1\b/i.test(String(e && e.message));
    throw Object.assign(new Error(slip ? "price_moved" : funds ? "insufficient_funds" : "tx_failed"), { status: 409 });
  }
  const conf = await connection.confirmTransaction({ signature: sig, blockhash: t.recentBlockhash, lastValidBlockHeight: t.lastValidBlockHeight ?? (await connection.getBlockHeight()) + 150 }, "confirmed");
  if (conf.value.err) throw Object.assign(new Error("tx_failed"), { status: 409, sig });
  return sig;
}
/** Bytes of the message we built, to check a signed transaction is ours before relaying it. */
function messageOf(b64) { return Transaction.from(Buffer.from(b64, "base64")).serializeMessage().toString("base64"); }

async function wallet(user, pdas = []) {
  const owner = pk(user), c = ro();
  const [lamports, usdc] = await Promise.all([connection.getBalance(owner), tokenBalance(owner, USDC_MINT)]);
  const positions = [];
  for (const pda of pdas.slice(0, 20)) {
    const market = pk(pda);
    const [yes, no] = await Promise.all([tokenBalance(owner, c.yesMint(market)), tokenBalance(owner, c.noMint(market))]);
    if (yes || no) positions.push({ pda, yes, no });
  }
  return { address: user, sol: lamports / LAMPORTS_PER_SOL, usdc, positions };
}

/* ---------- keep me covered: the user lets Halley spend a budget of their mUSDC to renew a policy ----------
   One SPL approve (the user signs it once): Halley's devnet wallet becomes the delegate of the user's mUSDC account for
   that budget and nothing more. At each renewal Halley pulls the premium as delegate, buys YES on the new market and sends
   every YES it bought to the user. All three are plain transactions on chain; revoking the approve stops it. */
async function buildApprove(user, amount) {
  const owner = pk(user), kp = keypair();
  if (!kp) throw Object.assign(new Error("chain_not_configured"), { status: 503 });
  const raw = Math.round(amount * 1e6);
  if (!(raw >= 100_000 && raw <= 2_000_000_000)) throw Object.assign(new Error("bad_amount"), { status: 400 });
  const { createApproveCheckedInstruction } = require("@solana/spl-token");
  const sponsor = (await connection.getBalance(owner)) < 0.01 * LAMPORTS_PER_SOL, payer = sponsor ? kp.publicKey : owner;
  const ata = getAssociatedTokenAddressSync(USDC_MINT, owner);
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(
    createAssociatedTokenAccountIdempotentInstruction(payer, ata, owner, USDC_MINT),
    createApproveCheckedInstruction(ata, USDC_MINT, kp.publicKey, owner, raw, 6));
  return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"), message: tx.serializeMessage().toString("base64"), sponsored: sponsor };
}
/** What Halley may still spend from the user's mUSDC account (0 once revoked or spent), and the balance there. */
async function allowance(user) {
  const kp = keypair(); if (!kp) return { delegated: 0, balance: 0 };
  const { getAccount } = require("@solana/spl-token");
  const a = await getAccount(connection, getAssociatedTokenAddressSync(USDC_MINT, pk(user))).catch(() => null);
  if (!a) return { delegated: 0, balance: 0 };
  const mine = a.delegate && a.delegate.equals(kp.publicKey);
  return { delegated: mine ? Number(a.delegatedAmount) / 1e6 : 0, balance: Number(a.amount) / 1e6 };
}
/** Renewal: pull `amount` mUSDC as delegate, buy YES on `pda`, send all of it to the user. Returns both signatures and the YES sent. */
async function renewBuy(user, pda, amount) {
  const kp = keypair(); if (!kp) throw Object.assign(new Error("chain_not_configured"), { status: 503 });
  const { getAccount } = require("@solana/spl-token");
  const { sendAndConfirmTransaction } = require("@solana/web3.js");
  const owner = pk(user), market = pk(pda), c = ro();
  const m = await c.fetchMarket(market);
  if (!m) throw Object.assign(new Error("not_found"), { status: 404 });
  const raw = Math.round(amount * 1e6), q = quoteSwap(m, "usdcToYes", raw);
  if (!(q.out > 0)) throw Object.assign(new Error("too_small"), { status: 400 });
  const yesMint = c.yesMint(market), myYes = getAssociatedTokenAddressSync(yesMint, kp.publicKey);
  const before = await getAccount(connection, myYes).then(a => a.amount).catch(() => 0n);
  const pull = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    createTransferCheckedInstruction(getAssociatedTokenAddressSync(USDC_MINT, owner), USDC_MINT, getAssociatedTokenAddressSync(USDC_MINT, kp.publicKey), kp.publicKey, raw, 6),
    ...[yesMint, c.noMint(market)].map(mint => createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, getAssociatedTokenAddressSync(mint, kp.publicKey), kp.publicKey, mint)),
    await c.ix.swap({ signer: kp.publicKey, market, direction: "usdcToYes", amountIn: raw, minOutput: Math.floor((q.out * 9_900) / 10_000), creatorAuthority: m.authority }));
  const pullSig = await sendAndConfirmTransaction(connection, pull, [kp], { commitment: "confirmed" });
  const after = await getAccount(connection, myYes).then(a => a.amount);
  const got = after - before;
  const userYes = getAssociatedTokenAddressSync(yesMint, owner);
  const sendSig = await sendAndConfirmTransaction(connection, new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, userYes, owner, yesMint),
    createTransferCheckedInstruction(myYes, yesMint, userYes, kp.publicKey, got, 6)), [kp], { commitment: "confirmed" });
  return { pullSig, sendSig, yes: Number(got) / 1e6 };
}
module.exports = { redeemPairs, buildApprove, allowance, renewBuy, depositLiquidity, keypair, connection, thinMarket, exitClock, keeperNudge, treasuryUsdc, memo, closeMarket, reclaimMarket, grantUsdc, buildPacificaFund, PAC_USDC: PAC_USDC.toBase58(), PROGRAM_ID: PROGRAM_ID.toBase58(), USDC_MINT: USDC_MINT.toBase58(), builderStatus, topUpBuilder, faucet, treasury, buildPayment,
  createMarket, readMarkets, resolveMarket, buildTrade, submit, messageOf, wallet };
