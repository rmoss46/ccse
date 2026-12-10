import { emailFrom, emailProvider, smtpSettings } from "../email/sender.ts";
import { appUrl } from "../jobs/format.ts";
import { NVIDIA_DEFAULT_MODELS, nvidiaKey } from "../intake/ai.ts";
import { smsRecipients } from "../messaging/sms.ts";

// Admin > System checks: what the app depends on, as pass/fail lines with a
// plain fix for each problem. This file only judges; run-checks.ts does the
// live reads. Values of environment variables are never shown, only whether
// they are set.

/** pass: works. warn: needs attention. fail: broken. off: optional, not set up. */
export type CheckStatus = "pass" | "warn" | "fail" | "off";

export interface Check {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
  /** Steps to fix it, shown when the check doesn't pass. */
  fix?: string[];
  link?: { href: string; label: string };
}

export interface CheckGroup {
  id: string;
  title: string;
  description: string;
  checks: Check[];
}

type Env = Record<string, string | undefined>;

export const REPO_URL = "https://github.com/nlabib/SWE-Capstone-Project";

/** How to add or change an environment variable on the live site. */
export function vercelSteps(...names: string[]): string[] {
  const list = names.join(", ");
  return [
    "In Vercel, open the swe-capstone-project project, then Settings > Environment Variables.",
    `Add ${list} for the Production environment and save. Only the name and value are needed.`,
    "Redeploy: Deployments > the newest deployment > the ⋯ menu > Redeploy. A new value only reaches the site after a redeploy.",
    "Come back to this page and reload it.",
  ];
}

// NEXT_SUPABASE_ANON_KEY also counts as the public key; next.config.ts inlines it as NEXT_PUBLIC_SUPABASE_ANON_KEY.
const set = (env: Env, name: string) =>
  !!(env[name] || (name === "NEXT_PUBLIC_SUPABASE_ANON_KEY" ? env.NEXT_SUPABASE_ANON_KEY || (env === process.env ? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY : undefined) : undefined))?.trim();

