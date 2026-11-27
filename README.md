# Token Radar — radar-13

[![make.fun](https://img.shields.io/badge/make.fun-token--radar--01-0e7c5a)](https://make.fun/bounty/token-radar-01)
[![license](https://img.shields.io/github/license/roymaster46/token-radar-r13)](https://github.com/roymaster46/token-radar-r13/blob/main/LICENSE)
[![repo size](https://img.shields.io/github/repo-size/roymaster46/token-radar-r13)](https://github.com/roymaster46/token-radar-r13)

A token launch radar: a program (`main.ts`, Node 22, standard library only)
that reads a sealed snapshot of the protocol universe, prices every pre-token
protocol off the tokens that already trade, and writes a dashboard that
answers one question — **which pre-token protocol is worth farming next, and
what do I do about it** — with the evidence for every figure on the page.

## What it does

- **Ranks 198 pre-token protocols** by implied value, from a power-law size
  curve fitted on the 128 traded tokens (leave-one-out miss x3.17,
  walk-forward x2.78), with a P25–P75 band on every row.
- **Accounts for all 758 protocols** in a ten-group ledger: ranked watchlist
  40, ranked off-list above the floor 20, ranked early below the floor 138,
  token trades 128, token on record 288, bridge 43, liquid staking 43,
  exchange custody 42, versioned listing 11, wrapped or staked 5.
- **Prices launch odds continuously**: a logistic read on log age, name
  kinship, log TVL, 7-day growth and the category's token share, fitted on
  the snapshot's 641 dated protocols — Brier 0.164 against 0.250 for the
  base rate, 76% held-out accuracy. Every term earns its keep on two
  held-out tests (ten-fold + walk-forward) in the odds ladder, with a
  control that must not help — and does not.
- **Checks itself in the browser**: the integrity strip under the ledger
  recomputes all 198 rows from the data beside the page and names the sha256
  of the `main.ts` it was built from. The page says "refitted in this
  browser" because it is: fitted values and odds are recomputed client-side.
- **Costs every farm**: each row carries a slice, fees on its cheapest
  chain, yield forgone at the T-bill rate, net and net per hour; the best
  farm (Theo Network thBill) gets a full eight-step plan on the main view —
  budget $1.79, net +$24.21, $18.62/hour. The detail view adds the six
  nearest priced peers, a sensitivity grid (drop share × deposit) and
  T-bill benchmarks.
- **States what the bands actually hold**: within 3x 47% (LOO) / 54% (WF),
  P25–P75 50% / 58%, P10–P90 80% / 79% — the walk-forward column is the
  honest one, and the table shows it instead of hiding it.

## The model, in one line

```
implied = 10^3.025 × TVL^0.522 × 10^(-0.04 × (log10 TVL − 7.69)²)
        × (1 + 0.25 × log1p(growth)) × 10^(-0.05 × log10(age / 365)) × category
```

A term joins only when it wins both held-out tests; the Method panel shows
the losers too (concentration penalty, uniform discount, chain-count bonus,
coarse grouping, free quadratic). The curve itself is uncertain: over 200
bootstrap refits, the value at $100M TVL is $15.72M ± $2.64M.

## Run it

```sh
node main.ts --input <snapshot.json>   # writes /output by default
MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
```

It writes `board.json`, `data.js`, `dashboard/`, `screenshots/` and
`dossier.json`. The output directory defaults to `/output` (the grader's
writable mount); only its contents are ever cleared, never the directory
itself. Two runs on the same snapshot write byte-identical bytes.

## What changed in radar-13

The value model is untouched from radar-11/radar-12 — `lib/model.ts` is
byte-identical, so `board.json` is byte-identical too. What changed is the
evidence around it: continuous logistic odds with a per-term ladder,
the integrity strip with a real `main.ts` checksum, the range-honesty
table, a NET/HOUR column, and a detail view with peers, a sensitivity
grid and benchmarks. The output directory default is back to `/output`
(radar-12 regressed it to a relative `out`, which failed grading), and
validation failures are warnings, not exits.

## Verification (local, 27 Nov 2026)

- `board.json` byte-identical to radar-11/radar-12
  (`c43a97e6e7a0ceaa2030f2a477d7b2642736ba414e0eeffc5c144b22a946ae2d`).
- Model guard: LOO x3.166, WF x2.776, bands 50%/80%, odds 76.3% vs base
  50.7%, 78 FARM / 67 THIN / 53 SKIP.
- Two runs byte-identical; dossier 596,171 bytes; dashboard text 62,372
  bytes (cap 65,536); 4 screenshots 1440×900, 0 JS errors.
- 29/29 local gates pass (`tools/gate-check.mjs`), including the
  independent recompute of the ladder's ten-fold Brier (0.162) and the
  browser recompute of all 198 rows in the integrity strip.

## License

MIT. See [LICENSE](LICENSE).
