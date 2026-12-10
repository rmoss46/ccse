import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import {
  AI_CONFIDENCE,
  aiCandidates,
  aiConfigured,
  aiExtractorFromEnv,
  aiPrompt,
  AnthropicExtractor,
  DisabledAi,
  jsonFromChat,
  missingFields,
  NVIDIA_DEFAULT_MODELS,
  NvidiaExtractor,
  type AiRequest,
} from "./ai.ts";
import { extractConferenceInfo, pageText } from "./extract.ts";

const TYPES = [
  { code: "full_paper_submission", label: "Full paper submission" },
  { code: "camera_ready", label: "Camera-ready" },
];

const PAGE = `<html><head><title>SECON 2027 | Southeast Computing Conference</title></head><body>
<h1>SECON 2027</h1>
<p>Join us in Atlanta, Georgia for three days of talks on software and security.</p>
<p>When: the week of June 14th, 2027 (Mon through Wed)</p>
<p>Papers are due no later than the first of March, 2027.</p>
</body></html>`;

function request(): AiRequest {
  const extraction = extractConferenceInfo(PAGE, "https://secon.example.org/2027", { today: "2026-10-11" });
  return {
    url: "https://secon.example.org/2027",
    title: extraction.title,
    text: pageText(PAGE),
    fields: missingFields(extraction.candidates, TYPES),
    today: "2026-10-11",
  };
}

test("only fields the rules missed are asked for, never the page address", () => {
  const r = request();
  const keys = r.fields.map((f) => `${f.target}.${f.field}`);
  assert.ok(keys.includes("conference_editions.city"));
  assert.ok(keys.includes("deadlines.full_paper_submission"));
  assert.ok(!keys.includes("conference_editions.edition_url"));
  // The year picks the edition, so it never comes from the AI.
  assert.ok(!missingFields([], TYPES).some((f) => f.field === "year"));
  // The rules found the name and edition label in the title.
  assert.ok(!keys.includes("conferences.name"));
  assert.ok(!keys.includes("conference_editions.edition_label"));
});

test("AI answers become low-confidence candidates only when the quote is on the page", () => {
  const r = request();
  const found = aiCandidates(
    [
      { target: "conference_editions", field: "city", value: "Atlanta", quote: "Join us in Atlanta, Georgia" },
      { target: "conference_editions", field: "region", value: "Georgia", quote: "in  Atlanta,\nGeorgia" },
      { target: "conference_editions", field: "start_date", value: "2027-06-14", quote: "the week of June 14th, 2027" },
      { target: "deadlines", field: "full_paper_submission", value: "2027-03-01", quote: "Papers are due no later than the first of March, 2027." },
      // Not on the page: dropped.
      { target: "conference_editions", field: "venue", value: "Georgia World Congress Center", quote: "Georgia World Congress Center" },
      // Not asked for (the rules already found it): dropped.
      { target: "conferences", field: "name", value: "Something else", quote: "SECON 2027" },
      // Invalid value for the column: dropped.
      { target: "conference_editions", field: "end_date", value: "mid June", quote: "Mon through Wed" },
      // Unknown field: dropped.
      { target: "conferences", field: "budget", value: "1000", quote: "three days" },
      // Duplicate of an earlier answer: first one wins.
      { target: "conference_editions", field: "city", value: "Savannah", quote: "Atlanta" },
    ],
    r,
  );
  assert.deepEqual(
    found.map((c) => [c.target, c.field, c.value]),
    [
      ["conference_editions", "city", "Atlanta"],
      ["conference_editions", "region", "Georgia"],
      ["conference_editions", "start_date", "2027-06-14"],
      ["deadlines", "full_paper_submission", "2027-03-01"],
    ],
  );
  assert.ok(found.every((c) => c.confidence === AI_CONFIDENCE && c.evidence.startsWith("AI suggestion")));
});

test("years are stored as numbers and too-short quotes don't count", () => {
  const r = request();
  r.fields.push({ target: "conference_editions", field: "year", label: "Year" });
  const found = aiCandidates(
    [
      { target: "conference_editions", field: "year", value: "2027", quote: "SECON 2027" },
      { target: "conference_editions", field: "country", value: "USA", quote: "in" },
    ],
    r,
  );
  assert.deepEqual(found.map((c) => c.value), [2027]);
});

test("without a key the step is skipped and says what it needs", async () => {
  assert.equal(aiConfigured({}), false);
  assert.equal(aiConfigured({ ANTHROPIC_API_KEY: "  " }), false);
  assert.ok(aiExtractorFromEnv({}) instanceof DisabledAi);
  const r = await new DisabledAi().extract();
  assert.equal(r.status, "skipped");
  assert.match(r.status === "skipped" ? r.reason : "", /NVIDIA_API_KEY/);
  assert.equal(aiExtractorFromEnv({ ANTHROPIC_API_KEY: "sk-test" }).provider, "anthropic");
});

