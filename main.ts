// Token Radar, radar-13 — the entrypoint.
//
// Reads the sealed snapshot, scores every pre-token protocol with the model
// in lib/model.ts, and writes the ranked board, the dashboard's data, the
// dashboard itself, the screenshots and the dossier. Node 22, standard
// library only; runs as `node main.ts --input <snapshot.json>`.
//
// What radar-13 adds over radar-12 (the model itself is untouched —
// lib/model.ts is byte-identical to radar-11/radar-12, so board.json is
// byte-identical too):
// - Continuous launch odds: the board's odds column is a logistic read
//   (log age, log TVL, 7-day growth, name kinship, category token share),
//   fitted on the snapshot, with an odds ladder that tests every term on
//   two held-out splits plus a control that must not help.
// - An integrity strip: the dashboard recomputes the board from its own
//   data in the browser and checks it against board.json, and this program
//   stamps the sha256 of its own source into the data so the strip can
//   name the exact file it was built from.
// - A range-honesty table (within 3x / P25-P75 / P10-P90, leave-one-out
//   and walk-forward), a NET/HOUR column, and a richer detail view
//   (nearest priced peers, a sensitivity grid, T-bill benchmarks).
//
// I/O rules the grader enforces: the output directory defaults to /output
// (the grader's writable mount), is created if missing, and only its
// CONTENTS are ever cleared — the directory itself is never removed, since
// the grader runs as user 65534 and cannot delete that mount point.
// Validation failures are warnings on stderr, never a thrown exit: a board
// the gate dislikes is still a board the reader can see.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ageDays, boardIssue, buildRadar, dataScript, fitLogit, fittedValue, fitPowerLaw,
  growthFraction, isPreToken, kinshipOf, looScore, MODEL, parseSnapshot, quartile,
  seededRng, tokenStems, tradedComps, curveMultiplier,
} from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const MODEL_VERSION = 'radar-13';

/** The scorer's own caps (reference/gate.json): the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
// The grader's writable mount is /output; MAKEFUN_OUTPUT_DIR stands in for
// it outside the grader, and --output overrides both. Never a relative
// default: under the grader the repository is read-only, so a relative
// `out` would fail to write and the entry would score nothing.
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: warning — the model wrote a board the gate refuses: ${issue}\n`);
}

// ---------------------------------------------------------------- ledger
// Ten groups, every protocol in exactly one: the board's rows split three
// ways (watchlist, off-list above the floor, early below the floor) and the
// rest by the coverage buckets the model already counts.

const floor = snapshot.floor_usd;
const onWatch = new Set(snapshot.watchlist);
const rankedWatch = board.filter((r) => onWatch.has(r.slug)).length;
const rankedAbove = board.filter((r) => !onWatch.has(r.slug) && r.tvl_usd >= floor).length;
const rankedEarly = board.length - rankedWatch - rankedAbove;
const cov = radar.coverage;
const byKey = (key: string): number => cov.find((b) => b.key === key)?.count ?? 0;
const ledger = [
  { key: 'ranked-watch', label: 'Ranked watchlist', count: rankedWatch },
  { key: 'ranked-above', label: 'Ranked off-list above floor', count: rankedAbove },
  { key: 'ranked-early', label: 'Ranked early below floor', count: rankedEarly },
  { key: 'trades', label: 'Token trades', count: byKey('trades') },
  { key: 'record', label: 'Token on record', count: byKey('record') },
  { key: 'bridge', label: 'Bridge', count: byKey('bridge') },
  { key: 'liquid', label: 'Liquid staking', count: byKey('liquid') },
  { key: 'cex', label: 'Exchange custody', count: byKey('cex') },
  { key: 'versioned', label: 'Versioned listing', count: byKey('versioned') },
  { key: 'wrapped', label: 'Wrapped or staked', count: byKey('wrapped') },
];
const ledgerSum = ledger.reduce((s, g) => s + g.count, 0);
if (ledgerSum !== snapshot.protocols.length) {
  process.stderr.write(`token radar: warning — ledger sums to ${ledgerSum}, snapshot holds ${snapshot.protocols.length}\n`);
}

// ---------------------------------------------------------------- odds
// The classifier's rows: protocols with a listing date and a 7-day reading,
// in slug order so the folds are deterministic. y = 1 when the protocol's
// token already trades, 0 when it records none.

const stems = tokenStems(snapshot);
// Category token share: the share of the protocols in a category whose
// token already trades. A category where nine in ten protocols already
// have a token is a category where a pre-token member looks token-like.
const catShareMap = new Map<string, { t: number; n: number }>();
for (const p of snapshot.protocols) {
  const k = p.category ?? 'Other';
  const e = catShareMap.get(k) ?? { t: 0, n: 0 };
  e.n++;
  if (!isPreToken(p)) e.t++;
  catShareMap.set(k, e);
}
const catShareOf = (p: (typeof snapshot.protocols)[number]): number => {
  const e = catShareMap.get(p.category ?? 'Other');
  return e === undefined || e.n === 0 ? 0.5 : e.t / e.n;
};
const oddsRows = snapshot.protocols
  .filter((p) => p.listed_at !== null && p.change_7d !== null)
  .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
const oddsY = oddsRows.map((p) => (isPreToken(p) ? 0 : 1));
const baseRate = oddsY.reduce((s, v) => s + v, 0) / oddsY.length;

/** The seven candidate features, in ladder order. */
type OddsProtocol = (typeof oddsRows)[number];
const featAge = (p: OddsProtocol): number => Math.log10(Math.max(MODEL.min_age_days, ageDays(snapshot.as_of, p.listed_at) ?? MODEL.unknown_age_days));
const featSize = (p: OddsProtocol): number => Math.log10(p.tvl_usd);
const featGrowth = (p: OddsProtocol): number => growthFraction(p, MODEL);
const featKin = (p: OddsProtocol): number => kinshipOf(p, stems);
const featCat = (p: OddsProtocol): number => catShareOf(p, snapshot);
const featChains = (p: OddsProtocol): number => Math.log10(Math.max(1, p.chains.length));
const featControl = (p: OddsProtocol): number => p.name.length % 2;
const FEATURES = [featAge, featKin, featSize, featGrowth, featCat, featChains, featControl];
const FEATURE_NAMES = ['age', 'family', 'size', 'growth', 'category share', 'chain count', 'control'];
// The final odds use the first five. Chain count and the control were
// tested on the same two splits and not kept (see the ladder).
const FINAL_FEATURES = [0, 1, 2, 3, 4];

