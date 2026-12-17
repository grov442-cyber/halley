// Halley guard program on Solana devnet: deploy from the public CI build, then run it as the keeper.
// The program's address keypair is derived from the builder key (a Railway variable), so no extra secret exists anywhere:
// it is needed once, to create the program account; upgrades are signed by the builder as upgrade authority.
"use strict";
const crypto = require("crypto");
const {
  Keypair, PublicKey, Transaction, TransactionInstruction, SystemProgram, SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY,
  ComputeBudgetProgram, LAMPORTS_PER_SOL,
} = require("@solana/web3.js");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferInstruction, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } = require("@solana/spl-token");
const chain = require("./chain.cjs");

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const PM = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const RECEIVER = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
const PUSH = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
const METADATA = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const DAO = new PublicKey("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");
const RELEASE = "https://github.com/grov442-cyber/halley/releases/download/program-latest/";
const FEEDS = {
  SOL: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  BTC: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  ETH: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
  // Solana ecosystem tokens whose Pyth push feeds are kept fresh on devnet (sponsored, updated every few minutes)
  JUP: "0a0408d619e9380abad35060f9192039ed5042fa6f82301d0e48bb52be830996",
  PYTH: "0bbf28e9a841a1cc788f6a361b17ca072d0ea3098a1e5df1c3922d06719579ff",
  RAY: "91568baa8beb53db23eb3fb7f22c6e8bd303d103919e19733f2bb642d3e7987a",
  DOGE: "dcef50dd0a4cd2dcc17e45df1676dcb336a11a61c69df7a0299b0150c672d25c",
};
/* Long-tail Solana tokens. Nobody keeps their push feeds fresh on devnet, so Halley brings the update itself: it reads
   the signed price from Pyth's Hermes and posts it through the Pyth receiver (all guardian signatures verified, so the
   program sees a fully verified PriceUpdateV2). Anyone else can post the same update; the program does not care who. */
const PULLED = {
  BONK: "72b021217ca3fe68922a19aaf990109cb9d84e9ad004b4d2025ad6f529314419",
  WIF: "4ca4beeca86f0d164160323817a4e42b10010a724c2217c6ee41b54cd4cc61fc",
  JTO: "b43660a5f790c69354b0729a5ef9d50d68f1df92107540210b9cccba1f947cc2",
  POPCAT: "b9312a7ee50e189ef045aa3c7842e099b061bd9bdc99ac645956c3b660dc8cce",
  TRUMP: "879551021853eec7a7dc827578e8e69da7e4fa8148339aa0d3d5296405be4b1a",
  PENGU: "bed3097008b9b5e3c93bec20be79cb43986b85a996475589351a21e67bae9b61",
};
Object.assign(FEEDS, PULLED);
const pulled = (sym) => Boolean(PULLED[sym]);
// Hermes needs a Pyth API key since Aug 2026 (PYTH_API_KEY, Railway only); without it the long-tail feeds wait
const HERMES = process.env.HERMES_URL || "https://hermes.pyth.network";
const pullReady = () => Boolean(process.env.PYTH_API_KEY);
const pullOk = (sym) => pullReady() && (ENTITLED.size === 0 || ENTITLED.has(sym));
/** The latest signed Pyth update for a feed, off chain: price and the base64 update to post. */
async function hermes(sym, probe = false) {
  if (!pullReady()) throw new Error("no_pyth_key");
  const key = String(process.env.PYTH_API_KEY).trim(), path = `/v2/updates/price/latest?ids[]=${FEEDS[sym]}&encoding=base64`;
  let r = await fetch(HERMES + path, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10e3) });
  // the same API is served by Douro Labs; try it before giving up
  if (!r.ok && !process.env.HERMES_URL) r = await fetch("https://pyth.dourolabs.app/hermes" + path, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10e3) });
  if (!r.ok) throw new Error("hermes_" + r.status + " " + (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 400));
  const j = await r.json(), p = j.parsed?.[0]?.price;
  if (!p) throw new Error("hermes_empty");
  const expo = Number(p.expo);
  return { price: Number(p.price) * 10 ** expo, conf: Number(p.conf) * 10 ** expo, publishTime: Number(p.publish_time), data: j.binary.data };
}
/** Which feeds the Pyth key may read (its plan decides): logged once at start, so the long tail lists only those. */
const ENTITLED = new Set();
async function probeHermes() {
  if (!pullReady()) return null;
  const out = {};
  for (const sym of Object.keys(FEEDS)) {
    try { await hermes(sym, true); out[sym] = "ok"; ENTITLED.add(sym); } catch (e) { out[sym] = String(e.message).slice(0, sym === "BONK" ? 400 : 12); }
    await new Promise(r => setTimeout(r, 400));
  }
  return out;
}
let receiver = null;
/** Posts the latest Pyth update of a feed into its push account (shard 0). Returns the signatures. */
async function pushUpdate(sym) {
  if (!FEEDS[sym]) throw new Error("unknown_feed");
  if (!receiver) {
    const { PythSolanaReceiver } = require("@pythnetwork/pyth-solana-receiver");
    const { Wallet } = require("@coral-xyz/anchor");
    receiver = new PythSolanaReceiver({ connection: conn(), wallet: new Wallet(chain.keypair()) });
  }
  const h = await hermes(sym);
  const b = receiver.newTransactionBuilder({ closeUpdateAccounts: true });
  await b.addUpdatePriceFeed(h.data, 0);
  const txs = await b.buildVersionedTransactions({ computeUnitPriceMicroLamports: 50_000 });
  const sigs = [];
  for (const { tx, signers } of txs) {
    tx.sign([chain.keypair(), ...signers]);
    const sig = await conn().sendTransaction(tx, { skipPreflight: true, maxRetries: 5 });
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 1500));
      const st = (await conn().getSignatureStatuses([sig]).catch(() => null))?.value?.[0];
      if (st?.err) throw new Error("pyth_update_failed " + JSON.stringify(st.err));
      if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") break;
    }
    sigs.push(sig);
  }
  return { sigs, price: h.price, publishTime: h.publishTime };
}
/** Fresh on chain for listing: posts an update first when the push account is older than the program allows. */
async function freshPrice(sym) {
  let px = await readPrice(sym);
  if (pulled(sym) && (!px || Date.now() / 1000 - px.publishTime > maxAge(sym) - 30)) { await pushUpdate(sym); px = await readPrice(sym); }
  return px;
}

