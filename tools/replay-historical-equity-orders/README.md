# Replay historical equity orders

Run a single-equity long-only historical simulation on supplied exact completed exchange sessions and hypothetical signal orders. The original adapter calls the actual QSTrader simulated broker, not a replacement simulator. This tool never reads credentials, makes network requests, places real or paper orders, creates live signals or stores private data.

## Upstream and runtime

`upstream/` is the unchanged pinned QSTrader source at [4c59e1584e83fcc2be644b820f827c0dd1b45c02](https://github.com/mhallsmoore/qstrader/tree/4c59e1584e83fcc2be644b820f827c0dd1b45c02), including its MIT licence. `source-manifest.json` identifies the exact 84 upstream Git blobs. `run.py` checks the manifest identity, every Git blob, coverage and the pinned Python dependency versions before importing the source. The core simulated-broker path uses six declared packages; optional plotting and unrelated QSTrader examples are not invoked.

Prepare the existing Workshop hash-pinned test environment with `node test-helpers/python-environment.mjs setup historical-equity-replay` from the repository root. The matching tool environment is CPython 3.13 and the versions in `python-environment.json`. No dependency install occurs during a tool invocation. Use the same verified environment for the admitted computer program. Native deployment is separate from source packaging.

## Verification

`run.py` accepts one JSON request on stdin and returns its result in the final JSON line. The tool card includes a real synthetic sample with two next-session fills and expected ending equity of 10167.01. A missing or wrong dependency, unexpected upstream file, or malformed input refuses execution. Calendar/data correspondence, hypothetical cash, position and fee reconciliation are checked. The caller remains responsible for true historical point-in-time input, including an independently sourced calendar, complete price coverage and corporate-action treatment.

Run the existing regression suite in the pinned environment and the Workshop tool-row, process-selector, kit and catalogue checks before release. Scope: supplied single-equity long-only signals, explicit spread and costs, next-session open hypothetical full fills. No options, shorting, leverage, settlement, corporate-action handling, partial fills, actual liquidity model or evidence of profitability.