test("an NVIDIA key, in either spelling, wins over the Anthropic key", () => {
  assert.equal(aiConfigured({ NVIDIA_API_KEY: "nvapi-x" }), true);
  assert.equal(aiConfigured({ "NVIDIA-API-KEY": "nvapi-x" }), true);
  assert.equal(aiExtractorFromEnv({ NVIDIA_API_KEY: "nvapi-x", ANTHROPIC_API_KEY: "sk-test" }).provider, "nvidia");
  assert.equal(aiExtractorFromEnv({ "NVIDIA-API-KEY": "nvapi-x" }).provider, "nvidia");
});

test("the prompt carries the fields and caps the page text", () => {
  const r = request();
  r.text = "x".repeat(50_000);
  const p = aiPrompt(r);
  assert.match(p, /field "city": City/);
  assert.match(p, /\[page text cut here\]/);
  assert.ok(p.length < 45_000);
});

type Create = Anthropic["messages"]["create"];
function fakeClient(reply: (params: unknown) => unknown) {
  return { messages: { create: (async (params: unknown) => reply(params)) as unknown as Create } } as unknown as Pick<Anthropic, "messages">;
}

test("the Anthropic extractor asks for structured output and reads the answer", async () => {
  let sent: Record<string, unknown> = {};
  const ai = new AnthropicExtractor(
    "sk-test",
    undefined,
    fakeClient((params) => {
      sent = params as Record<string, unknown>;
      return {
        stop_reason: "end_turn",
        content: [
          { type: "thinking", thinking: "..." },
          { type: "text", text: JSON.stringify({ fields: [{ target: "conference_editions", field: "city", value: "Atlanta", quote: "Atlanta" }, { bad: true }] }) },
        ],
      };
    }),
  );
  const r = await ai.extract(request());
  assert.deepEqual(r, { status: "ok", answers: [{ target: "conference_editions", field: "city", value: "Atlanta", quote: "Atlanta" }] });
  assert.equal(sent.model, "claude-opus-5-5");
  assert.equal((sent.output_config as { format: { type: string } }).format.type, "json_schema");
});

test("refusals, cut-off answers and API errors fail softly", async () => {
  const refused = await new AnthropicExtractor("k", undefined, fakeClient(() => ({ stop_reason: "refusal", content: [] }))).extract(request());
  assert.equal(refused.status, "failed");
  const cut = await new AnthropicExtractor("k", undefined, fakeClient(() => ({ stop_reason: "max_tokens", content: [] }))).extract(request());
  assert.equal(cut.status, "failed");
  const garbled = await new AnthropicExtractor(
    "k",
    undefined,
    fakeClient(() => ({ stop_reason: "end_turn", content: [{ type: "text", text: "{not json" }] })),
  ).extract(request());
  assert.deepEqual(garbled, { status: "failed", error: "The AI's answer wasn't readable." });
  const denied = await new AnthropicExtractor(
    "k",
    undefined,
    fakeClient(() => {
      throw new Anthropic.AuthenticationError(401, { type: "error" }, "invalid x-api-key", new Headers());
    }),
  ).extract(request());
  assert.deepEqual(denied, { status: "failed", error: "The AI API key was refused. Check ANTHROPIC_API_KEY." });
});

test("nothing to ask means no call", async () => {
  let called = false;
  const ai = new AnthropicExtractor("k", undefined, fakeClient(() => ((called = true), {})));
  assert.deepEqual(await ai.extract({ ...request(), fields: [] }), { status: "ok", answers: [] });
  assert.equal(called, false);
});