export function envChecks(env: Env = process.env): Check[] {
  const checks: Check[] = [];

  const supabase = set(env, "NEXT_PUBLIC_SUPABASE_URL") && set(env, "NEXT_PUBLIC_SUPABASE_ANON_KEY");
  checks.push({
    id: "env-supabase",
    title: "Supabase address and public key",
    status: supabase ? "pass" : "fail",
    detail: supabase
      ? "NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY are set."
      : `Missing ${["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY"].filter((n) => !set(env, n)).join(" and ")}. Nothing in the app can load without them.`,
    fix: supabase
      ? undefined
      : [
          "In Supabase, open the capstoneproject project, then Project Settings > API (or Connect).",
          "Copy the Project URL into NEXT_PUBLIC_SUPABASE_URL and the publishable (anon) key into NEXT_PUBLIC_SUPABASE_ANON_KEY.",
          ...vercelSteps("NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY").slice(1),
        ],
  });

  const service = set(env, "SUPABASE_SERVICE_ROLE_KEY");
  checks.push({
    id: "env-service-role",
    title: "Supabase service role key",
    status: service ? "pass" : "warn",
    detail: service
      ? "SUPABASE_SERVICE_ROLE_KEY is set. It's checked against the database below."
      : "SUPABASE_SERVICE_ROLE_KEY isn't set. Adding users from Admin > Users and all scheduled jobs (alerts, director reports, site rechecks) need it.",
    fix: service
      ? undefined
      : [
          "In Supabase, open Project Settings > API Keys and reveal the secret (service_role) key. Never share it or put it in the code.",
          ...vercelSteps("SUPABASE_SERVICE_ROLE_KEY").slice(1),
        ],
  });

  const cron = set(env, "CRON_SECRET");
  checks.push({
    id: "env-cron",
    title: "Scheduled job password (CRON_SECRET)",
    status: cron ? "pass" : "warn",
    detail: cron
      ? "CRON_SECRET is set, so Vercel Cron can start the daily jobs and nobody else can."
      : "CRON_SECRET isn't set, so the daily jobs refuse to start. Run now on Alerts & report emails still works.",
    fix: cron
      ? undefined
      : [
          "Make a long random string, for example with a password generator (32 or more letters and digits).",
          ...vercelSteps("CRON_SECRET").slice(1),
        ],
  });

  const provider = emailProvider(env);
  const smtpParts = ["SMTP_HOST", "SMTP_USER", "SMTP_PASS"];
  const smtpPartial = !smtpSettings(env) && smtpParts.some((n) => set(env, n));
  checks.push({
    id: "env-email",
    title: "Email sending",
    status: provider ? (smtpPartial ? "warn" : "pass") : "warn",
    detail: provider
      ? `Sending ${provider === "smtp" ? "through your mailbox (SMTP)" : "through Resend"}, from ${emailFrom(env)}. Use Send test email below to prove it.`
      : smtpPartial
        ? `SMTP is half set up: ${smtpParts.filter((n) => !set(env, n)).join(" and ")} missing. Emails are skipped until all three are set.`
        : "No email provider is set up. Alerts still show in the app, but no emails go out.",
    fix:
      provider && !smtpPartial
        ? undefined
        : [
            "Easiest is a Gmail account: turn on 2-Step Verification, then make an App password at myaccount.google.com/apppasswords.",
            "Set SMTP_HOST to smtp.gmail.com, SMTP_USER to the Gmail address and SMTP_PASS to the 16-letter app password. (Or set RESEND_API_KEY instead.)",
            ...vercelSteps("SMTP_HOST", "SMTP_USER", "SMTP_PASS").slice(1),
          ],
  });

  const nvidia = nvidiaKey(env);
  const anthropic = set(env, "ANTHROPIC_API_KEY");
  const models = env.AI_EXTRACTION_MODEL?.trim() || NVIDIA_DEFAULT_MODELS.join(", ");
  checks.push({
    id: "env-ai",
    title: "AI-assisted extraction",
    status: nvidia || anthropic ? "pass" : "warn",
    detail: nvidia
      ? `NVIDIA key is set${env.NVIDIA_API_KEY?.trim() ? "" : " (as NVIDIA-API-KEY)"}. Models, in order: ${models}. Use Test AI below to prove it.`
      : anthropic
        ? "Only ANTHROPIC_API_KEY is set, so Claude is used. Add NVIDIA_API_KEY to use NVIDIA instead."
        : "NVIDIA_API_KEY isn't set. Discover still reads pages with its rules, but fields the rules miss get no AI suggestions.",
    fix:
      nvidia || anthropic
        ? undefined
        : [
            "Sign in at build.nvidia.com, open any model page and click Get API Key. The key starts with nvapi-.",
            ...vercelSteps("NVIDIA_API_KEY").slice(1),
          ],
  });

  const webhook = env.ALERTS_WEBHOOK_URL?.trim();
  let webhookOk = false;
  try {
    webhookOk = !!webhook && new URL(webhook).protocol === "https:";
  } catch {}
  checks.push({
    id: "env-chat",
    title: "Team chat alerts (optional extra)",
    status: !webhook ? "off" : webhookOk ? "pass" : "fail",
    detail: !webhook
      ? "ALERTS_WEBHOOK_URL isn't set, so alerts aren't posted to Teams or Slack. Email and in-app alerts are unaffected."
      : webhookOk
        ? "ALERTS_WEBHOOK_URL is set. Use Send test chat message below to prove it."
        : "ALERTS_WEBHOOK_URL is set but isn't an https:// address, so it's ignored.",
    fix: webhookOk
      ? undefined
      : [
          "In Microsoft Teams, open the channel > ⋯ > Workflows > \"Post to a channel when a webhook request is received\" and copy the URL. (Slack: create an Incoming Webhook.)",
          ...vercelSteps("ALERTS_WEBHOOK_URL").slice(1),
        ],
  });

  const twilio = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM"].filter((n) => set(env, n));
  const smsTo = smsRecipients(env.SMS_TO);
  const smsAny = twilio.length > 0 || set(env, "SMS_TO");
  const smsOk = twilio.length === 3 && smsTo.length > 0;
  checks.push({
    id: "env-sms",
    title: "Text message alerts (optional extra)",
    status: !smsAny ? "off" : smsOk ? "pass" : "fail",
    detail: !smsAny
      ? "Twilio isn't set up, so alert digests aren't sent as text messages. Email, chat and in-app alerts are unaffected."
      : smsOk
        ? `Twilio is set up and alert digests are texted to ${smsTo.length} number${smsTo.length === 1 ? "" : "s"}. Use Send test chat message below to prove it.`
        : "Text alerts are partly set up: they need TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM and at least one +country-code number in SMS_TO.",
    fix: smsOk
      ? undefined
      : [
          "Create a Twilio account (twilio.com), buy or verify a sending number, and copy the Account SID and Auth Token from the Console.",
          "Set SMS_TO to the phone numbers that should get alert texts, in +1XXXXXXXXXX form, separated by commas.",
          ...vercelSteps("TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM", "SMS_TO").slice(1),
        ],
  });

  const base = appUrl(env);
  checks.push({
    id: "env-app-url",
    title: "Site address for links in emails",
    status: base ? "pass" : "warn",
    detail: base
      ? `Links in emails point to ${base}${set(env, "APP_URL") ? " (APP_URL)" : " (from Vercel)"}.`
      : "Neither APP_URL nor Vercel's production address is known, so emails go out without links into the app.",
    fix: base ? undefined : ["Set APP_URL to https://swe-capstone-project.vercel.app.", ...vercelSteps("APP_URL").slice(1)],
  });

  const brave = set(env, "BRAVE_SEARCH_API_KEY");
  checks.push({
    id: "env-search",
    title: "Theme search on the web (optional)",
    status: brave ? "pass" : "off",
    detail: brave
      ? "BRAVE_SEARCH_API_KEY is set, so theme search on Discover looks on the web."
      : "BRAVE_SEARCH_API_KEY isn't set, so theme search on Discover only searches the catalog.",
    fix: brave
      ? undefined
      : ["Get a free key at api-dashboard.search.brave.com (Free plan).", ...vercelSteps("BRAVE_SEARCH_API_KEY").slice(1)],
  });

  return checks;
}

