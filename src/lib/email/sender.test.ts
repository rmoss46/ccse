import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_FROM, ResendSender, SmtpSender, emailFrom, emailProvider, getEmailSender, smtpSettings } from "./sender.ts";

const message = { to: "director@example.edu", subject: "Report", html: "<p>Hi</p>", text: "Hi" };

test("with no email settings sends are skipped, not failed", async () => {
  const sender = getEmailSender({});
  assert.equal(sender.provider, "none");
  assert.equal(sender.configured, false);
  const result = await sender.send(message);
  assert.equal(result.status, "skipped");
});

test("with a key, Resend gets the message and a base64 CSV attachment", async () => {
  let call: { url: string; init: RequestInit } | undefined;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    call = { url, init };
    return new Response(JSON.stringify({ id: "msg_1" }), { status: 200 });
  }) as unknown as typeof fetch;
  const sender = new ResendSender("re_test", "CCSE <a@b.c>", fakeFetch);
  const result = await sender.send({ ...message, attachments: [{ filename: "r.csv", content: "a,b\r\n", contentType: "text/csv" }] });

  assert.deepEqual(result, { status: "sent", id: "msg_1" });
  assert.equal(call?.url, "https://api.resend.com/emails");
  assert.equal((call?.init.headers as Record<string, string>).Authorization, "Bearer re_test");
  const body = JSON.parse(String(call?.init.body));
  assert.deepEqual(body.to, ["director@example.edu"]);
  assert.equal(body.from, "CCSE <a@b.c>");
  assert.equal(Buffer.from(body.attachments[0].content, "base64").toString("utf8"), "a,b\r\n");
});

test("a provider error comes back as failed with its message", async () => {
  const fakeFetch = (async () =>
    new Response(JSON.stringify({ message: "Domain not verified" }), { status: 403 })) as unknown as typeof fetch;
  const result = await new ResendSender("re_test", "x@y.z", fakeFetch).send(message);
  assert.deepEqual(result, { status: "failed", error: "Domain not verified" });
});

// ---------------------------------------------------------------------------
// SMTP through your own mailbox
// ---------------------------------------------------------------------------

test("SMTP settings need host, user and password; 465 means TLS from the start", () => {
  assert.equal(smtpSettings({ SMTP_HOST: "smtp.gmail.com", SMTP_USER: "a@gmail.com" }), null);
  assert.deepEqual(smtpSettings({ SMTP_HOST: " smtp.gmail.com ", SMTP_USER: "a@gmail.com", SMTP_PASS: "app pass word" }), {
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    user: "a@gmail.com",
    pass: "app pass word",
  });
  assert.equal(smtpSettings({ SMTP_HOST: "h", SMTP_USER: "u", SMTP_PASS: "p", SMTP_PORT: "465" })?.secure, true);
  assert.equal(smtpSettings({ SMTP_HOST: "h", SMTP_USER: "u", SMTP_PASS: "p", SMTP_PORT: "2525", SMTP_SECURE: "true" })?.secure, true);
  assert.equal(smtpSettings({ SMTP_HOST: "h", SMTP_USER: "u", SMTP_PASS: "p", SMTP_PORT: "nope" })?.port, 587);
});

test("SMTP is picked over Resend, and mail comes from the mailbox unless EMAIL_FROM says otherwise", () => {
  const smtp = { SMTP_HOST: "smtp.gmail.com", SMTP_USER: "ccse@gmail.com", SMTP_PASS: "x" };
  assert.equal(emailProvider({}), null);
  assert.equal(emailProvider({ RESEND_API_KEY: "re_1" }), "resend");
  assert.equal(emailProvider({ ...smtp, RESEND_API_KEY: "re_1" }), "smtp");
  assert.equal(getEmailSender({ ...smtp, RESEND_API_KEY: "re_1" }).provider, "smtp");
  assert.equal(emailFrom(smtp), "CCSE CIPP <ccse@gmail.com>");
  assert.equal(emailFrom({ ...smtp, EMAIL_FROM: "Research Office <ro@kennesaw.edu>" }), "Research Office <ro@kennesaw.edu>");
  assert.equal(emailFrom({ RESEND_API_KEY: "re_1" }), DEFAULT_FROM);
});

test("the SMTP sender hands the message and CSV attachment to the mail transport", async () => {
  const sent: Record<string, unknown>[] = [];
  const transport = { sendMail: async (m: Record<string, unknown>) => (sent.push(m), { messageId: "<1@x>" }) };
  const sender = new SmtpSender({ host: "h", port: 587, secure: false, user: "u", pass: "p" }, "CCSE <u@x.edu>", transport);
  const result = await sender.send({ ...message, attachments: [{ filename: "r.csv", content: "a,b\n1,2", contentType: "text/csv" }] });
  assert.deepEqual(result, { status: "sent", id: "<1@x>" });
  assert.equal(sent[0].from, "CCSE <u@x.edu>");
  assert.equal(sent[0].to, "director@example.edu");
  assert.deepEqual(sent[0].attachments, [{ filename: "r.csv", content: "a,b\n1,2", contentType: "text/csv" }]);
});

test("an SMTP error is a failed send, not a crash", async () => {
  const transport = {
    sendMail: async () => {
      throw new Error("Invalid login: 535-5.7.8 Username and Password not accepted");
    },
  };
  const result = await new SmtpSender({ host: "h", port: 587, secure: false, user: "u", pass: "p" }, "u", transport).send(message);
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.error : "", /Invalid login/);
});

test("after a server or login error the rest of the run fails fast; recipient errors don't", async () => {
  let calls = 0;
  const failWith = (code: string) => ({
    sendMail: async () => {
      calls++;
      throw Object.assign(new Error(`boom ${code}`), { code });
    },
  });
  const settings = { host: "h", port: 587, secure: false, user: "u", pass: "p" };

  const down = new SmtpSender(settings, "u", failWith("ETIMEDOUT"));
  assert.equal((await down.send(message)).status, "failed");
  const second = await down.send(message);
  assert.equal(calls, 1);
  assert.match(second.status === "failed" ? second.error : "", /Mail server problem: boom ETIMEDOUT/);

  calls = 0;
  const badAddress = new SmtpSender(settings, "u", failWith("EENVELOPE"));
  await badAddress.send(message);
  await badAddress.send(message);
  assert.equal(calls, 2);
});

test("RESEND_API is accepted as the Resend key name", () => {
  assert.equal(emailProvider({ RESEND_API: "re_1" }), "resend");
  assert.equal(getEmailSender({ RESEND_API: "re_1" }).provider, "resend");
});
