---
title: "Phase-aware decision routing"
description: "Configure agentic routing phases, economic model preferences, adaptive confidence, and decision analytics."
---

# Phase-aware decision routing

Opt in under Smart Routing / Decision model. The existing decision router, eligibility checks, account selection, fallback and provider caches remain in place.

- **Reevaluate on agentic task phase changes:** infer a bounded local phase from the human task and recognized tool-call metadata, with no tool output or assistant text transmitted. An unknown or mixed operation is not asserted to be routine. Cache identity includes the phase and transition boundary, retaining absolute TTL, conversation scope, configuration and candidate invalidation. This is heuristic, not a workflow orchestrator; one model still serves each request.
- **Include catalog costs:** appends available catalog price/rank to operator descriptions. Catalog prices may not represent subscriptions, cache discounts or actual invoices.
- **Economy model role:** choose Economy directly in Model descriptions (one model at a time). The decider receives a preference when eligible. Ordinary fallback prefers that model only if it remains eligible and is not decision-only; other ordinary models remain available.
- **Strategic model role:** choose Strategic directly in Model descriptions (one model at a time). This is a semantic preference, never a way to bypass eligibility. Standard models retain their own descriptions and decision-only setting. Selecting Economy enables ordinary fallback for that model. Connection, confidence, cache, candidate limit and other tuning options remain under Advanced settings.
- **Adaptive confidence:** both floor and margin are required. A decision below the normal threshold must meet the floor and have a valid complete distribution with the chosen model ahead of the runner-up by the specified margin. Start with the existing fixed policy; calibrate from labelled scenarios before enabling.
- The task-only complexity hint is opt-in. Context length still determines eligibility, and tool-use retains a cheap-tier floor. Context-exclusion logs include estimated tokens and registry limits. No context limit is overridden.
- The simulator shares the acceptance policy, cost descriptions, and phase hints; static eligibility is not a guarantee of live availability. Process-local analytics track rejected model IDs and phases, and opt-in logs include bounded probabilities.

Example for the six-model programming combo: set economy model to `deepseek-v4.1-flash-high` and strategic model to `gpt-6.3-astra-high`, enable phase-aware routing and catalog costs, retain candidate limit 6 and a short decision TTL. Reserve specialist models with decision-only if automatic fallback is undesirable. Leave at least one ordinary eligible model; a sole fallback creates a single point of failure. Review actual decisions, not forced traffic percentages.

Validation: use fresh conversations for planning, implementation, testing, and mixed-tool calls; repeat within one task and check phase transitions, cache reuse and re-evaluation. Compare context estimates with provider limits before attempting to alter registry metadata. Run the existing combo decision tests and the phase policy tests under Node and Bun. No deployment or runtime settings are changed by the code alone.

## Codex Astra context

The audited registry uses `ASTRA_CODEX_DEFAULT_CONTEXT = 272_000` and `ASTRA_CODEX_MAX_CONTEXT = 872_000` (`open-sse/config/gpt62Models.ts`), with a conservative default on the Codex registry entry. The larger advertised maximum does not prove that a particular account supports it. Inspect the new context-exclusion diagnostics and use the existing per-model context override only when the actual account/window has been verified; this PR intentionally does not raise the default. Decision analytics in the combo control center show rejected preferred models and inferred phases, with the existing process-local counter semantics.

## Quality–Cost profiles and editable coding weights

Select Agentic Coding (Custom) or one of the Quality–Cost packs to opt into quality/cost hints and risk-sensitive ordinary fallback. Edit percentages in Advanced: Scoring Weights. The dashboard starts from the actual selected pack; edits redistribute other factors to total 100% and preserve the custom coding profile. These are scoring weights, not model traffic quotas.

- Economy and Strategic remain single preferences. Advanced, Large-scale, Specialist and Research can be assigned to multiple models in Model descriptions. They describe specialization and do not grant eligibility.
- On new adaptive packs, phase awareness and catalog costs are enabled when unset; explicit false is respected. Cached semantic decisions remain phase-, configuration-, and weight-scoped.
- Local scoring uses semantic evaluator evidence when present, neutral quality otherwise. Operational telemetry is distinct. Evaluators may optionally pass the inferred phase to setSemanticQuality; phase scores are bounded and process-local. No HTTP outcome is converted into task quality.
- Comparable observed cost is a median scaled from at least five positive-cost successful recent calls with similar input size on the same connection, excluding truncated and retried calls. Unknown or zero subscription marginal cost is not inferred. Use observed cost in the local scoring comparison only when every candidate has comparable history; otherwise retain catalog scoring. Cache affinity is a locality signal, not a measured cache-hit fraction. Budget gates retain the existing estimates and policies.
- An elevated-risk fallback prefers available ordinary strategic/advanced roles; decision-only restrictions still apply. Economy is a near-tie preference for routine fallback. Jev remains the accepted semantic selector.
- Test decision forwards the active pack and custom weights. Static comparisons show local scores for the three packs, task risk and ordinary fallback order without pretending to know live accounts, latency or cache state.

Calibrate weights and confidence against labelled tasks before using the presets in production. Do not treat estimated or reported per-request cost as an invoice or semantic success. Full task-level cost-per-success requires an evaluator or client feedback that associates an actual task outcome with usage; the gateway does not manufacture such data.