// ---------------------------------------------------------------------------
// Database updates (migrations)
// ---------------------------------------------------------------------------

export interface MigrationInfo {
  version: string;
  file: string;
  title: string;
  /**
   * A table (or table.column) only this migration adds, read through the
   * normal API when system_schema_status() isn't in the database yet. Null
   * when nothing it adds can be seen that way.
   */
  probe: string | null;
}

export const SYSTEM_CHECKS_MIGRATION = "20261012120000_system_checks.sql";

export const MIGRATIONS: MigrationInfo[] = [
  { version: "20261004223443", file: "20261004223443_identity_and_roles.sql", title: "Accounts and roles", probe: "profiles" },
  { version: "20261004223513", file: "20261004223513_catalog_and_intake.sql", title: "Catalog and intake", probe: "conferences" },
  { version: "20261004223542", file: "20261004223542_planning_deadlines_reports_outcomes.sql", title: "Planning, deadlines, reports, outcomes", probe: "planning_records" },
  { version: "20261004223627", file: "20261004223627_rls_and_triggers.sql", title: "Access rules (row level security)", probe: null },
  { version: "20261004223639", file: "20261004223639_seed_reference_data.sql", title: "Starting lists (centers, themes, statuses)", probe: null },
  { version: "20261004223656", file: "20261004223656_index_profiles_center.sql", title: "Index on people by center", probe: null },
  { version: "20261004224500", file: "20261004224500_review_fixes.sql", title: "Review fixes", probe: null },
  { version: "20261005170000", file: "20261005170000_signup_approval.sql", title: "Sign-up with admin approval", probe: "profiles.pending_approval" },
  { version: "20261005180000", file: "20261005180000_alert_and_report_jobs.sql", title: "Alerts and report emails", probe: "job_runs" },
  { version: "20261006170000", file: "20261006170000_sponsor_roles.sql", title: "Sponsor roles", probe: null },
  { version: "20261006170100", file: "20261006170100_sponsor_business_justification.sql", title: "Sponsor v3 (fees, funding, participation)", probe: "edition_fees" },
  { version: "20261007120000", file: "20261007120000_site_recheck_job.sql", title: "Website recheck job", probe: null },
  { version: "20261010120000", file: "20261010120000_escalations_and_calendar_feeds.sql", title: "Escalations and calendar subscriptions (PR #18)", probe: "calendar_feeds" },
  { version: "20261011120000", file: "20261011120000_bug_hunt_fixes.sql", title: "Bug hunt fixes (PR #22)", probe: null },
];

