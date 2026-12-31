import { NextResponse } from "next/server";
import { getPricingForModel } from "@/lib/db/settings";
import { getCombos } from "@/lib/db/combos";
import { ComboResolutionLimitError, resolveComboTargets } from "@omniroute/open-sse/services/combo/comboStructure.ts";

const MAX_PREVIEW_VISITED_STEPS = 2000;
import { buildDecisionPreview } from "@/lib/combos/decisionPreview";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { decisionPreviewSchema } from "@/shared/validation/schemas";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";

/**
 * POST /api/combos/decision-preview
 *
 * Generated decision-menu descriptions for the combo builder; with `prompt`, also one live
 * decision with the unsaved settings (behind COMBO_DECISION_ROUTER_ENABLED; it may bill the
 * decider). Management auth only.
 */
export async function POST(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      {
        error: {
          message: "Invalid request",
          details: [{ field: "body", message: "Invalid JSON body" }],
        },
      },
      { status: 400 }
    );
  }

  const validation = validateBody(decisionPreviewSchema, rawBody);
  if (isValidationFailure(validation)) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  try {
    const { root, ...input } = validation.data;
    if (root) {
      // Resolve using the live inventory resolver, substituting the unsaved
      // root only in this request. No settings or stored combos are mutated.
      const draft = { name: root.name, models: root.steps, strategy: "auto" };
      const hasReferences = root.steps.some((step) =>
        typeof step === "string" ? !step.includes("/") : step.kind === "combo-ref");
      const combos = hasReferences ? await getCombos() : [];
      const catalog = [...combos.filter((combo) => combo.name !== draft.name), draft];
      const models = [...new Set(resolveComboTargets(draft, catalog, undefined, undefined, MAX_PREVIEW_VISITED_STEPS)
        .map((target) => target.modelStr))];
      if (models.length > 200) return NextResponse.json({
        error: { message: "Resolved preview exceeds 200 distinct model routes" },
      }, { status: 400 });
      input.models = models;
    }
    const result = await buildDecisionPreview(input, {
      getPricing: getPricingForModel,
    });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof ComboResolutionLimitError) {
      return NextResponse.json({ error: { message: error.message } }, { status: 400 });
    }
    return NextResponse.json({ error: sanitizeErrorMessage(error) }, { status: 500 });
  }
}