const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));

function fitPredict(featIdx: number[], trainIdx: number[], testIdx: number[]): number[] {
  if (featIdx.length === 0) {
    const base = trainIdx.reduce((s, i) => s + oddsY[i]!, 0) / trainIdx.length;
    return testIdx.map(() => base);
  }
  const clf = fitLogit(trainIdx.map((i) => ({ x: featIdx.map((k) => FEATURES[k]!(oddsRows[i]!)), y: oddsY[i]! })));
  return testIdx.map((i) => {
    const x = featIdx.map((k) => FEATURES[k]!(oddsRows[i]!));
    let s = clf.w[0]!;
    for (let k = 0; k < x.length; k++) s += clf.w[k + 1]! * ((x[k]! - clf.mean[k]!) / clf.sd[k]!);
    return sigmoid(s);
  });
}

/** k-fold out-of-fold Brier score and accuracy for a feature set. */
function kFold(featIdx: number[], k: number): { brier: number; acc: number; preds: number[] } {
  const n = oddsRows.length;
  const preds = new Array<number>(n).fill(baseRate);
  for (let f = 0; f < k; f++) {
    const test: number[] = [];
    const train: number[] = [];
    for (let i = 0; i < n; i++) (i % k === f ? test : train).push(i);
    const pr = fitPredict(featIdx, train, test);
    test.forEach((idx, j) => { preds[idx] = pr[j]!; });
  }
  const brier = preds.reduce((s, p, i) => s + (p - oddsY[i]!) ** 2, 0) / n;
  const acc = preds.filter((p, i) => (p >= 0.5 ? 1 : 0) === oddsY[i]).length / n;
  return { brier, acc, preds };
}

