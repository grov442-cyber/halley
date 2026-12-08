// LP end to end on the live site: fresh devnet wallet, faucet, deposit into a ladder pool, read the share, withdraw all.
import { Keypair } from '@solana/web3.js';
import { createPrivateKey, sign } from 'node:crypto';
const BASE = process.argv[2] || 'https://halley.live';
let cookie = '';
async function api(path, opts = {}) {
  const r = await fetch(BASE + path, { ...opts, headers: { 'content-type': 'application/json', origin: BASE, ...(cookie ? { cookie } : {}) } });
  const sc = r.headers.get('set-cookie'); if (sc && sc.startsWith('hl_s=')) cookie = sc.split(';')[0];
  return { status: r.status, j: await r.json().catch(() => ({})) };
}
const post = (p, b = {}) => api(p, { method: 'POST', body: JSON.stringify(b) });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const kp = Keypair.generate(), address = kp.publicKey.toBase58();
const priv = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(kp.secretKey.slice(0, 32))]), format: 'der', type: 'pkcs8' });
const ed = b => sign(null, Buffer.from(b), priv).toString('base64');
const say = (...x) => console.log(...x);
const n = await api('/api/auth/nonce?address=' + address);
const v = await post('/api/auth/verify', { ticket: n.j.ticket, signature: ed(Buffer.from(n.j.message)) });
say('signin', v.status);
const f = await post('/api/faucet'); say('faucet', f.status, f.j.error ?? '');
for (let i = 0; i < 15; i++) { await sleep(3000); const w = await api('/api/wallet'); if (w.j.usdc > 0) { say('usdc', w.j.usdc); break; } }
const lad = await api('/api/ladder');
const rung = lad.j.coins.flatMap(c => c.rungs).sort((a, b) => Math.abs(a.crowd - 0.4) - Math.abs(b.crowd - 0.4))[0];
say('pool', rung.question, 'crowd', rung.crowd.toFixed(3));
async function run(body) {
  const p = await post('/api/lp/prepare', body); if (p.status !== 200) { say('prepare', body.action, p.status, JSON.stringify(p.j)); return null; }
  const s = await post('/api/lp/submit', { ref: p.j.ref, tx: p.j.tx, signature: ed(Buffer.from(p.j.message, 'base64')) });
  say(body.action, s.status, s.j.signature ? 'tx ok' : JSON.stringify(s.j)); return s.j.signature;
}
await run({ pda: rung.pda, action: 'deposit', amount: 20 });
await sleep(8000);
let l = await api('/api/lp'); say('positions', JSON.stringify(l.j.positions.map(x => ({ dep: x.deposited, value: x.value, ifYes: x.ifYes, ifNo: x.ifNo, share: x.share }))));
const bad = await post('/api/lp/prepare', { pda: rung.pda, action: 'deposit', amount: 9999 }); say('over max refused', bad.status, bad.j.error);
await run({ pda: rung.pda, action: 'withdraw', all: true });
await sleep(8000);
l = await api('/api/lp'); say('after withdraw', JSON.stringify(l.j.positions.map(x => ({ dep: x.deposited, value: x.value }))));
const w = await api('/api/wallet'); say('wallet usdc', w.j.usdc);
