# Jev benchmark protocol

## Local selector microbenchmark (offline)

Run `npm run bench:jev-menu` on a checkout with dependencies. To compare with the
previous implementation, export the audited baseline and pass its absolute path:

```sh
git show 67c063ff77aa84fd4aee016d8ca98b8d0abdfe4a:open-sse/services/decision/candidateMenu.ts > /tmp/jev-baseline.ts
npm run bench:jev-menu -- --baseline /tmp/jev-baseline.ts
```

Four deterministic pools (8, 50, 120, 200 models; 2 or 4 candidate routes per model),
warmup, 21 alternating batches of 1,500 operations per implementation per pool.
The JSON percentiles are of batch-average microseconds per operation, not individual
request percentiles. The script asserts membership, uniqueness, capacity and role
representation. It performs no network I/O and incurs no inference charges.
Timings vary by runtime, machine and load; the new diversity policy can change
which eligible models survive a cap. Do not use microbenchmark timings as a
production latency SLA or an end-to-end quality claim.

## Router integration (required before release)

Run the full typecheck, lint, build and existing unit/integration suites. Exercise
the same fixture on baseline and candidate: add/remove/re-add models, nested
combos, duplicate provider routes, exhausted quota, preferred/normal/reserve/excluded
accounts, decision-only and global fallback, missing metadata, model failure,
cancellation and concurrent agents. Assert zero dispatches outside the authorized
inventory and zero protection bypass. Measure decider/auxiliary latency, end-to-end
latency, queueing, retries, fallback, CPU, memory and event-loop lag separately.
Use warm and cold runs and publish runtime, hardware, fixture, commit IDs and raw
results. Do not treat HTTP success as proof of a completed streaming answer.

## Provider-backed quality and cost (explicitly budgeted)

Use a fixed, redacted task corpus with labeled capabilities and objective checks
(tests for coding, evidence checks for research, rubric for architecture). Compare
the same provider inventory, account availability, limits, weights and runtime.
Use paired repeated trials, randomize execution order, report failures and uncertainty,
and keep actual billed costs separate from catalog estimates or subscription usage.
Collect end-to-end p50/p95/p99, task pass rate, cost per successful task, model
distribution by task, auxiliary usefulness and recovery behavior. Compare costs
at equivalent quality; do not force traffic percentages or use the cheapest
model when it fails the task. Live trials must be explicitly authorized and
bounded by request/token/cost budgets; no live trials run in the offline script.

The integral benchmark is complete only when all three layers have evidence.