function fakeFetch(status: number, body: unknown, seen?: { url?: string; init?: RequestInit }) {
  return async (url: string, init: RequestInit) => {
    if (seen) Object.assign(seen, { url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
}

const chat = (content: string, finish_reason = "stop") => ({ choices: [{ finish_reason, message: { role: "assistant", content } }] });

test("the NVIDIA extractor calls the chat completions API and reads JSON from the reply", async () => {
  const seen: { url?: string; init?: RequestInit } = {};
  const answer = { fields: [{ target: "conference_editions", field: "city", value: "Atlanta", quote: "Atlanta" }, { bad: true }] };
  const ai = new NvidiaExtractor("nvapi-x", undefined, fakeFetch(200, chat(`Here you go:\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``), seen));
  const r = await ai.extract(request());
  assert.deepEqual(r, { status: "ok", answers: [{ target: "conference_editions", field: "city", value: "Atlanta", quote: "Atlanta" }] });
  assert.equal(seen.url, "https://integrate.api.nvidia.com/v1/chat/completions");
  assert.equal((seen.init?.headers as Record<string, string>).authorization, "Bearer nvapi-x");
  const sent = JSON.parse(String(seen.init?.body)) as { model: string; messages: { role: string; content: string }[] };
  assert.equal(sent.model, NVIDIA_DEFAULT_MODELS[0]);
  assert.deepEqual((sent as unknown as { chat_template_kwargs: unknown }).chat_template_kwargs, { enable_thinking: false });
  assert.match(sent.messages[0].content, /one JSON object/);
  // The example in the format hint must use a real target, or the model copies a wrong one.
  const example = jsonFromChat(sent.messages[0].content.slice(sent.messages[0].content.indexOf("{"), sent.messages[0].content.indexOf("\n", sent.messages[0].content.indexOf("{"))));
  const [hint] = (example as { fields: { target: string; field: string }[] }).fields;
  assert.equal(aiCandidates([{ ...hint, value: "Atlanta", quote: "Atlanta" }], request()).length, 1);
  assert.match(sent.messages[1].content, /field "city": City/);
});

test("the models can be overridden with a comma-separated list", () => {
  const ai = aiExtractorFromEnv({ NVIDIA_API_KEY: "nvapi-x", AI_EXTRACTION_MODEL: " z-ai/glm-5.3 , moonshotai/kimi-k3 " });
  assert.ok(ai instanceof NvidiaExtractor);
  assert.deepEqual(ai.models, ["z-ai/glm-5.3", "moonshotai/kimi-k3"]);
  assert.deepEqual((aiExtractorFromEnv({ NVIDIA_API_KEY: "nvapi-x" }) as NvidiaExtractor).models, NVIDIA_DEFAULT_MODELS);
});

test("a busy or unavailable model falls through to the next one, a bad key does not", async () => {
  const tried: string[] = [];
  const fetcher = (statusFor: (model: string) => number) => async (_url: string, init: RequestInit) => {
    const { model } = JSON.parse(String(init.body)) as { model: string };
    tried.push(model);
    const status = statusFor(model);
    return new Response(JSON.stringify(status === 200 ? chat('{"fields": []}') : {}), { status });
  };
  const ok = await new NvidiaExtractor("k", ["a/one", "b/two"], fetcher((m) => (m === "a/one" ? 429 : 200))).extract(request());
  assert.deepEqual(ok, { status: "ok", answers: [] });
  assert.deepEqual(tried, ["a/one", "b/two"]);
  tried.length = 0;
  const retired = await new NvidiaExtractor("k", ["a/one", "b/two"], fetcher((m) => (m === "a/one" ? 410 : 200))).extract(request());
  assert.deepEqual(retired, { status: "ok", answers: [] });
  assert.deepEqual(tried, ["a/one", "b/two"]);
  tried.length = 0;
  const denied = await new NvidiaExtractor("k", ["a/one", "b/two"], fetcher(() => 401)).extract(request());
  assert.equal(denied.status, "failed");
  assert.deepEqual(tried, ["a/one"]);
  tried.length = 0;
  const allDown = await new NvidiaExtractor("k", ["a/one", "b/two"], fetcher(() => 403)).extract(request());
  assert.match(allDown.status === "failed" ? allDown.error : "", /b\/two/);
  assert.deepEqual(tried, ["a/one", "b/two"]);
});

test("NVIDIA errors and unreadable replies fail softly", async () => {
  const run = (status: number, body: unknown) => new NvidiaExtractor("k", ["a/one"], fakeFetch(status, body)).extract(request());
  assert.deepEqual(await run(401, {}), { status: "failed", error: "The AI API key was refused. Check NVIDIA_API_KEY." });
  assert.equal((await run(429, {})).status, "failed");
  assert.equal((await run(500, {})).status, "failed");
  assert.deepEqual(await run(200, chat("sorry, no")), { status: "failed", error: "The AI's answer wasn't readable." });
  assert.deepEqual(await run(200, chat('{"fields": [', "length")), { status: "failed", error: "The AI's answer was cut off." });
  const thrown = await new NvidiaExtractor("k", ["a/one"], async () => {
    throw new TypeError("fetch failed");
  }).extract(request());
  assert.deepEqual(thrown, { status: "failed", error: "fetch failed" });
});

test("reasoning blocks are ignored when reading the reply", () => {
  assert.deepEqual(jsonFromChat('<think>maybe {"x": 1}</think>\n{"fields": []}'), { fields: [] });
});

test("NVIDIA: nothing to ask means no call", async () => {
  let called = false;
  const ai = new NvidiaExtractor("k", undefined, async () => ((called = true), new Response("{}")));
  assert.deepEqual(await ai.extract({ ...request(), fields: [] }), { status: "ok", answers: [] });
  assert.equal(called, false);
});

test("NVIDIA_API is accepted as the NVIDIA key name", () => {
  assert.equal(aiConfigured({ NVIDIA_API: "nvapi-x" }), true);
  assert.equal(aiExtractorFromEnv({ NVIDIA_API: "nvapi-x" }).provider, "nvidia");
});
