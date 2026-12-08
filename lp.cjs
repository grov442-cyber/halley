// Outside underwriters on Halley's cover pools: liquidity in and out of a pm-AMM market from the user's own wallet.
// Same pattern as chain.buildTrade: the server builds the transaction, the user signs, the server relays only that message.
// No key here: when Halley pays the network fee, chain.submit adds the builder's signature (fee payer = chain.treasury()).
"use strict";
const { Connection, PublicKey, Transaction, ComputeBudgetProgram, SystemProgram, VersionedTransaction, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } = require("@solana/spl-token");
const { PmAmmClient, deriveLpPosition } = require("@pm-amm/sdk");
const { capitalPhi, i80f48ToNumber } = require("@pm-amm/sdk/math");
const { BN } = require("@anchor-lang/core");
const chain = require("./chain.cjs");

const PROGRAM_ID = new PublicKey(chain.PROGRAM_ID), USDC_MINT = new PublicKey(chain.USDC_MINT);
const RPC = process.env.SOLANA_RPC || "https://api.devnet.solana.com";
if (/mainnet/i.test(RPC)) throw new Error("devnet only");
const connection = new Connection(RPC, "confirmed");
let reader = null;
const ro = () => reader ??= PmAmmClient.readOnly(connection, PROGRAM_ID, USDC_MINT);
const fail = (msg, status) => Object.assign(new Error(msg), { status });
const pk = (s) => { try { return new PublicKey(s); } catch { throw fail("bad_address", 400); } };
const num = (b) => b ? i80f48ToNumber(b) : 0;           // u128 / I80F48 fields (shares, reserves, per-share sums) -> number
const raw = (b) => b ? Number(b.toString()) : 0;        // u64 fields (excess, deposited)

/* market state now (port of chain.cjs: liquidity decays as sqrt of the time left; what it releases goes to the LPs) */
function stateOf(m, now = Math.floor(Date.now() / 1000)) {
  const endTs = m.endTs.toNumber(), lZero = num(m.lZero);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1)), lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
  const scale = lLast > 0 ? lEff / lLast : 0, rx = num(m.reserveYes), ry = num(m.reserveNo), x = rx * scale, y = ry * scale;
  const winner = m.winningSide === 1 ? "yes" : m.winningSide === 2 ? "no" : null;
  const price = winner ? (winner === "yes" ? 1 : 0) : lEff > 0 ? capitalPhi((y - x) / lEff) : 0.5;
  return { rx, ry, x, y, price, winner, resolved: Boolean(m.resolved), secondsLeft: Math.max(endTs - now, 0) };
}
/** What an LP position holds, in raw token units: its share of the pool reserves, the released liquidity owed to it
 *  (accrued per share, plus what accrues at the next touch of the market) and the entry-side surplus. A withdraw mints
 *  all of it as YES and NO; at the close the winning side pays 1 mUSDC each. */
function positionOf(m, lp) {
  const s = stateOf(m), total = num(m.totalLpShares), shares = num(lp.shares), frac = total > 0 ? shares / total : 0;
  const accY = Math.max(0, num(m.cumYesPerShare) - num(lp.yesPerShareCheckpoint)) * shares + raw(lp.excessYes);
  const accN = Math.max(0, num(m.cumNoPerShare) - num(lp.noPerShareCheckpoint)) * shares + raw(lp.excessNo);
  const yes = frac * s.rx + accY, no = frac * s.ry + accN;    // pool share before the decay to now + released + surplus
  // floor: what a withdraw of every share surely mints (10% off the pool share: trades can move it before this lands)
  return { s, frac, shares, yes, no, value: yes * s.price + no * (1 - s.price), floorYes: 0.9 * frac * s.rx + accY, floorNo: 0.9 * frac * s.ry + accN };
}
async function tokenRaw(owner, mint) {
  try { return Number((await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, owner))).value.amount) || 0; } catch { return 0; }
}

/** LP positions of one wallet on the given markets (chunks of 100 accounts per RPC call). */
async function positions(user, pdas) {
  const owner = pk(user), c = ro(), out = [];
  for (let i = 0; i < pdas.length; i += 100) {
    const part = pdas.slice(i, i + 100), markets = part.map(pk);
    const lps = await c.program.account.lpPosition.fetchMultiple(markets.map((mk) => deriveLpPosition(PROGRAM_ID, mk, owner)));
    const has = part.map((p, j) => [p, lps[j]]).filter(([, lp]) => lp && (!lp.shares.isZero() || !lp.excessYes.isZero() || !lp.excessNo.isZero()));
    if (!has.length) continue;
    const ms = await c.program.account.market.fetchMultiple(has.map(([p]) => pk(p)));
    has.forEach(([pda, lp], j) => {
      const m = ms[j]; if (!m) return;
      const v = positionOf(m, lp);
      out.push({ pda, shares: v.shares / 1e6, poolShare: v.frac, deposited: raw(lp.collateralDeposited) / 1e6, value: v.value / 1e6,
        ifYes: v.yes / 1e6, ifNo: v.no / 1e6, price: v.s.price, resolved: v.s.resolved, winner: v.s.winner, secondsLeft: v.s.secondsLeft,
        poolValue: (v.s.x * v.s.price + v.s.y * (1 - v.s.price)) / 1e6 });
    });
  }
  return out;
}

