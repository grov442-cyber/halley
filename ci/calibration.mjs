// Daily calibration report: reads Halley's public API (no keys) and writes CALIBRATION.md and docs/calibration.svg.
// Run: node ci/calibration.mjs [https://halley.live]   (Node 20+, no dependencies)
// The numbers come from forecasts that were hashed onto Solana devnet before their outcome was known.
import { writeFileSync, mkdirSync } from "node:fs";

const BASE = process.argv[2] || "https://halley.live";
const get = async (p) => { const r = await fetch(BASE + p, { headers: { "user-agent": "halley-calibration-report" } }); if (!r.ok) throw new Error(p + " " + r.status); return r.json(); };
const [Q, L] = await Promise.all([get("/api/quality"), get("/api/watch/ledger")]);

const pct = (x, d = 1) => x == null ? "n/a" : (100 * x).toFixed(d) + "%";
const f3 = (x) => x == null ? "n/a" : x.toFixed(4);
const day = new Date().toISOString().slice(0, 10);
const pos = Q.fwd?.pos?.all, eng = Q.fwd?.engine?.all, sep = Q.separation, rp = Q.recal?.positions, re = Q.recal?.engine, cm = Q.commits, t = L.total || {};
const explorer = (tx) => `https://explorer.solana.com/tx/${tx}?cluster=devnet`;
const VERDICT = { understates: "said too little", overstates: "said too much", fair: "in range", in_line: "in range" };
const binRows = (bins) => (bins || []).filter(b => b.n).map(b =>
  `| ${pct(b.from, 0)} to ${pct(b.to, 0)} | ${b.n} | ${pct(b.said)} | ${pct(b.happened)} | ${b.lo != null ? pct(b.lo) + " to " + pct(b.hi) : ""} | ${VERDICT[b.verdict] || b.verdict || ""} |`).join("\n");