/** Oldest Pyth price (seconds) the program accepts for listing, per feed: slower sponsored feeds get a wider window. */
const MAX_AGE = { SOL: 120, BTC: 120, ETH: 120, JUP: 900, PYTH: 900, RAY: 900, DOGE: 900 };
const maxAge = (sym) => MAX_AGE[sym] ?? 120;
const conn = () => chain.connection;
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const str = (s) => { const x = Buffer.from(s, "utf8"); return Buffer.concat([u32(x.length), x]); };
const disc = (kind, name) => crypto.createHash("sha256").update(`${kind}:${name}`).digest().subarray(0, 8);
const key = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });

function programKeypair() {
  const kp = chain.keypair();
  if (!kp) return null;
  const seed = crypto.createHash("sha256").update(Buffer.from(kp.secretKey)).update("halley-guard-program-v1").digest();
  return Keypair.fromSeed(seed);
}
const programId = () => programKeypair()?.publicKey ?? null;
const pda = (seeds, prog = programId()) => PublicKey.findProgramAddressSync(seeds, prog)[0];
const pushFeed = (sym) => { const s = Buffer.alloc(2); return PublicKey.findProgramAddressSync([s, Buffer.from(FEEDS[sym], "hex")], PUSH)[0]; };

async function send(ixs, signers, cu = 0) {
  const pre = cu ? [ComputeBudgetProgram.setComputeUnitLimit({ units: cu })] : [];
  for (let i = 0; ; i++) {
    try {
      const tx = new Transaction().add(...pre, ...ixs);
      const { blockhash, lastValidBlockHeight } = await conn().getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash; tx.feePayer = signers[0].publicKey; tx.sign(...signers);
      const sig = await conn().sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
      const r = await conn().confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
      if (r.value.err) throw new Error(JSON.stringify(r.value.err));
      return sig;
    } catch (e) {
      const m = String(e?.message ?? e);
      if (i >= 3 || /custom program error|Error Code|insufficient|already in use/i.test(m)) throw e;
      await new Promise(ok => setTimeout(ok, 1500 * (i + 1)));
    }
  }
}