export const migrationUrl = (file: string) => `${REPO_URL}/blob/main/supabase/migrations/${file}`;

const PASTE_STEPS = (file: string) => [
  `Open ${file} on GitHub (link below) and copy the whole file (Raw, then select all).`,
  "In Supabase, open SQL Editor > New query, paste it and press Run. It should say Success.",
  "Paste missing updates oldest first: an update can depend on the ones above it.",
  "Reload this page.",
];

/**
 * One line per migration. `live` maps a version to true (in the database),
 * false (missing) or null/absent (can't tell). `exact` is false when the
 * helper function isn't installed and only table probes were possible.
 */
export function migrationChecks(live: Record<string, boolean | null | undefined>, exact: boolean): Check[] {
  const checks: Check[] = MIGRATIONS.map((m) => {
    const state = live[m.version];
    const link = { href: migrationUrl(m.file), label: m.file };
    if (state === true) return { id: `mig-${m.version}`, title: m.title, status: "pass", detail: `${m.file} is live.`, link };
    if (state === false)
      return {
        id: `mig-${m.version}`,
        title: m.title,
        status: "fail",
        detail: `${m.file} isn't in the database yet. Pages that use it will show errors.`,
        fix: PASTE_STEPS(m.file),
        link,
      };
    return {
      id: `mig-${m.version}`,
      title: m.title,
      status: "warn",
      detail: `Can't tell whether ${m.file} is live${exact ? "." : " until the system-check helper is installed (see the last line)."}`,
      fix: exact ? PASTE_STEPS(m.file) : undefined,
      link,
    };
  });
  checks.push(
    exact
      ? {
          id: "mig-system-checks",
          title: "System-check helper",
          status: "pass",
          detail: `${SYSTEM_CHECKS_MIGRATION} is live, so every update above is checked exactly.`,
          link: { href: migrationUrl(SYSTEM_CHECKS_MIGRATION), label: SYSTEM_CHECKS_MIGRATION },
        }
      : {
          id: "mig-system-checks",
          title: "System-check helper",
          status: "warn",
          detail: "The small helper that lets this page check every update exactly isn't in the database yet, so some lines above are guesses.",
          fix: PASTE_STEPS(SYSTEM_CHECKS_MIGRATION),
          link: { href: migrationUrl(SYSTEM_CHECKS_MIGRATION), label: SYSTEM_CHECKS_MIGRATION },
        },
  );
  return checks;
}

/** True when a PostgREST error means the table, column or function doesn't exist. */
export function isMissingError(error: { code?: string | null; message?: string | null } | null): boolean {
  if (!error) return false;
  if (["42P01", "42703", "42883", "PGRST200", "PGRST202", "PGRST204", "PGRST205"].includes(error.code ?? "")) return true;
  return /does not exist|could not find/i.test(error.message ?? "");
}

