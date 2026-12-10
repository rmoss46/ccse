import nodemailer, { type SendMailOptions } from "nodemailer";

// Outbound email behind a small interface, so the provider can change once
// the sponsor decides on institutional email (SDS Appendix E). Two ways to
// send, no extra service required for the first:
//   1. SMTP through a mailbox you already have (KSU Outlook / Office 365,
//      Gmail with an app password): SMTP_HOST, SMTP_USER, SMTP_PASS.
//   2. Resend's API: RESEND_API_KEY.
// SMTP wins when both are set. With neither, every send is skipped, not
// failed, the same way AI extraction waits for its API key.

export interface EmailAttachment {
  filename: string;
  content: string; // UTF-8 text, e.g. a CSV
  contentType?: string;
}

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  attachments?: EmailAttachment[];
}

export type SendResult =
  | { status: "sent"; id: string | null }
  | { status: "skipped"; reason: string }
  | { status: "failed"; error: string };

export interface EmailSender {
  /** Provider name for logs, e.g. "resend". */
  readonly provider: string;
  /** False when sends will be skipped (no API key). */
  readonly configured: boolean;
  send(message: EmailMessage): Promise<SendResult>;
}

export const DEFAULT_FROM = "CCSE CIPP <onboarding@resend.dev>";

export class ResendSender implements EmailSender {
  readonly provider = "resend";
  readonly configured = true;

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(message: EmailMessage): Promise<SendResult> {
    try {
      const res = await this.fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: this.from,
          to: [message.to],
          subject: message.subject,
          html: message.html,
          text: message.text,
          attachments: message.attachments?.map((a) => ({
            filename: a.filename,
            content: Buffer.from(a.content, "utf8").toString("base64"),
            content_type: a.contentType,
          })),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
      if (!res.ok) return { status: "failed", error: body.message ?? `Resend returned ${res.status}` };
      return { status: "sent", id: body.id ?? null };
    } catch (err) {
      return { status: "failed", error: err instanceof Error ? err.message : String(err) };
    }
  }
}

export interface SmtpSettings {
  host: string;
  port: number;
  /** TLS from the first byte (port 465). Otherwise STARTTLS is required. */
  secure: boolean;
  user: string;
  pass: string;
}

/** The part of a nodemailer transport this module uses, so tests can fake it. */
export interface MailTransport {
  sendMail(mail: SendMailOptions): Promise<{ messageId?: string }>;
}

/**
 * Errors about the server or the login rather than one recipient. After one
 * of these, the rest of the run fails fast instead of waiting out a timeout
 * per recipient, so a job stays inside its time limit.
 */
const SERVER_ERRORS = new Set(["ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS", "EAUTH", "ETLS", "EPROTOCOL"]);

export class SmtpSender implements EmailSender {
  readonly provider = "smtp";
  readonly configured = true;
  private readonly transport: MailTransport;
  private serverProblem: string | null = null;

  constructor(
    settings: SmtpSettings,
    private readonly from: string,
    transport?: MailTransport,
  ) {
    this.transport =
      transport ??
      nodemailer.createTransport({
        host: settings.host,
        port: settings.port,
        secure: settings.secure,
        // Never send the password over an unencrypted connection.
        requireTLS: !settings.secure,
        auth: { user: settings.user, pass: settings.pass },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    if (this.serverProblem) return { status: "failed", error: this.serverProblem };
    try {
      const info = await this.transport.sendMail({
        from: this.from,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
        attachments: message.attachments?.map((a) => ({
          filename: a.filename,
          content: a.content,
          contentType: a.contentType,
        })),
      });
      return { status: "sent", id: info.messageId ?? null };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: unknown } | null)?.code;
      if (typeof code === "string" && SERVER_ERRORS.has(code)) this.serverProblem = `Mail server problem: ${error}`;
      return { status: "failed", error };
    }
  }
}

export const EMAIL_NOT_SET_UP =
  "Email isn't set up. Add SMTP_HOST, SMTP_USER and SMTP_PASS (your own mailbox), or RESEND_API_KEY.";

/** Used when no provider is configured: nothing leaves the app. */
export class DisabledSender implements EmailSender {
  readonly provider = "none";
  readonly configured = false;
  async send(): Promise<SendResult> {
    return { status: "skipped", reason: EMAIL_NOT_SET_UP };
  }
}

type Env = Record<string, string | undefined>;

/** SMTP settings from the environment, or null when they're incomplete. */
export function smtpSettings(env: Env = process.env): SmtpSettings | null {
  const host = env.SMTP_HOST?.trim();
  const user = env.SMTP_USER?.trim();
  const pass = env.SMTP_PASS;
  if (!host || !user || !pass) return null;
  const port = Number(env.SMTP_PORT?.trim() || 587);
  const secureFlag = env.SMTP_SECURE?.trim().toLowerCase();
  const secure = secureFlag ? secureFlag === "true" || secureFlag === "1" : port === 465;
  return { host, port: Number.isInteger(port) && port > 0 ? port : 587, secure, user, pass };
}

/** Which provider would send, for the Admin status cards. Never exposes values. */
export function emailProvider(env: Env = process.env): "smtp" | "resend" | null {
  if (smtpSettings(env)) return "smtp";
  if ((env.RESEND_API_KEY?.trim() || env.RESEND_API?.trim())) return "resend";
  return null;
}

/** The From line: EMAIL_FROM, else the SMTP mailbox itself, else Resend's test sender. */
export function emailFrom(env: Env = process.env): string {
  const from = env.EMAIL_FROM?.trim();
  if (from) return from;
  const smtp = smtpSettings(env);
  return smtp ? `CCSE CIPP <${smtp.user}>` : DEFAULT_FROM;
}

export function getEmailSender(env: Env = process.env): EmailSender {
  const smtp = smtpSettings(env);
  if (smtp) return new SmtpSender(smtp, emailFrom(env));
  const key = (env.RESEND_API_KEY?.trim() || env.RESEND_API?.trim());
  if (key) return new ResendSender(key, emailFrom(env));
  return new DisabledSender();
}