/* ---------------- deploy ---------------- */
let deploying = null, lastDeploy = null, releaseInfo = null;
async function fetchBuild() {
  const [so, sha] = await Promise.all([
    fetch(RELEASE + "halley.so", { redirect: "follow", headers: { "user-agent": "halley.live" }, signal: AbortSignal.timeout(60000) }).then(r => { if (!r.ok) console.error("guard build fetch", r.status); return r.ok ? r.arrayBuffer() : null; }),
    fetch(RELEASE + "halley.so.sha256", { redirect: "follow", headers: { "user-agent": "halley.live" }, signal: AbortSignal.timeout(30000) }).then(r => r.ok ? r.text() : null),
  ]);
  if (!so) return null;
  const buf = Buffer.from(so);
  const got = crypto.createHash("sha256").update(buf).digest("hex");
  if (sha && !sha.startsWith(got)) throw new Error("build_hash_mismatch");
  return { so: buf, sha: got };
}
async function status() {
  const prog = programId();
  if (!prog) return { configured: false };
  const programData = PublicKey.findProgramAddressSync([prog.toBuffer()], LOADER)[0];
  const [pi, pd, bal] = await Promise.all([conn().getAccountInfo(prog), conn().getAccountInfo(programData), conn().getBalance(chain.keypair().publicKey)]);
  const out = { configured: true, network: "devnet", programId: prog.toBase58(), deployed: Boolean(pi?.executable), programData: programData.toBase58(),
    deployedBytes: pd ? pd.data.length - 45 : 0, builderSol: bal / LAMPORTS_PER_SOL, lastDeploy };
  if (pd) out.deployedSha = crypto.createHash("sha256").update(trimSo(pd.data.subarray(45))).digest("hex");
  // compare with the CI release: the loader pads program data with zeros, so both sides are compared without them
  if (!releaseInfo || Date.now() - releaseInfo.at > 600e3) {
    const b = await fetchBuild().catch(() => null);
    if (b) releaseInfo = { at: Date.now(), sha: b.sha, trimmedSha: crypto.createHash("sha256").update(trimSo(b.so)).digest("hex") };
  }
  if (releaseInfo) { out.releaseSha = releaseInfo.sha; out.matchesRelease = out.deployedSha === releaseInfo.trimmedSha; }
  return out;
}
const trimSo = (b) => { let e = b.length; while (e > 0 && b[e - 1] === 0) e--; return b.subarray(0, e); };

/** Gentle bulk writer for buffer chunks: small batches without preflight, then read the buffer back and resend only chunks that differ. */
async function writeAll(buf, so, kp) {
  const CH = 900, pause = (ms) => new Promise(ok => setTimeout(ok, ms));
  const ixFor = (off) => { const part = so.subarray(off, off + CH); return new TransactionInstruction({ programId: LOADER, keys: [key(buf, false, true), key(kp.publicKey, true)], data: Buffer.concat([u32(1), u32(off), u64(part.length), part]) }); };
  const missing = async () => {
    const acc = await conn().getAccountInfo(buf).catch(() => null);
    const have = acc ? acc.data.subarray(37) : Buffer.alloc(0);
    const out = [];
    for (let off = 0; off < so.length; off += CH) if (!have.subarray(off, off + CH).equals(so.subarray(off, off + CH))) out.push(off);
    return out;
  };
  let todo = await missing();
  for (let round = 0; todo.length && round < 10; round++) {
    for (let i = 0; i < todo.length; i += 4) {
      const { blockhash } = await conn().getLatestBlockhash("confirmed");
      for (const off of todo.slice(i, i + 4)) {
        const tx = new Transaction().add(ixFor(off)); tx.recentBlockhash = blockhash; tx.feePayer = kp.publicKey; tx.sign(kp);
        await conn().sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 5 }).catch(() => null);
      }
      await pause(400);
    }
    await pause(10000);
    todo = await missing();
    console.log("guard buffer write", JSON.stringify({ round, left: todo.length, of: Math.ceil(so.length / CH) }));
  }
  if (todo.length) throw new Error(`buffer write incomplete: ${todo.length} chunks left`);
}

