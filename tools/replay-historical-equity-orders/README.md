# Replay historical equity orders (research candidate)

Replay timestamped equity signal orders on independently supplied historical exchange sessions, with explicit simulated cash, spread and commission. Uses QSTrader's existing simulated broker and order model; never calls a broker, places an order, accesses credentials, or generates a strategy.

## Pinned upstream

QSTrader 0.3.0, MIT, [commit 4c59e1584e83fcc2be644b820f827c0dd1b45c02](https://github.com/mhallsmoore/qstrader/tree/4c59e1584e83fcc2be644b820f827c0dd1b45c02). The source manifest is the exact 84 public Git blobs obtained for the isolated validation. Preserve the upstream licence when distributing upstream code. The adapter is original code in this Apache-2.0 repository. No upstream code is copied here.

## Run the tested candidate

Use a verified copy of the pinned upstream source (with its package importable via PYTHONPATH), and an isolated Python 3.13 environment with the dependencies below. The source manifest records the Git blob identities of the files validated. The dependency versions describe the tested environment, not a complete transitive wheel lock. No network is needed for a run.

```sh
python3 test_guarded_backtest.py
python3 guarded_backtest.py < synthetic-fixture.json
```

Tested with Python 3.13.18, numpy 2.3.5, pandas 2.2.3, pytz 2025.2, matplotlib 3.10.9, seaborn 0.13.2, click 8.5.0. Twelve regression tests passed. The synthetic replay ends at 10167.01 after fees and spread; the full synthetic input and execution receipt are kept here. An additional actual historical-data replay matched an independent expected ledger; licensed market data and account identifiers are deliberately not included in this public repository.

## Boundaries

One long-only equity, complete ordered daily sessions, a separately supplied session calendar and precomputed point-in-time signal timestamps. Fill only at the next supplied open, reconcile each fill against the upstream broker, reject inadequate cash and short positions, and value open holdings at the supplied close. Data sourcing and calendar completeness remain caller responsibilities; matching two supplied arrays cannot prove their independent truth. No options, splits, dividends, partial fills, liquidity/capacity model, margin or performance claim. The adapter addresses the upstream pre-first-price, weekday clock, UTC market hour, negative cash and rounded fee issues for this bounded contract.

This branch is a source candidate, not an active tool descriptor, release or installed runtime. Register only after a declared and pinned Python environment, the Workshop checks, native execution and end-to-end read-only workflow pass. Do not route through a local AI worker.