/* reliability diagram: said (x) against happened (y), one dot per bin, area by count, 95% interval as a bar */
function svg(series) {
  const W = 640, H = 640, m = 70, s = W - 2 * m, X = (v) => m + v * s, Y = (v) => H - m - v * s;
  let g = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="Helvetica,Arial,sans-serif">
<rect width="${W}" height="${H}" fill="#0B0B0C"/>
<text x="${m}" y="40" fill="#F2EFEA" font-size="20">Halley: what it said vs what happened (${day})</text>`;
  for (const v of [0, 0.25, 0.5, 0.75, 1]) g += `<line x1="${X(0)}" y1="${Y(v)}" x2="${X(1)}" y2="${Y(v)}" stroke="#2A2826"/><line x1="${X(v)}" y1="${Y(0)}" x2="${X(v)}" y2="${Y(1)}" stroke="#2A2826"/>
<text x="${X(v)}" y="${H - m + 24}" fill="#8A8680" font-size="13" text-anchor="middle">${v * 100}%</text><text x="${m - 10}" y="${Y(v) + 4}" fill="#8A8680" font-size="13" text-anchor="end">${v * 100}%</text>`;
  g += `<line x1="${X(0)}" y1="${Y(0)}" x2="${X(1)}" y2="${Y(1)}" stroke="#8A8680" stroke-dasharray="6 6"/>
<text x="${W / 2}" y="${H - 18}" fill="#8A8680" font-size="14" text-anchor="middle">Halley said (chance the level is touched)</text>
<text x="18" y="${H / 2}" fill="#8A8680" font-size="14" text-anchor="middle" transform="rotate(-90 18 ${H / 2})">Happened</text>`;
  series.forEach((sr, i) => {
    const max = Math.max(...sr.bins.map(b => b.n), 1);
    for (const b of sr.bins.filter(b => b.n)) {
      if (b.lo != null) g += `<line x1="${X(b.said)}" y1="${Y(b.lo)}" x2="${X(b.said)}" y2="${Y(b.hi)}" stroke="${sr.color}" stroke-opacity="0.6" stroke-width="2"/>`;
      g += `<circle cx="${X(b.said)}" cy="${Y(b.happened)}" r="${4 + 10 * Math.sqrt(b.n / max)}" fill="${sr.color}" fill-opacity="0.85"/>`;
    }
    g += `<circle cx="${m + 14}" cy="${74 + 24 * i}" r="7" fill="${sr.color}"/><text x="${m + 28}" y="${79 + 24 * i}" fill="#F2EFEA" font-size="14">${sr.name}</text>`;
  });
  return g + `\n<text x="${W - m}" y="${H - m - 10}" fill="#8A8680" font-size="12" text-anchor="end">on the dashed line = honest odds</text></svg>\n`;
}
mkdirSync("docs", { recursive: true });
writeFileSync("docs/calibration.svg", svg([
  { name: `Real positions, 24 h (${pos?.n ?? 0} forecasts)`, color: "#FF6A3D", bins: pos?.bins || [] },
  { name: `Price levels, 24 h and 7 d (${eng?.n ?? 0} forecasts)`, color: "#F2EFEA", bins: eng?.bins || [] },
]));

const md = `# Calibration report

Updated ${day} from [halley.live/api/quality](${BASE}/api/quality) and [halley.live/api/watch/ledger](${BASE}/api/watch/ledger) by \`ci/calibration.mjs\`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(${cm?.c ?? "n/a"} memo commits so far, ${cm?.n ?? "n/a"} forecasts${cm?.tx ? `, [latest](${explorer(cm.tx)})` : ""}). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
${binRows(pos?.bins)}

All of them: ${pos?.n ?? "n/a"} forecasts, Brier ${f3(pos?.brier)} against ${f3(pos?.refBrier)} for the reference (the base rate of each slice: it knows the answer's average, Halley does not). ${pos && pos.brier > pos.refBrier ? "Halley does not beat it yet; the gap is in the bins marked above." : "Halley beats it."}
${sep ? `Separation: positions Halley put at 30%+ were touched in ${pct(sep.groups?.[2]?.happened)} of cases, those under 5% in ${pct(sep.groups?.[0]?.happened, 2)}; AUC ${sep.auc?.toFixed(3)} on ${sep.n} positions.` : ""}

### Every number at 30% or more, with its commit

${t.n ?? 0} forecasts at 30%+. ${t.counted ?? 0} count: their odds were in a Solana memo before anything happened to the position
(median ${t.commit_lag_s != null ? Math.round(t.commit_lag_s / 60) : "n/a"} min after pricing, at most ${t.commit_lag_max_s != null ? Math.round(t.commit_lag_max_s / 60) : "n/a"}). ${t.early ?? 0} are left out because the trader acted in those minutes.
Of those that count, ${t.settled ?? 0} are settled. Halley said ${pct(t.said)} on average; the liquidation price was touched in
${t.settled ? pct(t.touched / t.settled) : "n/a"}. The venue liquidated ${t.liquidated ?? 0} after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](${BASE}/watch). To verify one: \`GET /api/commits/<commit_id>\`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
${binRows(eng?.bins)}

All of them: ${eng?.n ?? "n/a"} forecasts, Brier ${f3(eng?.brier)} against ${f3(eng?.refBrier)} for the reference. ${eng && eng.brier > eng.refBrier ? "Raw odds do not beat it; the recalibration below closes part of the gap." : ""}

## Recalibration, by declared rules

- Positions: ${rp?.on ? "on" : "off"}. ${rp?.rule ?? ""} So far: ${rp?.rounds ?? "n/a"} rounds, Brier ${f3(rp?.brierRaw)} raw, ${f3(rp?.brierCal)} recalibrated on checks it never saw.
- Price levels: ${re?.on ? "on" : "off"}${re?.mode ? ` (${re.mode})` : ""}. Brier ${f3(re?.brierAnchorRaw ?? re?.brierRaw)} raw, ${f3(re?.brierAnchor ?? re?.brierCal)} after.

The rules were written down before the data that decides them existed; the code that applies them is in \`server.ts\` (\`recalFit\`) and \`calib.ts\`.
`;
writeFileSync("CALIBRATION.md", md);
console.log("CALIBRATION.md and docs/calibration.svg written", { positions: pos?.n, levels: eng?.n, ledger: t.n });
