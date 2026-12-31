/**
 * Decision routing, step 1: shared types, the choice menu and the user-text extractor.
 * Only the last user message travels to a decider: never the system prompt, tools,
 * assistant turns or Responses `instructions`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  DECIDER_KINDS,
  DECISION_FAILURE_REASONS,
  DECISION_MODEL_REQUEST_HEADER,
  isDecisionModelRequest,
} from "../../../open-sse/services/decision/types.ts";
import {
  MAX_DECISION_MENU_ITEMS,
  MAX_DECISION_STATE_CHARS,
  buildDecisionMenu,
  describeDecisionMenu,
  extractDecisionUserText,
  extractDecisionUserTurn,
  extractImageOnlyDecisionTurn,
} from "../../../open-sse/services/decision/menu.ts";

test("decider kinds and failure reasons are the documented closed sets", () => {
  assert.deepEqual([...DECIDER_KINDS], ["systemone", "http", "combo-model"]);
  for (const reason of [
    "disabled",
    "not_configured",
    "missing_credential",
    "timeout",
    "http_error",
    "invalid_response",
    "out_of_menu",
    "refused",
    "cooldown",
    "network_error",
  ]) {
    assert.ok(DECISION_FAILURE_REASONS.includes(reason as never), `missing reason ${reason}`);
  }
});

test("extracts the last user message from chat messages (string and text parts)", () => {
  assert.equal(
    extractDecisionUserText({
      messages: [
        { role: "system", content: "SECRET SYSTEM PROMPT" },
        { role: "user", content: "first question" },
        { role: "assistant", content: "assistant answer" },
        {
          role: "user",
          content: [
            { type: "text", text: "explain" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
            { type: "input_text", text: "this code" },
          ],
        },
      ],
    }),
    "explain\nthis code"
  );
});

test("never sends the Claude top-level system prompt or tool results", () => {
  const text = extractDecisionUserText({
    system: [{ type: "text", text: "SECRET CLAUDE SYSTEM" }],
    tools: [{ name: "run_shell" }],
    messages: [
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "SECRET TOOL OUTPUT" },
          { type: "text", text: "summarize the diff" },
        ],
      },
    ],
  });
  assert.equal(text, "summarize the diff");
});

test("Claude tool-result continuations recover only the latest human instruction", () => {
  const body = {
    system: "SECRET SYSTEM",
    messages: [
      { role: "user", content: "old task" },
      { role: "assistant", content: "old answer" },
      { role: "user", content: [{ type: "text", text: "implement a cache" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "SECRET" } }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "text", text: "SECRET TOOL OUTPUT" }],
          },
          { type: "tool_result", tool_use_id: "t2", content: "SECRET PARALLEL OUTPUT" },
          { type: "text", text: " " },
        ],
      },
      { role: "assistant", content: "intermediate response" },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t3", content: "SECRET" }] },
    ],
  };
  assert.deepEqual(extractDecisionUserTurn(body), {
    state: "implement a cache",
    source: "messages",
    index: 2,
    continuation: true,
  });
  assert.equal(extractDecisionUserText(body), "implement a cache");
});

test("new human text takes precedence over tool results; non-text new turns stop the scan", () => {
  const history = [
    { role: "user", content: "old task" },
    { role: "user", content: [{ type: "tool_result", content: "SECRET" }] },
  ];
  const fresh = extractDecisionUserTurn({
    messages: [
      ...history,
      {
        role: "user",
        content: [
          { type: "tool_result", content: "SECRET" },
          { type: "text", text: "new task" },
        ],
      },
    ],
  });
  assert.equal(fresh?.state, "new task");
  assert.equal(fresh?.continuation, false);
  for (const content of [[{ type: "image", source: {} }], "   ", []]) {
    assert.equal(
      extractDecisionUserText({ messages: [...history, { role: "user", content }] }),
      null
    );
  }
  assert.equal(extractDecisionUserText({ messages: history.slice(1) }), null);
});

test("Chat Completions and Responses tool outputs mark a continuation without exposing output", () => {
  assert.deepEqual(
    extractDecisionUserTurn({
      messages: [
        { role: "user", content: "inspect tests" },
        { role: "assistant", content: null, tool_calls: [{ id: "t1" }] },
        { role: "tool", content: "SECRET", tool_call_id: "t1" },
      ],
    }),
    { state: "inspect tests", source: "messages", index: 0, continuation: true }
  );
  assert.deepEqual(
    extractDecisionUserTurn({
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "inspect" }] },
        { type: "function_call", call_id: "c", arguments: "SECRET" },
        { type: "function_call_output", call_id: "c", output: "SECRET" },
      ],
    }),
    { state: "inspect", source: "input", index: 0, continuation: true }
  );
  assert.equal(
    extractDecisionUserText({ input: [{ type: "function_call_output", output: "SECRET" }] }),
    null
  );
});

test("reads Responses `input` (string or message items) and ignores `instructions`", () => {
  assert.equal(
    extractDecisionUserText({ instructions: "SECRET", input: "  route me  " }),
    "route me"
  );
  assert.equal(
    extractDecisionUserText({
      instructions: "SECRET",
      input: [
        { role: "user", content: [{ type: "input_text", text: "old" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "x" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "newest" }] },
        { type: "function_call_output", call_id: "c", output: "SECRET OUTPUT" },
      ],
    }),
    "newest"
  );
});

test("caps the extracted text and returns null when no user text exists", () => {
  const long = "x".repeat(MAX_DECISION_STATE_CHARS + 100);
  assert.equal(
    extractDecisionUserText({ messages: [{ role: "user", content: long }] })?.length,
    MAX_DECISION_STATE_CHARS
  );
  assert.equal(extractDecisionUserText({ messages: [{ role: "system", content: "s" }] }), null);
  assert.equal(extractDecisionUserText({ messages: [{ role: "user", content: "   " }] }), null);
  assert.equal(extractDecisionUserText(null), null);
  assert.equal(extractDecisionUserText({ input: [] }), null);
});

test("menu keeps unique pool models in pool order, capped at the menu size", () => {
  const pool = [
    { model: "cheap" },
    { model: "capable" },
    { model: "cheap" },
    ...Array.from({ length: MAX_DECISION_MENU_ITEMS + 5 }, (_, i) => ({ model: `m${i}` })),
  ];
  const menu = buildDecisionMenu(pool);
  assert.equal(menu.length, MAX_DECISION_MENU_ITEMS);
  assert.deepEqual(menu.slice(0, 3), ["cheap", "capable", "m0"]);
});

test("menu descriptions: operator text wins (by id, then provider/model), else cost rank", () => {
  const candidates = [
    { provider: "p", model: "cheap", costPer1MTokens: 1 },
    { provider: "q", model: "capable", costPer1MTokens: 10 },
    { provider: "r", model: "free", costPer1MTokens: Number.NaN },
  ];
  const described = describeDecisionMenu(["cheap", "capable", "free"], candidates, {
    "q/capable": "Best for hard reasoning",
  });
  assert.equal(described.capable, "Best for hard reasoning");
  assert.match(described.cheap, /cost rank 1 of 2/);
  assert.equal(described.free, "Model free");
  const flat = describeDecisionMenu(["cheap"], [candidates[0]], undefined);
  assert.equal(flat.cheap, "Model cheap");
});

test("the anti-recursion header is read from Headers and plain records", () => {
  assert.equal(DECISION_MODEL_REQUEST_HEADER, "x-omniroute-decision-model");
  assert.equal(isDecisionModelRequest(new Headers({ "x-omniroute-decision-model": "1" })), true);
  assert.equal(isDecisionModelRequest(new Headers({ "x-omniroute-decision-model": "0" })), false);
  assert.equal(isDecisionModelRequest({ "X-OmniRoute-Decision-Model": "1" }), true);
  assert.equal(isDecisionModelRequest({ "content-type": "application/json" }), false);
  assert.equal(isDecisionModelRequest(null), false);
});

test("an upstream model name only reaches the log when it looks like a model id", async () => {
  const { toLoggableModelName } = await import("../../../open-sse/services/decision/types.ts");
  assert.equal(toLoggableModelName("jev-1.13.0"), "jev-1.13.0");
  assert.equal(toLoggableModelName("openai/gpt-4o-mini:latest"), "openai/gpt-4o-mini:latest");
  assert.equal(toLoggableModelName("ignore this: the user's prompt was"), undefined);
  assert.equal(toLoggableModelName("x".repeat(101)), undefined);
  assert.equal(toLoggableModelName(42), undefined);
});

test("Claude harness wrappers do not pollute the decision or replace the human task", () => {
  const instruction = "Implement the approved TypeScript migration";
  const body = {
    messages: [
      { role: "user", content: "<system-reminder>" + "x".repeat(9000) + "</system-reminder>" + instruction },
      { role: "assistant", content: [{ type: "tool_use", id: "a" }] },
      { role: "user", content: [
        { type: "tool_result", content: "SECRET TOOL" },
        { type: "text", text: "<system-reminder>SECRET HARNESS</system-reminder>" },
      ] },
    ],
  };
  assert.equal(extractDecisionUserText(body), instruction);
  assert.equal(extractDecisionUserTurn(body)?.continuation, true);
  assert.equal(extractDecisionUserText({ messages: [
    { role: "user", content: "<system-reminder>SECRET</system-reminder>" },
  ] }), null);
});

test("menu ranks distinct visible prices using the cheapest offer for each model", () => {
  const menu = describeDecisionMenu(
    ["shared", "tie", "premium", "unknown"],
    [
      { provider: "a", model: "shared", costPer1MTokens: 10 },
      { provider: "b", model: "shared", costPer1MTokens: 1 },
      { provider: "a", model: "tie", costPer1MTokens: 1 },
      { provider: "a", model: "premium", costPer1MTokens: 5 },
      { provider: "a", model: "unknown", costPer1MTokens: -1 },
      { provider: "a", model: "hidden", costPer1MTokens: 0 },
    ],
    undefined
  );
  assert.match(menu.shared, /cost rank 1 of 2/);
  assert.match(menu.tie, /cost rank 1 of 2/);
  assert.match(menu.premium, /cost rank 2 of 2/);
  assert.equal(menu.unknown, "Model unknown");
});

test("non-message input items do not replace the last user message", () => {
  assert.equal(
    extractDecisionUserText({
      input: [
        { type: "message", role: "user", content: "  summarize  " },
        { type: "function_call_output", role: "user", content: "ignored" },
      ],
    }),
    "summarize"
  );
});

test("blank and malformed user content produces no decision text", () => {
  for (const content of [
    { text: "invalid" },
    [null, { type: "text", text: 42 }],
    [{ type: "input_text", text: "   " }],
  ]) {
    assert.equal(
      extractDecisionUserText({ messages: [{ role: "user", content }], input: "   " }),
      null
    );
  }
});

test("truncated human instructions have distinct full-state digests, never tool content", () => {
  const prefix = "x".repeat(MAX_DECISION_STATE_CHARS);
  const fingerprint = (text: string) => text.endsWith("first") ? "first-digest" : "second-digest";
  const a = extractDecisionUserTurn({ input: prefix + "first" }, fingerprint);
  const b = extractDecisionUserTurn({ input: prefix + "second" }, fingerprint);
  assert.equal(a?.state, b?.state);
  assert.ok(a?.fullStateDigest);
  assert.notEqual(a?.fullStateDigest, b?.fullStateDigest);
});


test("a genuine textless messages boundary never resurrects an input task", () => {
  assert.equal(extractDecisionUserTurn({ messages: [{ role: "user", content: [] }], input: "old task" }), null);
});


test("decision candidate limit counts unique models, not accounts, and preserves order", () => {
  const candidates = [{ model: "a" }, { model: "a" }, { model: "b" }, { model: "c" }];
  assert.deepEqual(buildDecisionMenu(candidates, 2), ["a", "b"]);
  assert.deepEqual(buildDecisionMenu(candidates, 3), ["a", "b", "c"]);
  assert.deepEqual(buildDecisionMenu(candidates, 50), ["a", "b", "c"]);
  assert.deepEqual(buildDecisionMenu(candidates), ["a", "b", "c"]);
});

test("explicit catalog cost hints show known prices even without a comparative rank", () => {
  const candidates = [
    { provider: "p", model: "known", costPer1MTokens: 2, pricingSource: "catalog" as const },
    { provider: "q", model: "unknown", costPer1MTokens: 2, pricingSource: "unknown" as const },
  ];
  const descriptions = { known: "Economy", unknown: "Specialist" };
  const result = describeDecisionMenu(["known", "unknown"], candidates, descriptions, true);
  assert.equal(result.known, "Economy; estimated cost $2 per 1M tokens");
  assert.equal(result.unknown, "Specialist; catalog price unknown");
  assert.deepEqual(describeDecisionMenu(["known", "unknown"], candidates, descriptions), descriptions);
});

test("native image-only routing uses a bounded modality label, not old goals or media bytes", () => {
  for (const [source, type] of [["messages", "image"], ["messages", "image_url"], ["input", "input_image"]] as const) {
    const body = { [source]: [
      { role: "user", content: "old architecture task" },
      { role: "user", content: [{ type, image_url: "PRIVATE_URL", source: { data: "PRIVATE_BYTES" } }] },
    ] };
    assert.equal(extractDecisionUserTurn(body), null);
    const turn = extractImageOnlyDecisionTurn(body);
    assert.equal(turn?.source, source);
    assert.equal(turn?.continuation, false);
    assert.match(turn?.state ?? "", /visual understanding/);
    assert.doesNotMatch(JSON.stringify(turn), /PRIVATE|old architecture/);
  }
  assert.equal(extractImageOnlyDecisionTurn({ messages: [{ role: "user", content: [
    { type: "tool_result", content: "PRIVATE" }, { type: "image" },
  ] }] }), null);
  assert.equal(extractImageOnlyDecisionTurn({ messages: [
    { role: "user", content: [{ type: "image" }] }, { role: "assistant", content: "done" },
  ] }), null);
});


test("native catalog evidence distinguishes multiple provider routes without duplicating the model", () => {
  const pool = [
    { provider: "opencode", model: "flash", costPer1MTokens: 1, pricingSource: "catalog" as const, catalogPricing: { input: 1, output: 2 } },
    { provider: "orca", model: "flash", costPer1MTokens: 0, pricingSource: "catalog" as const, catalogPricing: { input: 0, output: 0 } },
  ];
  const menu = buildDecisionMenu(pool);
  assert.deepEqual(menu, ["flash"]);
  const described = describeDecisionMenu(menu, pool, { flash: "Economy", "orca/flash": "Alternate route" }, true, true);
  assert.match(described.flash, /"opencode": catalog/);
  assert.match(described.flash, /"orca": catalog/);
  assert.match(described.flash, /Alternate route/);
});
