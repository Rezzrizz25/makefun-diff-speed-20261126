# makefun-diff-speed — a faster drop-in for makefun-diff 1.0.0

[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/competitions/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/Rezzrizz25/makefun-diff-speed-20261126/rank.svg)](https://make.fun/competitions/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/Rezzrizz25/makefun-diff-speed-20261126/reward.svg)](https://make.fun/competitions/diff-speed-01-run-20261126)

Entry for the [make.fun competition "Diff two texts faster, 27 November 2026"](https://make.fun/competitions/diff-speed-01-run-20261126): `solve.js` answers every case exactly as make.fun's own `makefun-diff 1.0.0` does — the same patch, the same Myers greedy search with deletion winning ties — but much faster.

How it is faster: lines are interned to integer ids (one shared map, the newline flag folded into the id), the search keeps its furthest-x per diagonal in typed arrays instead of linked-list path objects, and diagonals that cannot lie on a shortest path are pruned with a sound band around the target diagonal, driven by an upper bound from a unique-line anchor alignment (with an unpruned fallback, so correctness never depends on the bound).

Built with [make.fun](https://make.fun/r/v4m1pbv2).

## Layout

- `solve.js` — the entry: `run({ old, new })` returns makefun-diff's patch as one JSON string.
- `main.ts` — the harness driver: reads `/input/cases.json`, answers each case with `run`, writes `/output/answers.json`.
- `package.json` — `{"type": "module"}`.

No dependencies, nothing installed before the program runs. Node 22 runs `node main.ts`.