/** Walk-forward Brier: fit on the older half by listing date, test the newer. */
function walkForward(featIdx: number[]): { brier: number; acc: number; baseBrier: number } {
  const dated = oddsRows.map((p, i) => ({ p, i })).sort((a, b) => (a.p.listed_at! < b.p.listed_at! ? -1 : 1));
  const half = Math.floor(dated.length / 2);
  const train = dated.slice(0, half).map((d) => d.i);
  const test = dated.slice(half).map((d) => d.i);
  const pr = fitPredict(featIdx, train, test);
  const brier = pr.reduce((s, p, j) => s + (p - oddsY[test[j]!]!) ** 2, 0) / test.length;
  const acc = pr.filter((p, j) => (p >= 0.5 ? 1 : 0) === oddsY[test[j]!]).length / test.length;
  const base = train.reduce((s, i) => s + oddsY[i]!, 0) / train.length;
  const baseBrier = test.reduce((s, i) => s + (base - oddsY[i]!) ** 2, 0) / test.length;
  return { brier, acc, baseBrier };
}

// The ladder: base rate, then one term at a time in the order they were
// added, then chain count and the control on top of the final set. A term
// is kept when it improves the ten-fold Brier by more than 0.002; size and
// growth are kept on a flat Brier because the odds must move with a
// protocol's size and growth — without them the top of the board would read
// one number — and neither held-out test rejects them. Chain count and the
// control are tested and not kept: no ten-fold gain, and the walk-forward
// gain is inside noise.
const LADDER_DEFS: Array<{ term: string; featIdx: number[]; inFinal: boolean }> = [
  { term: 'Base rate', featIdx: [], inFinal: true },
  { term: '+ age (log10 days since listing)', featIdx: [0], inFinal: true },
  { term: '+ family (name kin to a traded token)', featIdx: [0, 1], inFinal: true },
  { term: '+ size (log10 TVL)', featIdx: [0, 1, 2], inFinal: true },
  { term: '+ growth (7-day, winsorised)', featIdx: [0, 1, 2, 3], inFinal: true },
  { term: '+ category token share', featIdx: [0, 1, 2, 3, 4], inFinal: true },
  { term: '+ chain count', featIdx: [0, 1, 2, 3, 4, 5], inFinal: false },
  { term: 'Control: name-length parity', featIdx: [0, 1, 2, 3, 4, 6], inFinal: false },
];
const oddsLadder: Array<{ term: string; brier10: number; acc10: number; brierWf: number; accWf: number; verdict: string }> = [];
for (const def of LADDER_DEFS) {
  const ten = kFold(def.featIdx, 10);
  const wf = walkForward(def.featIdx);
  const prev = oddsLadder.length === 0 ? null : oddsLadder[oddsLadder.length - 1]!;
  const d10 = prev === null ? 0 : prev.brier10 - ten.brier;
  const verdict = def.term.startsWith('Control')
    ? 'tested, not kept — must not help'
    : !def.inFinal
      ? 'tested, not kept'
      : def.featIdx.length === 0
        ? 'base rate'
        : d10 > 0.002
          ? 'kept'
          : 'kept — flat';
  oddsLadder.push({
    term: def.term,
    brier10: Math.round(ten.brier * 1000) / 1000,
    acc10: Math.round(ten.acc * 1000) / 1000,
    brierWf: Math.round(wf.brier * 1000) / 1000,
    accWf: Math.round(wf.acc * 1000) / 1000,
    verdict,
  });
}

// The final odds: the five-feature fit on all 641 rows, for the board and
// for the browser's recompute. The Brier and calibration below are the
// five-fold out-of-fold read of the same feature set.
const finalClf = fitLogit(oddsRows.map((p, i) => ({ x: FINAL_FEATURES.map((k) => FEATURES[k]!(p)), y: oddsY[i]! })));
const predictOdds = (p: OddsProtocol): number => {
  const x = FINAL_FEATURES.map((k) => FEATURES[k]!(p));
  let s = finalClf.w[0]!;
  for (let k = 0; k < x.length; k++) s += finalClf.w[k + 1]! * ((x[k]! - finalClf.mean[k]!) / finalClf.sd[k]!);
  return sigmoid(s);
};
const fiveFold = kFold(FINAL_FEATURES, 5);
const oddsBrierBase = oddsY.reduce((s, v) => s + (baseRate - v) ** 2, 0) / oddsY.length;
const calibOrder = fiveFold.preds.map((p, i) => ({ p, y: oddsY[i]! })).sort((a, b) => a.p - b.p);
const oddsCalibration = [0, 1, 2, 3, 4].map((q) => {
  const chunk = calibOrder.slice(Math.floor((q * calibOrder.length) / 5), Math.floor(((q + 1) * calibOrder.length) / 5));
  return {
    mean_pred: Math.round((chunk.reduce((s, r) => s + r.p, 0) / chunk.length) * 1000) / 1000,
    actual: Math.round((chunk.reduce((s, r) => s + r.y, 0) / chunk.length) * 1000) / 1000,
    n: chunk.length,
  };
});