/** Unsigned deposit or withdraw for the user's own wallet. Deposit: amount in mUSDC. Withdraw: amount = mUSDC of the
 *  position's current value to take out (all = every share). The withdraw also turns matched YES+NO pairs back into
 *  mUSDC (redeem_pair) while the market runs, and claims the winning side once it is resolved. */
async function buildLp(user, pda, action, amount, opts = {}) {
  const owner = pk(user), market = pk(pda), c = ro();
  const m = await c.fetchMarket(market);
  if (!m) throw fail("not_found", 404);
  const fee = opts.sponsor && chain.treasury() ? new PublicKey(chain.treasury()) : null;
  const [lamports, lp] = await Promise.all([connection.getBalance(owner), c.program.account.lpPosition.fetchNullable(deriveLpPosition(PROGRAM_ID, market, owner)).catch(() => null)]);
  const sponsor = Boolean(fee && lamports < 0.01 * LAMPORTS_PER_SOL), payer = sponsor ? fee : owner;
  const yesMint = c.yesMint(market), noMint = c.noMint(market);
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })];
  let summary;
  if (action === "deposit") {
    const s = stateOf(m);
    if (s.resolved || s.secondsLeft === 0) throw fail("market_closed", 409);
    const rawAmt = Math.round(amount * 1e6);
    if (!(rawAmt >= 1_000_000 && rawAmt <= 500_000_000)) throw fail("bad_amount", 400);
    if ((await tokenRaw(owner, USDC_MINT)) < rawAmt) throw fail("insufficient_funds", 409);
    if (sponsor && !lp) {   // the user's wallet pays the rent of its new LP account: top it up from Halley's devnet SOL
      const need = (await connection.getMinimumBalanceForRentExemption(0)) + (await connection.getMinimumBalanceForRentExemption(256)) + 10_000;
      if (lamports < need) ixs.push(SystemProgram.transfer({ fromPubkey: fee, toPubkey: owner, lamports: need - lamports }));
    }
    ixs.push(await c.ix.depositLiquidity({ signer: owner, market, amount: rawAmt }));
    summary = { action, amount, price: s.price };
  } else if (action === "withdraw") {
    if (!lp || lp.shares.isZero()) throw fail("no_position", 409);
    const v = positionOf(m, lp);
    const part = opts.all || !(v.value > 0) ? 1 : Math.min(1, (amount * 1e6) / v.value);
    if (!(part > 0)) throw fail("bad_amount", 400);
    const burn = part >= 0.995 ? lp.shares : lp.shares.mul(new BN(Math.floor(part * 1e6))).div(new BN(1e6));
    if (burn.isZero()) throw fail("too_small", 400);
    const f = burn.eq(lp.shares) ? 1 : part;
    for (const mint of [yesMint, noMint, USDC_MINT])
      ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, getAssociatedTokenAddressSync(mint, owner), owner, mint));
    ixs.push(await c.ix.withdrawLiquidity({ signer: owner, market, sharesToBurn: burn }));
    const [wy, wn] = await Promise.all([tokenRaw(owner, yesMint), tokenRaw(owner, noMint)]);
    const exY = v.floorYes * f, exN = v.floorNo * f;      // lower bound of what this withdraw mints
    let redeemed = 0, claimed = false;
    if (!v.s.resolved) {
      redeemed = Math.floor(Math.max(0, Math.min(wy + exY, wn + exN)));
      if (redeemed >= 10_000) ixs.push(await c.ix.redeemPair({ signer: owner, market, amount: redeemed })); else redeemed = 0;
    } else if ((v.s.winner === "yes" ? wy + exY : wn + exN) > 0) { ixs.push(await c.ix.claimWinnings({ signer: owner, market })); claimed = true; }
    summary = { action, amount: (v.value * f) / 1e6, all: f === 1, yes: (v.yes * f) / 1e6, no: (v.no * f) / 1e6, redeemed: redeemed / 1e6, claimed, shares: Number(burn.toString()) / 2 ** 48 / 1e6 };
  } else throw fail("bad_action", 400);
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(...ixs);
  const sim = await connection.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false }).catch(() => null);   // fail here, before anyone signs
  if (sim?.value?.err) {
    const logs = (sim.value.logs || []).join(" ");
    console.error("lp sim", action, pda.slice(0, 6), JSON.stringify(sim.value.err), (sim.value.logs || []).slice(-3).join(" | "));
    throw fail(/MarketExpired|6002|MarketAlreadyResolved|6000/.test(logs) ? "market_closed" : /InsufficientBalance|6006|insufficient/i.test(logs) ? "insufficient_funds"
      : /InsufficientLiquidity|6004/.test(logs) ? "no_liquidity" : /exceeded CUs/.test(logs) ? "pool_edge" : "tx_failed", 409);
  }
  return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    message: tx.serializeMessage().toString("base64"), summary: { ...summary, sponsored: sponsor } };
}

module.exports = { buildLp, positions, positionOf, stateOf };