/** Buffers left by an interrupted deploy (the builder is their authority): close them and take the SOL back. */
async function closeOrphanBuffers(wantLen = 0) {
  const kp = chain.keypair();
  const q = { dataSlice: { offset: 0, length: 0 }, filters: [
    { memcmp: { offset: 0, bytes: "7YXq9J" } },                      // UpgradeableLoaderState::Buffer tag (1u32) + Some(authority)
    { memcmp: { offset: 5, bytes: kp.publicKey.toBase58() } },
  ] };
  let list = await conn().getProgramAccounts(LOADER, q).catch(() => []);
  if (!list.length) list = await new Connection("https://api.devnet.solana.com", "confirmed").getProgramAccounts(LOADER, q).catch(() => []);
  const out = [];
  let reuse = null;
  for (const a of list) {
    if (!reuse && wantLen) { const info = await conn().getAccountInfo(a.pubkey).catch(() => null); if (info?.data.length === wantLen) { reuse = a.pubkey; continue; } }
    out.push(await send([new TransactionInstruction({ programId: LOADER, data: u32(5), keys: [key(a.pubkey, false, true), key(kp.publicKey, false, true), key(kp.publicKey, true)] })], [kp]));
  }
  return { closed: out.length, txs: out, reuse };
}

/** Deploys (or upgrades) the CI build when its declared id is ours and it differs from what is on chain. */
async function deploy() {
  if (deploying) return deploying;
  deploying = (async () => {
    const kp = chain.keypair(), prog = programKeypair();
    if (!kp) return { note: "no_builder" };
    const b = await fetchBuild();
    if (!b) return { note: "no_build" };
    if (!b.so.includes(prog.publicKey.toBuffer())) return { note: "build_for_another_id", sha: b.sha };
    const programData = PublicKey.findProgramAddressSync([prog.publicKey.toBuffer()], LOADER)[0];
    const [pi, pd] = await Promise.all([conn().getAccountInfo(prog.publicKey), conn().getAccountInfo(programData)]);
    if (pd && crypto.createHash("sha256").update(trimSo(pd.data.subarray(45))).digest("hex") === crypto.createHash("sha256").update(trimSo(b.so)).digest("hex")) return { note: "up_to_date", sha: b.sha };
    const bufLen = 37 + b.so.length, maxLen = Math.ceil(b.so.length * 1.25);
    const orphans = await closeOrphanBuffers(bufLen).catch(e => ({ error: String(e?.message ?? e).slice(0, 120) }));
    console.log("guard orphan buffers", JSON.stringify(orphans));
    const need = (orphans.reuse ? 0 : await conn().getMinimumBalanceForRentExemption(bufLen)) + (pi ? 0 : await conn().getMinimumBalanceForRentExemption(45 + maxLen)) + 0.05 * LAMPORTS_PER_SOL;
    const have = await conn().getBalance(kp.publicKey);
    if (pd && pd.data.length - 45 < b.so.length) return { note: "needs_extend", bytes: b.so.length };
    if (have < need) return { note: "needs_sol", needSol: need / LAMPORTS_PER_SOL, haveSol: have / LAMPORTS_PER_SOL, sha: b.sha };

    let bufPk = orphans.reuse;
    if (!bufPk) {
      const buf = Keypair.generate();   // a scratch account; the builder is its authority, so it can always be closed
      const rent = await conn().getMinimumBalanceForRentExemption(bufLen);
      await send([
        SystemProgram.createAccount({ fromPubkey: kp.publicKey, newAccountPubkey: buf.publicKey, lamports: rent, space: bufLen, programId: LOADER }),
        new TransactionInstruction({ programId: LOADER, keys: [key(buf.publicKey, false, true), key(kp.publicKey)], data: u32(0) }),
      ], [kp, buf]);
      bufPk = buf.publicKey;
    }
    await writeAll(bufPk, b.so, kp);
    let sig;
    if (!pi) {
      sig = await send([
        SystemProgram.createAccount({ fromPubkey: kp.publicKey, newAccountPubkey: prog.publicKey, lamports: await conn().getMinimumBalanceForRentExemption(36), space: 36, programId: LOADER }),
        new TransactionInstruction({ programId: LOADER, data: Buffer.concat([u32(2), u64(maxLen)]), keys: [
          key(kp.publicKey, true, true), key(programData, false, true), key(prog.publicKey, false, true), key(bufPk, false, true),
          key(SYSVAR_RENT_PUBKEY), key(SYSVAR_CLOCK_PUBKEY), key(SystemProgram.programId), key(kp.publicKey, true) ] }),
      ], [kp, prog], 400_000);
    } else {
      sig = await send([new TransactionInstruction({ programId: LOADER, data: u32(3), keys: [
        key(programData, false, true), key(prog.publicKey, false, true), key(bufPk, false, true), key(kp.publicKey, false, true),
        key(SYSVAR_RENT_PUBKEY), key(SYSVAR_CLOCK_PUBKEY), key(kp.publicKey, true) ] })], [kp], 400_000);
    }
    lastDeploy = { at: new Date().toISOString(), sha: b.sha, tx: sig, bytes: b.so.length, kind: pi ? "upgrade" : "deploy" };
    return { note: pi ? "upgraded" : "deployed", ...lastDeploy };
  })().finally(() => { deploying = null; });
  return deploying;
}