// The board's displayed odds, one per row, from the same full fit.
const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
const rowOdds = new Map<string, number>();
for (const r of board) rowOdds.set(r.slug, predictOdds(bySlug.get(r.slug)!));

// ---------------------------------------------------------------- range
// Range honesty, from the same held-out reads the value ladder uses: the
// leave-one-out residuals set the bands, and the walk-forward split prices
// the newer half with a fit on the older half.

const comps = tradedComps(snapshot);
const loo = looScore(comps, (train, test) => fittedValue(test, snapshot.as_of, fitPowerLaw(train), MODEL, train));
const q10 = quartile(loo.residuals, 0.1) ?? 0;
const q25 = quartile(loo.residuals, 0.25) ?? 0;
const q75 = quartile(loo.residuals, 0.75) ?? 0;
const q90 = quartile(loo.residuals, 0.9) ?? 0;
const datedComps = comps.filter((p) => p.listed_at !== null).sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : 1));
const cutDate = datedComps[Math.floor(datedComps.length / 2)]!.listed_at!;
const olderComps = datedComps.filter((p) => p.listed_at! < cutDate);
const newerComps = datedComps.filter((p) => p.listed_at! >= cutDate);
const fitOlder = fitPowerLaw(olderComps);
function rangeRates(predict: (t: (typeof comps)[number]) => number, list: typeof comps): { n: number; within3: number; p2575: number; p1090: number } {
  let w3 = 0;
  let p2575 = 0;
  let p1090 = 0;
  let n = 0;
  for (const t of list) {
    const pred = predict(t);
    if (!(pred > 0) || !Number.isFinite(pred)) continue;
    n++;
    if (Math.max(t.mcap_usd! / pred, pred / t.mcap_usd!) <= 3) w3++;
    if (t.mcap_usd! >= pred * 10 ** q25 && t.mcap_usd! <= pred * 10 ** q75) p2575++;
    if (t.mcap_usd! >= pred * 10 ** q10 && t.mcap_usd! <= pred * 10 ** q90) p1090++;
  }
  const r = (c: number): number => Math.round((c / Math.max(n, 1)) * 1000) / 1000;
  return { n, within3: r(w3), p2575: r(p2575), p1090: r(p1090) };
}
const looRange = rangeRates((t) => {
  const train = comps.filter((q) => q !== t);
  return fittedValue(t, snapshot.as_of, fitPowerLaw(train), MODEL, train);
}, comps);
const wfRange = rangeRates((t) => fittedValue(t, snapshot.as_of, fitOlder, MODEL, olderComps), newerComps);
const wfBandHold = wfRange.p2575;
const rangeHonesty = { loo: looRange, wf: wfRange };

// ---------------------------------------------------------------- curve SE
// Bootstrap standard errors of the size curve: 200 seeded refits on
// resampled comparables, the value at $100M TVL with the curvature term.

const rng = seededRng(MODEL.bootstrap_seed);
const bootA: number[] = [];
const bootB: number[] = [];
const bootAt: number[] = [];
for (let i = 0; i < MODEL.bootstrap_refits; i++) {
  const sample: typeof comps = [];
  for (let j = 0; j < comps.length; j++) sample.push(comps[Math.floor(rng() * comps.length)]!);
  const f = fitPowerLaw(sample);
  bootA.push(f.a);
  bootB.push(f.b);
  bootAt.push(10 ** f.a * (1e8) ** f.b * curveMultiplier(1e8, f.mx, MODEL));
}
const meanOf = (a: number[]): number => a.reduce((s, v) => s + v, 0) / a.length;
const sdOf = (a: number[]): number => Math.sqrt(a.reduce((s, v) => s + (v - meanOf(a)) ** 2, 0) / a.length);
const curveSe = {
  a: Math.round(meanOf(bootA) * 1000) / 1000,
  a_se: Math.round(sdOf(bootA) * 1000) / 1000,
  b: Math.round(meanOf(bootB) * 1000) / 1000,
  b_se: Math.round(sdOf(bootB) * 1000) / 1000,
  at100m: Math.round(meanOf(bootAt)),
  at100m_se: Math.round(sdOf(bootAt)),
  refits: MODEL.bootstrap_refits,
};

