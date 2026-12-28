/** Deterministic composition of independent Jev judgments with existing score factors. */
import { calculateScore, normalizeScoringWeights, type ScoringWeights } from "../autoCombo/scoring.ts";
import type { DecisionChoiceResult, DecisionChoiceSuccess } from "./types.ts";
import type { DecisionRoutingConfig } from "./schema.ts";
import type { AdaptiveSignals, TaskRisk } from "./adaptiveRouting.ts";
import { MAX_ASSESSED_MODELS } from "./jevAssessment.ts";
import { decisionRejectionReason, validatedDecisionProbabilities } from "./policy.ts";

export function decisionMethod(config: DecisionRoutingConfig): "choice"|"shadow"|"multi" {
  return config.decider === "systemone" ? config.decisionMethod ?? "choice" : "choice";
}

/** Smart shortlist: retain eligible role diversity, then fill by existing score. */
export function assessedMenu(signals: readonly AdaptiveSignals[], config: DecisionRoutingConfig): string[] {
  const limit=Math.min(MAX_ASSESSED_MODELS,config.maxCandidates??MAX_ASSESSED_MODELS);
  const sorted=[...signals].filter(s=>s.candidate.circuitBreakerState!=="OPEN").sort((a,b)=>b.score-a.score);
  const menu=new Set<string>();
  const add=(id:string|undefined)=>{if(id&&menu.size<limit&&sorted.some(s=>s.candidate.model===id))menu.add(id);};
  add(config.economyModel); add(config.strategicModel);
  for(const role of ["advanced","large-scale","specialist","research"]) add(sorted.find(s=>config.modelRoles?.[s.candidate.model]===role)?.candidate.model);
  for(const s of sorted) add(s.candidate.model);
  return [...menu];
}

/** Shadow never changes the raw Choice. Multi abstains rather than authorizing
 * a protected candidate from missing, inconsistent or weak evidence. */
export function composeJevDecision(result: DecisionChoiceResult, options: Record<string,string>, config: DecisionRoutingConfig,
  signals: readonly AdaptiveSignals[], weights: ScoringWeights|undefined, localRisk:TaskRisk,
  continuationPhase?: string):DecisionChoiceResult {
  const mode=decisionMethod(config);
  if(mode==="choice"||!result.ok) return result;
  const answer=result as DecisionChoiceSuccess, a=answer.assessment;
  const distribution=validatedDecisionProbabilities(answer,options);
  const confirmedRoutine = !!a && (continuationPhase === "routine" || continuationPhase === "testing") &&
    a.intent === continuationPhase && a.risk.confidence >= 0.7 && a.risk.score <= 0.2 &&
    a.complexity.confidence >= 0.5 && a.complexity.score <= 1/3 && a.advanced <= 0.25;
  const risk:TaskRisk=(localRisk==="elevated"&&!confirmedRoutine)||!a||a.risk.confidence<0.35||a.risk.score>=0.5||a.advanced>=0.65||a.complexity.score>=0.7
    ?"elevated":a.risk.score<=0.3&&a.risk.confidence>=0.5&&a.complexity.confidence>=0.35&&a.advanced<=0.35?"routine":"unknown";
  const empty={mode,risk,scores:{}};
  if(!a||!distribution||!Object.hasOwn(options,answer.choice)||distribution[answer.choice]+1e-6<Math.max(...Object.values(distribution))) {
    return {...answer,composite:empty};
  }
  const restricted=new Set(config.decisionOnlyModels??[]);
  const rawAccepted = !decisionRejectionReason({...answer, composite: undefined}, options, config.minConfidence ?? 0.5, config);
  const scored=new Map<string,number>();
  const normalized=normalizeScoringWeights(weights);
  for(const s of signals) {
    const id=s.candidate.model, evidence=a.models[id];
    if(!s.factors||!Object.hasOwn(options,id)||!evidence||s.candidate.circuitBreakerState==="OPEN") continue;
    const protectedModel=restricted.has(id);
    const floor=protectedModel?0.90:risk==="routine"?0.72:0.85;
    const confidenceFloor=Math.max(protectedModel?0.5:risk==="routine"?0.35:0.5,config.confidenceFloor??0);
    if(evidence.adequacy<floor||evidence.fit.confidence<confidenceFloor||evidence.fit.score+1e-9<(risk==="routine"?0.5:2/3)) continue;
    // Decision-only requires both an accepted native route and its own affirmative
    // capability judgment. Ordinary candidates can win the weighted comparison.
    if(protectedModel&&(answer.choice!==id||!rawAccepted)) continue;
    if(id===config.economyModel&&risk!=="routine"&&a.advanced>=0.65) continue;
    const measured=s.semantic===undefined?evidence.adequacy:0.5+(s.semanticConfidence??0)*(s.semantic-0.5);
    const quality=s.semantic===undefined?evidence.adequacy:(evidence.adequacy+measured)/2;
    const taskFit=0.5+evidence.fit.confidence*(evidence.fit.score-0.5);
    const score=calculateScore({...s.factors,quality,taskFit},normalized);
    scored.set(id,Math.max(scored.get(id)??0,score));
  }
  const ranked=[...scored].sort((x,y)=>y[1]-x[1]||x[0].localeCompare(y[0]));
  const winner=ranked[0];
  let selected:string|undefined=winner?.[0];
  if(risk!=="routine"&&ranked.length>1&&winner[1]-ranked[1][1]<0.03) selected=undefined;
  if(risk==="routine"&&config.economyModel&&scored.has(config.economyModel)&&winner&&winner[1]-scored.get(config.economyModel)!<=0.03) selected=config.economyModel;
  return {...answer,composite:{mode,risk,scores:Object.fromEntries(ranked),...(selected?{selected}:{})}};
}
export function effectiveChoice(answer:DecisionChoiceSuccess):string {
  return answer.composite?.mode==="multi"&&answer.composite.selected?answer.composite.selected:answer.choice;
}