/* ---------------- program accounts ---------------- */
const CONFIG = () => pda([Buffer.from("config")]);
const AUTH = () => pda([Buffer.from("authority")]);
const feedPda = (sym) => pda([Buffer.from("feed"), Buffer.from(FEEDS[sym], "hex")]);
const touchPda = (m) => pda([Buffer.from("touch"), m.toBuffer()]);
const sealPda = (i) => pda([Buffer.from("seal"), u64(i)]);
const pmMarket = (id) => PublicKey.findProgramAddressSync([Buffer.from("market"), u64(id)], PM)[0];
const pmSeed = (s, m) => PublicKey.findProgramAddressSync([Buffer.from(s), m.toBuffer()], PM)[0];
const metadata = (mint) => PublicKey.findProgramAddressSync([Buffer.from("metadata"), METADATA.toBuffer(), mint.toBuffer()], METADATA)[0];
const ix = (name, keys, data = Buffer.alloc(0)) => new TransactionInstruction({ programId: programId(), keys, data: Buffer.concat([disc("global", name), data]) });

function readConfig(d) {
  let o = 8; const pk32 = () => { const p = new PublicKey(d.subarray(o, o + 32)); o += 32; return p.toBase58(); };
  const admin = pk32(), keeper = pk32(), mint = pk32();
  const grace = Number(d.readBigInt64LE(o)); o += 8; const paused = d[o] === 1; o += 1;
  const n = () => { const v = Number(d.readBigUInt64LE(o)); o += 8; return v; };
  return { admin, keeper, collateralMint: mint, graceSecs: grace, paused, markets: n(), touches: n(), payouts: n(), paidOut: n() / 1e6, seals: n() };
}
function readTouch(d) {
  let o = 8; const p = () => { const v = new PublicKey(d.subarray(o, o + 32)); o += 32; return v.toBase58(); };
  const r = { pmMarket: p() }; r.marketId = Number(d.readBigUInt64LE(o)); o += 8; r.yesMint = p(); r.noMint = p();
  r.feedId = d.subarray(o, o + 32).toString("hex"); o += 32; r.barrier = Number(d.readBigInt64LE(o)); o += 8; r.expo = d.readInt32LE(o); o += 4;
  r.dir = d[o] === 0 ? "below" : "above"; o += 1; r.openPrice = Number(d.readBigInt64LE(o)); o += 8; r.openBps = d.readUInt16LE(o); o += 2;
  r.startTs = Number(d.readBigInt64LE(o)); o += 8; r.endTs = Number(d.readBigInt64LE(o)); o += 8; r.touched = d[o] === 1; o += 1;
  r.touchPrice = Number(d.readBigInt64LE(o)); o += 8; r.touchPublishTs = Number(d.readBigInt64LE(o)); o += 8; r.touchSlot = Number(d.readBigUInt64LE(o)); o += 8;
  r.touchedBy = p(); r.outcome = ["open", "yes", "no"][d[o]] ?? "open"; o += 1; r.resolvedTs = Number(d.readBigInt64LE(o)); o += 8;
  r.paidAtTouch = Number(d.readBigUInt64LE(o)) / 1e6;
  const sc = 10 ** r.expo; r.line = r.barrier * sc; r.open = r.openPrice * sc; r.touchAt = r.touched ? r.touchPrice * sc : null;
  return r;
}
async function readPrice(sym) {
  const a = await conn().getAccountInfo(pushFeed(sym));
  if (!a) return null;
  const d = a.data; let o = 40; o += d[o] === 1 ? 1 : 2; o += 32;
  const price = Number(d.readBigInt64LE(o)), conf = Number(d.readBigUInt64LE(o + 8)), expo = d.readInt32LE(o + 16), t = Number(d.readBigInt64LE(o + 20));
  return { raw: price, expo, price: price * 10 ** expo, conf: conf * 10 ** expo, publishTime: t, account: pushFeed(sym).toBase58() };
}