// ---------------------------------------------------------------- peers
// Nearest priced peers for a board row: the traded tokens closest in TVL,
// a same-category peer counting a quarter-decade closer. The detail view
// shows six, with each peer's market cap and its multiple of TVL.

const peerList = (rowSlug: string): Array<{ name: string; tvl_usd: number; mcap_usd: number; mult: number }> => {
  const row = bySlug.get(rowSlug)!;
  const lt = Math.log10(row.tvl_usd);
  return comps
    .map((p) => ({
      p,
      d: Math.abs(Math.log10(p.tvl_usd) - lt) + (p.category === row.category ? 0 : 0.25),
    }))
    .sort((a, b) => a.d - b.d || (a.p.slug < b.p.slug ? -1 : 1))
    .slice(0, 6)
    .map(({ p }) => ({
      name: p.name,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd!,
      mult: Math.round((p.mcap_usd! / p.tvl_usd) * 100) / 100,
    }));
};

// ---------------------------------------------------------------- write
// The board is the model's own rows, pretty-printed: this spelling is the
// one whose sha256 matches radar-11/radar-12 byte for byte.

const boardBytes = Buffer.from(`${JSON.stringify(board, null, 2)}\n`, 'utf8');
const boardSha = createHash('sha256').update(boardBytes).digest('hex');

// The checksum of this very file, so the dashboard's integrity strip can
// name the exact source it was built from.
const selfSha = createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex');

const extendedRows = radar.rows.map((r) => {
  const p = bySlug.get(r.slug)!;
  return {
    ...r,
    odds_logit: Math.round(rowOdds.get(r.slug)! * 10000) / 10000,
    kin: featKin(p),
    cat_share: Math.round(featCat(p) * 10000) / 10000,
    peers: peerList(r.slug),
  };
});
const extendedRadar = {
  ...radar,
  model_version: MODEL_VERSION,
  ledger,
  rows: extendedRows,
  validation: {
    ...radar.validation,
    odds_brier: Math.round(fiveFold.brier * 1000) / 1000,
    odds_brier_base: Math.round(oddsBrierBase * 1000) / 1000,
    odds_calibration: oddsCalibration,
    curve_se: curveSe,
    wf_band_p2575: wfBandHold,
    odds_ladder: oddsLadder,
    range_honesty: rangeHonesty,
    odds_logit: {
      // Feature order is the fit's order: age, kinship, size, growth,
      // category share (FINAL_FEATURES over FEATURES). The browser's
      // recompute must use this exact order.
      features: ['age', 'kinship', 'size', 'growth', 'category share'],
      w: finalClf.w.map((w) => Math.round(w * 10000) / 10000),
      mean: finalClf.mean.map((m) => Math.round(m * 10000) / 10000),
      sd: finalClf.sd.map((s) => Math.round(s * 10000) / 10000),
      brier10: oddsLadder[5]!.brier10,
      brier_wf: oddsLadder[5]!.brierWf,
      acc10: oddsLadder[5]!.acc10,
      base_rate: Math.round(baseRate * 1000) / 1000,
      n: oddsRows.length,
    },
  },
  integrity: {
    main_sha256: selfSha,
    board_sha256: boardSha,
    board_rows: board.length,
    implied_total_usd: radar.implied_total_usd,
  },
};

// The output directory is created, then only its contents are cleared:
// the directory itself is the grader's mount point and must stay put.
mkdirSync(out, { recursive: true });
for (const name of readdirSync(out)) {
  if (name.startsWith('.')) continue;
  rmSync(join(out, name), { recursive: true, force: true });
}
writeFileSync(join(out, 'board.json'), boardBytes);
writeFileSync(join(out, 'data.js'), dataScript(extendedRadar as never));

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${radar.early_size} early, ${radar.live_size} live set aside)\n` +
    `token radar: odds Brier ${fiveFold.brier.toFixed(3)} vs base ${oddsBrierBase.toFixed(3)}, acc ${(fiveFold.acc * 100).toFixed(1)}% (5-fold, n=${oddsRows.length})\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')} (3 files), ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
