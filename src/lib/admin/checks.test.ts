import { test } from "node:test";
import assert from "node:assert/strict";
import { envChecks, isMissingError, jobCheck, migrationChecks, MIGRATIONS, summarize, type Check } from "./checks.ts";

const byId = (checks: Check[], id: string) => checks.find((c) => c.id === id)!;

const FULL = {
  NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "sb_publishable_secretvalue",
  SUPABASE_SERVICE_ROLE_KEY: "service-secret-value",
  CRON_SECRET: "cron-secret-value",
  SMTP_HOST: "smtp.gmail.com",
  SMTP_USER: "team@example.com",
  SMTP_PASS: "app-password-value",
  NVIDIA_API_KEY: "nvapi-secret-value",
  ALERTS_WEBHOOK_URL: "https://hooks.slack.com/services/secret-path",
  VERCEL_PROJECT_PRODUCTION_URL: "swe-capstone-project.vercel.app",
};

test("a fully set up environment passes and never shows a secret", () => {
  const checks = envChecks(FULL);
  for (const id of ["env-supabase", "env-service-role", "env-cron", "env-email", "env-ai", "env-chat", "env-app-url"]) {
    assert.equal(byId(checks, id).status, "pass", id);
  }
  assert.equal(byId(checks, "env-search").status, "off");
  const shown = JSON.stringify(checks);
  for (const secret of ["secretvalue", "service-secret", "cron-secret", "app-password", "nvapi-secret", "secret-path"]) {
    assert.ok(!shown.includes(secret), `leaked ${secret}`);
  }
});

test("missing keys say not set up with steps instead of failing hard", () => {
  const checks = envChecks({});
  assert.equal(byId(checks, "env-supabase").status, "fail");
  for (const id of ["env-service-role", "env-cron", "env-email", "env-ai", "env-app-url"]) {
    const c = byId(checks, id);
    assert.equal(c.status, "warn", id);
    assert.ok(c.fix && c.fix.some((s) => s.includes("Redeploy")), `${id} has Vercel steps`);
  }
  assert.equal(byId(checks, "env-chat").status, "off");
});

test("half-done SMTP names what's missing", () => {
  const c = byId(envChecks({ SMTP_HOST: "smtp.gmail.com", SMTP_USER: "a@b.c" }), "env-email");
  assert.equal(c.status, "warn");
  assert.match(c.detail, /SMTP_PASS missing/);
});

test("a non-https webhook fails", () => {
  assert.equal(byId(envChecks({ ALERTS_WEBHOOK_URL: "http://example.com/hook" }), "env-chat").status, "fail");
  assert.equal(byId(envChecks({ ALERTS_WEBHOOK_URL: "not a url" }), "env-chat").status, "fail");
});

test("the hyphenated NVIDIA key name counts", () => {
  const c = byId(envChecks({ "NVIDIA-API-KEY": "nvapi-x" }), "env-ai");
  assert.equal(c.status, "pass");
  assert.match(c.detail, /NVIDIA-API-KEY/);
});

test("migration lines: live, missing and unknown", () => {
  const live = Object.fromEntries(MIGRATIONS.map((m) => [m.version, true]));
  live["20261011120000"] = false;
  const exact = migrationChecks(live, true);
  assert.equal(exact.length, MIGRATIONS.length + 1);
  assert.equal(byId(exact, "mig-20261010120000").status, "pass");
  const missing = byId(exact, "mig-20261011120000");
  assert.equal(missing.status, "fail");
  assert.ok(missing.fix?.some((s) => s.includes("SQL Editor")));
  assert.match(missing.link!.href, /20261011120000_bug_hunt_fixes\.sql$/);
  assert.equal(byId(exact, "mig-system-checks").status, "pass");

  const guessed = migrationChecks({ "20261004223443": true }, false);
  assert.equal(byId(guessed, "mig-20261011120000").status, "warn");
  assert.equal(byId(guessed, "mig-system-checks").status, "warn");
});

test("migration list matches the files in supabase/migrations", async () => {
  const { readdir } = await import("node:fs/promises");
  const files = (await readdir(new URL("../../../supabase/migrations/", import.meta.url)))
    .filter((f) => f.endsWith(".sql") && !f.includes("system_checks"))
    .sort();
  assert.deepEqual(
    MIGRATIONS.map((m) => m.file),
    files,
  );
});

test("missing-object errors are told apart from other errors", () => {
  assert.ok(isMissingError({ code: "PGRST202", message: "Could not find the function" }));
  assert.ok(isMissingError({ code: "42P01", message: 'relation "x" does not exist' }));
  assert.ok(isMissingError({ code: "PGRST205", message: "Could not find the table" }));
  assert.ok(!isMissingError({ code: "42501", message: "permission denied" }));
  assert.ok(!isMissingError(null));
});

test("job lines judge the newest run", () => {
  const now = new Date("2026-10-12T15:00:00Z");
  const ready = { cronSecret: true, serviceKey: true };
  const run = (over: object) => ({ job: "deadline_alerts", status: "ok", trigger: "cron", error: null, started_at: "2026-10-12T12:00:00Z", finished_at: "2026-10-12T12:01:00Z", ...over });
  assert.equal(jobCheck("deadline_alerts", "Alerts", run({}), ready, now).status, "pass");
  assert.equal(jobCheck("deadline_alerts", "Alerts", undefined, ready, now).status, "warn");
  const failed = jobCheck("deadline_alerts", "Alerts", run({ status: "failed", error: "boom" }), ready, now);
  assert.equal(failed.status, "fail");
  assert.match(failed.detail, /boom/);
  assert.equal(jobCheck("deadline_alerts", "Alerts", run({ started_at: "2026-10-09T12:00:00Z" }), ready, now).status, "warn");
  assert.equal(jobCheck("deadline_alerts", "Alerts", run({ status: "running", finished_at: null, started_at: "2026-10-12T14:00:00Z" }), ready, now).status, "fail");
  const running = jobCheck("deadline_alerts", "Alerts", run({ status: "running", finished_at: null, started_at: "2026-10-12T14:55:00Z" }), ready, now);
  assert.equal(running.status, "warn");
  assert.match(running.detail, /Running now/);
  const notReady = jobCheck("deadline_alerts", "Alerts", run({}), { cronSecret: false, serviceKey: true }, now);
  assert.equal(notReady.status, "warn");
  assert.match(notReady.detail, /CRON_SECRET/);
});

test("summarize counts every status", () => {
  const counts = summarize([
    { id: "a", title: "A", description: "", checks: envChecks({}) },
  ]);
  assert.equal(counts.pass + counts.warn + counts.fail + counts.off, envChecks({}).length);
});

test("text alerts are off until set up and fail when only part is there", () => {
  assert.equal(byId(envChecks({}), "env-sms").status, "off");
  assert.equal(byId(envChecks({ TWILIO_ACCOUNT_SID: "AC1" }), "env-sms").status, "fail");
  const full = { TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "sms-secret", TWILIO_FROM: "+14045550000", SMS_TO: "+14045551234" };
  const c = byId(envChecks(full), "env-sms");
  assert.equal(c.status, "pass");
  assert.ok(!JSON.stringify(c).includes("sms-secret") && !JSON.stringify(c).includes("5551234"));
});

test("the short key names NEXT_SUPABASE_ANON_KEY and NVIDIA_API count", () => {
  assert.equal(byId(envChecks({ NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co", NEXT_SUPABASE_ANON_KEY: "anon" }), "env-supabase").status, "pass");
  assert.equal(byId(envChecks({ NVIDIA_API: "nvapi-x" }), "env-ai").status, "pass");
});