/** Registers every feed in FEEDS the program does not know yet (run on each keeper tick, so new feeds need no redeploy). */
async function ensureFeeds() {
  const kp = chain.keypair(), out = [];
  for (const sym of Object.keys(FEEDS)) {
    if (await conn().getAccountInfo(feedPda(sym))) continue;
    out.push(await send([ix("upsert_feed", [key(kp.publicKey, true, true), key(CONFIG()), key(feedPda(sym), false, true), key(SystemProgram.programId)],
      Buffer.concat([Buffer.from(FEEDS[sym], "hex"), str(sym), u32(maxAge(sym)), u16(100), Buffer.from([1])]))], [kp]));
  }
  return out;
}

/** One-time setup after the first deploy: config, the three Pyth feeds, the reserve account. */
async function setup() {
  const kp = chain.keypair(), mint = new PublicKey(chain.USDC_MINT);
  const out = [];
  if (!(await conn().getAccountInfo(CONFIG()))) {
    out.push(await send([ix("initialize", [key(kp.publicKey, true, true), key(CONFIG(), false, true), key(mint), key(SystemProgram.programId)], Buffer.concat([kp.publicKey.toBuffer(), i64(600)]))], [kp]));
  }
  out.push(...await ensureFeeds());
  const auth = AUTH();
  out.push(await send([
    createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, getAssociatedTokenAddressSync(mint, auth, true), auth, mint),
    createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, getAssociatedTokenAddressSync(mint, DAO, true), DAO, mint),
  ], [kp]));
  const authSol = await conn().getBalance(auth);
  if (authSol < 0.3 * LAMPORTS_PER_SOL) out.push(await send([SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: auth, lamports: Math.round(0.4 * LAMPORTS_PER_SOL) })], [kp]));
  return out;
}

