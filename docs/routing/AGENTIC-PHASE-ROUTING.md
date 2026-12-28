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
- On new adaptive packs, phase awareness and catalog costs are enabled when unset; explicit false is respected. Cached semantic decisions remain phase-, configuration-, weight-, and adapter-evidence-scoped (coarse semantic/operational/score buckets invalidate on material evidence changes).
- Local scoring uses semantic evaluator evidence when present, neutral quality otherwise. Operational telemetry is distinct. Evaluators may optionally pass the inferred phase to setSemanticQuality; phase scores are bounded and process-local. No HTTP outcome is converted into task quality.
- Comparable observed cost is the median whole-request cost from at least five recent positive-cost successful calls with similar input size on the same connection, excluding truncated and retried calls. The adaptive scorer uses uncached input/output catalog estimates when observed cost is unsuitable. Output length is estimated from comparable history or a bounded heuristic. Known estimates share USD/request units; unknown prices receive a neutral local score without presenting an imputed price as a real tariff. Cache affinity is a locality signal, not a measured hit fraction. Subscription marginal cost is not inferred. Budget gates retain their existing estimates and policies.
- An elevated-risk fallback prefers available ordinary strategic/advanced roles; decision-only restrictions still apply. Economy is a near-tie preference for routine fallback. Jev remains the accepted semantic selector.
- Test decision forwards the active pack and custom weights. Static comparisons show local scores for the three packs, task risk and ordinary fallback order without pretending to know live accounts, latency or cache state. Candidates without catalog pricing are labelled price unknown instead of quoting the median fallback.

Calibrate weights and confidence against labelled tasks before using the presets in production. Do not treat estimated or reported per-request cost as an invoice or semantic success. Full task-level cost-per-success requires an evaluator or client feedback that associates an actual task outcome with usage; the gateway does not manufacture such data.

## Native Jev multi-question routing

Under Decision router / Advanced settings, select **Decision method**:

- **Choice (existing)**: preserves the semantic selection and legacy acceptance policy. Native TypeSafe distributions must be complete, normalized and consistent with the returned winner.
- **Multi-question (compare only)**: adds independent typed questions to the same native request when the existing menu has at most 12 candidates. Preserves the original Choice and state, uses the legacy instructions and fallback policy (no adaptive quality-cost hint or fallback-pool change), and records whether the local weighted policy agrees, differs or abstains. It is not a guarantee of bit-for-bit identical upstream answers.
- **Multi-question (Jev priority)** (stored as `multi` for compatibility): sends a bounded structured state with the current human task and optional local phase/context hints. Evaluates intent, complexity, risk, advanced reasoning, and per-model adequacy and task fit in one request. A role-diverse shortlist contains at most 12 eligible model IDs; existing hard policy checks and account selection remain in place.

Jev's original Choice is authoritative whenever it passes the configured confidence policy, native distribution validation and existing eligibility checks. In all three methods Rules selects an eligible account for that model. The weighted calculation is advisory: the configured weights and local quality/cost evidence inform the native Choice and ordinary fallback, but a missing assessment, a rejected advisory candidate or a close weighted score cannot replace or veto an accepted Choice. A Decision only model requires an accepted native Choice; local scoring never authorizes one. Comparison abstentions are recorded separately from actual decision rejection. Decision-owned ordering applies to native System One choices even when the old preserve-order toggle is off; hard compatibility, budget, quota, account policy and provider-native continuation safety remain authoritative.

Semantic risk can de-escalate a prior elevated local task only on an observed transition to testing or routine work with matching intent and strong low-risk evidence. A coarse quality/reliability/score signature participates in weighted decision cache identity. Local phase inference is still heuristic and does not inspect tool result text or transmit internal account identities.

Use Test decision to compare raw Choice, weighted result, inferred risk, model scores and decider usage. The Control Center counts fresh agreement, disagreement, abstention and returned input/output tokens without double-counting cache reuse. Static previews cannot see live account/cache telemetry. Neither disagreement nor HTTP success is a verified task outcome.

Use Candidate limit 6 for a six-model combo. Evaluate representative English and Spanish tasks with known acceptable models and verified results before enabling multi-question mode in production. The native API contract is documented at https://docs.typesafe.ai/api/system-one and https://docs.typesafe.ai/primitives/score. Real provider invoices, subscription opportunity cost, request-time cache hit counts and end-to-end task-level cost per verified success still require additional client/billing/evaluator evidence. Do not interpret catalog estimates as invoices. Full Node/Bun CI and live calibration are required before production use.
