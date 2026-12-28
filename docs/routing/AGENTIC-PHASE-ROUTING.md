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