/** Keeper: list a touch market through the program, opened at Halley's odds. */
async function createTouchMarket({ sym, line, dir, endTs, odds, name }) {
  const kp = chain.keypair(), mint = new PublicKey(chain.USDC_MINT);
  const px = await readPrice(sym);
  if (!px) throw new Error("no_feed");
  const id = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  const m = pmMarket(id), yes = pmSeed("yes_mint", m), no = pmSeed("no_mint", m);
  const barrier = Math.round(line / 10 ** px.expo);
  const bps = Math.max(1, Math.min(9999, Math.round(odds * 10000)));
  const sig = await send([ix("create_touch_market", [
    key(kp.publicKey, true, true), key(CONFIG(), false, true), key(feedPda(sym)), key(pushFeed(sym)), key(AUTH(), false, true), key(touchPda(m), false, true),
    key(m, false, true), key(mint), key(yes, false, true), key(no, false, true), key(pmSeed("vault", m), false, true),
    key(metadata(yes), false, true), key(metadata(no), false, true), key(METADATA), key(PM), key(SystemProgram.programId), key(TOKEN_PROGRAM_ID), key(SYSVAR_RENT_PUBKEY),
  ], Buffer.concat([u64(id), i64(endTs), str(name.slice(0, 64)), u16(bps), i64(barrier), Buffer.from([dir === "below" ? 0 : 1])]))], [kp], 600_000);
  return { pda: m.toBase58(), marketId: id.toString(), touch: touchPda(m).toBase58(), tx: sig, barrier, open: px.price };
}
/** Anyone may do this; Halley's keeper does it as soon as the Pyth push feed is through the line. */
async function recordTouch(m, sym) {
  const kp = chain.keypair();
  return send([ix("record_touch", [key(kp.publicKey, true), key(CONFIG(), false, true), key(feedPda(sym)), key(touchPda(new PublicKey(m)), false, true), key(pushFeed(sym))])], [kp]);
}
async function resolve(m) {
  const kp = chain.keypair(), mk = new PublicKey(m);
  return send([ix("resolve", [key(CONFIG()), key(touchPda(mk), false, true), key(AUTH()), key(mk, false, true), key(PM)])], [kp], 200_000);
}
async function sealOdds(index, root, count, firstTs, lastTs) {
  const kp = chain.keypair();
  return send([ix("seal_odds", [key(kp.publicKey, true, true), key(CONFIG(), false, true), key(sealPda(index), false, true), key(SystemProgram.programId)],
    Buffer.concat([u64(index), root, u32(count), i64(firstTs), i64(lastTs)]))], [kp]);
}
/** Unsigned transaction for the user's wallet: sell YES to the reserve at 1 USDC each after a touch. */
async function buildPayAtTouch(user, m, amount, { sponsor = false } = {}) {
  const u = new PublicKey(user), mk = new PublicKey(m), mint = new PublicKey(chain.USDC_MINT);
  const payer = sponsor && chain.keypair() ? chain.keypair().publicKey : u;
  const t = await touch(m);
  const yes = new PublicKey(t.yesMint), auth = AUTH();
  const raw = Math.floor(amount * 1e6);
  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(payer, getAssociatedTokenAddressSync(mint, u), u, mint),
    // the reserve's YES account: created here by the sponsor, so the holder needs no SOL for its rent
    createAssociatedTokenAccountIdempotentInstruction(payer, getAssociatedTokenAddressSync(yes, auth, true), auth, yes),
    ix("pay_at_touch", [key(u, true, true), key(CONFIG(), false, true), key(touchPda(mk), false, true), key(auth), key(mint), key(yes),
      key(getAssociatedTokenAddressSync(yes, u), false, true), key(getAssociatedTokenAddressSync(yes, auth, true), false, true),
      key(getAssociatedTokenAddressSync(mint, u), false, true), key(getAssociatedTokenAddressSync(mint, auth, true), false, true),
      key(TOKEN_PROGRAM_ID), key(ASSOCIATED_TOKEN_PROGRAM_ID), key(SystemProgram.programId)], u64(raw)));
  const { blockhash } = await conn().getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash; tx.feePayer = payer;
  return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"), message: tx.serializeMessage().toString("base64"), amount: raw / 1e6 };
}
async function vaultClaim(m) {
  const kp = chain.keypair(), mk = new PublicKey(m), mint = new PublicKey(chain.USDC_MINT), auth = AUTH();
  const t = await touch(m); const yes = new PublicKey(t.yesMint), no = new PublicKey(t.noMint);
  return send([ix("vault_claim", [key(kp.publicKey, true, true), key(CONFIG()), key(touchPda(mk)), key(auth, false, true), key(mk), key(mint), key(yes, false, true), key(no, false, true),
    key(pmSeed("vault", mk), false, true), key(getAssociatedTokenAddressSync(yes, auth, true), false, true), key(getAssociatedTokenAddressSync(no, auth, true), false, true),
    key(getAssociatedTokenAddressSync(mint, auth, true), false, true), key(PM), key(TOKEN_PROGRAM_ID), key(ASSOCIATED_TOKEN_PROGRAM_ID), key(SystemProgram.programId)])], [kp], 300_000);
}
async function touch(m) {
  const a = await conn().getAccountInfo(touchPda(new PublicKey(m)));
  return a ? readTouch(a.data) : null;
}
async function config() {
  const a = await conn().getAccountInfo(CONFIG());
  return a ? readConfig(a.data) : null;
}
/** Moves mUSDC from the maker into the program's reserve (the authority PDA's account), which pays YES at the touch. */
async function fundReserve(amount) {
  const kp = chain.keypair(), mint = new PublicKey(chain.USDC_MINT), auth = AUTH();
  const raw = BigInt(Math.floor(amount * 1e6));
  return send([
    createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, getAssociatedTokenAddressSync(mint, auth, true), auth, mint),
    createTransferInstruction(getAssociatedTokenAddressSync(mint, kp.publicKey), getAssociatedTokenAddressSync(mint, auth, true), kp.publicKey, raw),
  ], [kp]);
}
async function reserve() {
  try { const b = await conn().getTokenAccountBalance(getAssociatedTokenAddressSync(new PublicKey(chain.USDC_MINT), AUTH(), true)); return Number(b.value.uiAmount) || 0; } catch { return 0; }
}

module.exports = { probeHermes, pullOk, pullReady, pulled, hermes, pushUpdate, freshPrice, ensureFeeds, maxAge, fundReserve, programId, status, deploy, setup, createTouchMarket, recordTouch, resolve, sealOdds, buildPayAtTouch, vaultClaim, touch, config, reserve, readPrice, FEEDS,
  authority: () => AUTH().toBase58(), touchPda: (m) => touchPda(new PublicKey(m)).toBase58() };
