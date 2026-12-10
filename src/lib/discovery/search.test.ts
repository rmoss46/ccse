import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BraveSearch,
  buildDiscoveryQuery,
  cachedSearch,
  criteriaFromParams,
  getSearchProvider,
  hasSearchTerms,
  manualSearchLinks,
  markHits,
  MAX_RESULTS,
  type SearchProvider,
} from "./search.ts";

test("criteria come from the query string, with junk dropped (SCRUM-39)", () => {
  const c = criteriaFromParams({ theme: " Software  Engineering ", q: "testing", year: "2027", where: "Europe", industry: ["health", "x"], center: "CAC" });
  assert.deepEqual(c, { theme: "Software Engineering", keywords: "testing", year: 2027, location: "Europe", industry: "health", center: "CAC", listingsOnly: false });
  assert.equal(criteriaFromParams({ year: "27" }).year, null);
  assert.equal(hasSearchTerms(criteriaFromParams({ center: "CAC", year: "2027" })), false);
  assert.equal(buildDiscoveryQuery(c), "Software Engineering testing health conference 2027 Europe call for papers");
  const [wikicfp, google] = manualSearchLinks(c);
  assert.match(wikicfp.href, /wikicfp\.com.*q=Software%20Engineering%20testing%20health/);
  assert.match(google.href, /google\.com\/search\?q=Software%20Engineering/);
});

test("without BRAVE_SEARCH_API_KEY the search is skipped, not failed", async () => {
  const provider = getSearchProvider({});
  assert.equal(provider.configured, false);
  const result = await provider.search("x");
  assert.equal(result.status, "skipped");
});

test("Brave results are capped, cleaned, and limited to web links", async () => {
  let called = "";
  const results = [
    { title: "<strong>ICSE</strong> 2027 &amp; friends", url: "https://conf.icse.org/2027", description: "The <strong>premier</strong> SE venue" },
    { title: "Bad", url: "javascript:alert(1)" },
    ...Array.from({ length: 20 }, (_, i) => ({ title: `R${i}`, url: `https://r${i}.example.org` })),
  ];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    called = url;
    assert.equal((init.headers as Record<string, string>)["X-Subscription-Token"], "k");
    return new Response(JSON.stringify({ web: { results } }), { status: 200 });
  }) as unknown as typeof fetch;
  const result = await new BraveSearch("k", fakeFetch).search("software conference");
  assert.match(called, /count=10/);
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.hits.length, MAX_RESULTS);
  assert.deepEqual(result.hits[0], { title: "ICSE 2027 & friends", url: "https://conf.icse.org/2027", snippet: "The premier SE venue" });
  assert.ok(result.hits.every((h) => h.url.startsWith("https://")));

  const failing = new BraveSearch("k", (async () => new Response("", { status: 429 })) as unknown as typeof fetch);
  assert.deepEqual(await failing.search("x"), { status: "failed", error: "The search service returned 429." });

  const refused = new BraveSearch(
    "k",
    (async () => Response.json({ error: { code: "SUBSCRIPTION_TOKEN_INVALID", detail: "The provided subscription token is invalid." } }, { status: 422 })) as unknown as typeof fetch,
  );
  assert.deepEqual(await refused.search("x"), {
    status: "failed",
    error: "The search service returned 422 (SUBSCRIPTION_TOKEN_INVALID: The provided subscription token is invalid.).",
  });
});

test("results already in the catalog or the review queue are flagged", () => {
  const hits = [
    { title: "ICSE 2027", url: "https://www.conf.icse.org/2027/", snippet: null },
    { title: "Other", url: "https://new.example.org/", snippet: null },
  ];
  const marked = markHits(hits, [{ id: "c1", name: "ICSE", acronym: "ICSE", official_domain: "conf.icse.org" }], ["https://new.example.org"]);
  assert.deepEqual(marked[0].matches.map((m) => m.id), ["c1"]);
  assert.equal(marked[0].queued, false);
  assert.deepEqual(marked[1].matches, []);
  assert.equal(marked[1].queued, true);
});

test("a repeated search reuses the last good result for a while", async () => {
  let calls = 0;
  const provider: SearchProvider = {
    provider: "fake",
    configured: true,
    search: async () => {
      calls++;
      return { status: "ok", hits: [] };
    },
  };
  await cachedSearch(provider, "Same Query", 1_000);
  await cachedSearch(provider, "same query", 2_000);
  assert.equal(calls, 1);
  await cachedSearch(provider, "same query", 1_000 + 11 * 60 * 1000);
  assert.equal(calls, 2);
});
