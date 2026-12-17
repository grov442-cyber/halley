/* Recalibration math (Platt scaling and its held-out test), moved out of server.ts on 14.12.2026. Pure functions. */
export type Platt = { a: number; b: number };
export const clampP = (p: number) => Math.min(1 - 1e-4, Math.max(1e-4, p));
export const logit = (p: number) => { const c = clampP(p); return Math.log(c / (1 - c)); };
export const sigm = (x: number) => 1 / (1 + Math.exp(-x));
export const plattOf = (k: Platt, p: number) => sigm(k.a + k.b * logit(p));
export function fitPlatt(rows: { p: number; y: number }[]): Platt {
  let a = 0, b = 1; const LAM = 2;
  for (let it = 0; it < 100; it++) {
    let ga = 0, gb = 0, haa = 0, hab = 0, hbb = 0;
    for (const r of rows) { const x = logit(r.p), q = sigm(a + b * x), w = q * (1 - q), e = q - r.y; ga += e; gb += e * x; haa += w; hab += w * x; hbb += w * x * x; }
    // a light pull toward "no change" (a = 0, b = 1) keeps the fit sane when the checks are few or separable
    ga += LAM * a; gb += LAM * (b - 1); haa += LAM; hbb += LAM;
    const det = haa * hbb - hab * hab; if (!(Math.abs(det) > 1e-12)) break;
    let da = (hbb * ga - hab * gb) / det, db = (haa * gb - hab * ga) / det;
    const step = Math.max(Math.abs(da), Math.abs(db)); if (step > 1) { da /= step; db /= step; }
    a -= da; b -= db; if (Math.abs(da) + Math.abs(db) < 1e-8) break;
  }
  return { a, b };
}
export function recalScore(train: any[], test: any[]) {
  const y = (r: any) => r.touched ? 1 : 0;
  const k = fitPlatt(train.map(r => ({ p: r.p, y: y(r) })));
  // honest reference: the share touched at the same term and distance in the training checks only
  const base = new Map<string, { n: number; k: number }>(), bk = (r: any) => `${r.hours}|${Math.round(Math.abs(r.dist) * 100)}`;
  for (const r of train) { const b = base.get(bk(r)) ?? { n: 0, k: 0 }; b.n++; b.k += y(r); base.set(bk(r), b); }
  const ref = (r: any) => { const b = base.get(bk(r)); return b ? (b.k + 0.5) / (b.n + 1) : 0.5; };
  // blend: w * model + (1 - w) * base rate of the same term and distance, w chosen on the training checks
  let w = 1, best = Infinity;
  for (let i = 0; i <= 20; i++) { const ww = i / 20, b = train.reduce((t, r) => t + (ww * r.p + (1 - ww) * ref(r) - y(r)) ** 2, 0); if (b < best) { best = b; w = ww; } }
  const err = test.map(r => ({ raw: (r.p - y(r)) ** 2, cal: (plattOf(k, r.p) - y(r)) ** 2, ref: (ref(r) - y(r)) ** 2, blend: (w * r.p + (1 - w) * ref(r) - y(r)) ** 2, g: String(r.made_at).slice(0, 13) }));
  const mean = (xs: any[], f: (e: any) => number) => xs.reduce((s, e) => s + f(e), 0) / (xs.length || 1);
  // 95% interval of (recalibrated - raw) Brier, resampling whole rounds: checks logged at the same time move together
  const groups = [...new Map(err.map(e => [e.g, [] as any[]])).keys()].map(g => err.filter(e => e.g === g));
  const diffs: number[] = [];
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 400 && groups.length; i++) {
    const pick = groups.map(() => groups[Math.floor(rnd() * groups.length)]).flat();
    diffs.push(mean(pick, e => e.cal) - mean(pick, e => e.raw));
  }
  diffs.sort((x, z) => x - z);
  return { k, w, trainN: train.length, testN: test.length, brierRaw: mean(err, e => e.raw), brierCal: mean(err, e => e.cal), brierRef: mean(err, e => e.ref), brierBlend: mean(err, e => e.blend),
    diffLo: diffs[Math.floor(diffs.length * 0.025)] ?? null, diffHi: diffs[Math.floor(diffs.length * 0.975)] ?? null,
    saidRaw: mean(test, r => r.p), saidCal: mean(test, r => plattOf(k, r.p)), happened: mean(test, r => y(r)) };
}