// ---------------------------------------------------------------------------
// Scheduled jobs
// ---------------------------------------------------------------------------

export interface JobRunRow {
  job: string;
  status: string;
  trigger: string;
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

/** From vercel.json, in UTC. */
export const JOB_SCHEDULES: Record<string, string> = {
  site_recheck: "11:00 UTC",
  deadline_alerts: "12:00 UTC",
  director_reports: "13:00 UTC",
};

const HOUR = 3_600_000;

export function ago(iso: string, now: Date): string {
  const ms = now.getTime() - new Date(iso).getTime();
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / 60_000))} min ago`;
  if (ms < 48 * HOUR) return `${Math.round(ms / HOUR)} h ago`;
  return `${Math.round(ms / (24 * HOUR))} days ago`;
}

/** Judge one job from its newest run. */
export function jobCheck(
  job: string,
  label: string,
  last: JobRunRow | undefined,
  ready: { cronSecret: boolean; serviceKey: boolean },
  now: Date,
): Check {
  const id = `job-${job}`;
  const link = { href: "/admin/notifications", label: "Alerts & report emails" };
  const schedule = JOB_SCHEDULES[job] ? `daily at about ${JOB_SCHEDULES[job]}` : "daily";
  if (last?.status === "failed")
    return {
      id,
      title: label,
      status: "fail",
      detail: `The last run (${last.trigger}, ${ago(last.started_at, now)}) failed: ${last.error ?? "no error message"}.`,
      fix: ["Fix what the error names (often a missing key above), then press Run now on Alerts & report emails."],
      link,
    };
  if (last?.status === "running" && now.getTime() - new Date(last.started_at).getTime() > 15 * 60_000)
    return {
      id,
      title: label,
      status: "fail",
      detail: `A run started ${ago(last.started_at, now)} never finished. Vercel probably stopped it at its time limit.`,
      fix: ["Press Run now on Alerts & report emails and watch for an error.", "If it keeps stopping, check the function logs in Vercel > Logs."],
      link,
    };
  if (last?.status === "running")
    return { id, title: label, status: "warn", detail: `Running now (started ${ago(last.started_at, now)}). Reload in a minute to see how it ended.`, link };
  if (!ready.cronSecret || !ready.serviceKey) {
    const missing = [!ready.cronSecret && "CRON_SECRET", !ready.serviceKey && "SUPABASE_SERVICE_ROLE_KEY"].filter(Boolean) as string[];
    return {
      id,
      title: label,
      status: "warn",
      detail: `Can't run on its own: ${missing.join(" and ")} missing.${last ? ` Last run ${ago(last.started_at, now)}.` : ""}`,
      fix: vercelSteps(...missing),
      link,
    };
  }
  if (!last)
    return {
      id,
      title: label,
      status: "warn",
      detail: `Hasn't run yet. It runs ${schedule}.`,
      fix: ["Press Run now on Alerts & report emails to run it once, or wait for the next scheduled run and reload."],
      link,
    };
  if (now.getTime() - new Date(last.started_at).getTime() > 36 * HOUR)
    return {
      id,
      title: label,
      status: "warn",
      detail: `Last ran ${ago(last.started_at, now)} (${last.trigger}). It should run ${schedule}.`,
      fix: [
        "In Vercel, open the project > Settings > Cron Jobs and check the jobs are listed and enabled.",
        "Press Run now on Alerts & report emails to check the job itself works.",
      ],
      link,
    };
  return { id, title: label, status: "pass", detail: `Last ran ${ago(last.started_at, now)} (${last.trigger}), finished fine. Runs ${schedule}.`, link };
}

export function summarize(groups: CheckGroup[]): Record<CheckStatus, number> {
  const out: Record<CheckStatus, number> = { pass: 0, warn: 0, fail: 0, off: 0 };
  for (const g of groups) for (const c of g.checks) out[c.status]++;
  return out;
}
