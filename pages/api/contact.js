import nodemailer from "nodemailer";

// Contact form endpoint. Hardened against:
// - HTML injection into the email (all user text is escaped)
// - header injection (line breaks stripped from name and email)
// - oversized payloads (10 KB body limit, per-field length limits)
// - cross-site form posts (same-origin check on the Origin header)
// - bots (hidden honeypot field) and floods (per-IP rate limit)
// Secrets (EMAIL_USER, EMAIL_PASS) live only in Vercel env vars and are
// never sent to the browser or written to logs.

export const config = {
  api: { bodyParser: { sizeLimit: "10kb" } },
};

const LIMITS = { name: 100, email: 254, message: 5000 };
const EMAIL_PATTERN = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;

// Best-effort rate limit: 5 messages per IP per 10 minutes. It's kept in
// memory, so each serverless instance counts on its own; it stops simple
// floods, not a distributed attack.
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 5;
const hits = new Map();

function rateLimited(ip) {
  const now = Date.now();
  if (hits.size > 5000) {
    for (const [key, entry] of hits) if (now - entry.start > WINDOW_MS) hits.delete(key);
  }
  const entry = hits.get(ip);
  if (!entry || now - entry.start > WINDOW_MS) {
    hits.set(ip, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > MAX_PER_WINDOW;
}

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  return (typeof forwarded === "string" && forwarded.split(",")[0].trim()) ||
    req.socket?.remoteAddress ||
    "unknown";
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

const escapeHtml = (s) =>
  s.replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// Single-line fields: remove control characters, including CR/LF.
const singleLine = (s) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
// Multi-line message: keep newlines and tabs, drop other control characters.
const multiLine = (s) => s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ message: "Method not allowed." });
  }

  if (!String(req.headers["content-type"] || "").startsWith("application/json")) {
    return res.status(415).json({ message: "Unsupported content type." });
  }

  if (!sameOrigin(req)) {
    return res.status(403).json({ message: "Forbidden." });
  }

  if (rateLimited(clientIp(req))) {
    res.setHeader("Retry-After", String(WINDOW_MS / 1000));
    return res.status(429).json({ message: "Too many messages. Please try again later." });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};

  // Honeypot: real visitors never see or fill this field.
  if (typeof body.company === "string" && body.company.trim() !== "") {
    return res.status(200).json({ success: true, message: "Message sent successfully." });
  }

  if (typeof body.name !== "string" || typeof body.email !== "string" || typeof body.message !== "string") {
    return res.status(400).json({ message: "All fields are required." });
  }

  const name = singleLine(body.name);
  const email = singleLine(body.email);
  const message = multiLine(body.message);

  if (!name || !email || !message) {
    return res.status(400).json({ message: "All fields are required." });
  }
  if (name.length > LIMITS.name || email.length > LIMITS.email || message.length > LIMITS.message) {
    return res.status(400).json({ message: "One of the fields is too long." });
  }
  if (!EMAIL_PATTERN.test(email)) {
    return res.status(400).json({ message: "Invalid email address." });
  }

  const { EMAIL_USER, EMAIL_PASS } = process.env;
  if (!EMAIL_USER || !EMAIL_PASS) {
    console.error("Contact form: email credentials are not configured.");
    return res.status(500).json({ message: "Error sending email." });
  }

  try {
    const transporter = nodemailer.createTransport({
      service: "Gmail",
      auth: { user: EMAIL_USER, pass: EMAIL_PASS },
    });

    await transporter.sendMail({
      from: { name: "Portfolio Contact", address: EMAIL_USER },
      to: EMAIL_USER,
      replyTo: { name, address: email },
      subject: `Portfolio message from ${name}`,
      text: `New portfolio inquiry\n\nName: ${name}\nEmail: ${email}\n\nMessage:\n${message}\n`,
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #111;">
          <h2 style="margin-bottom: 16px;">New Portfolio Inquiry</h2>
          <p><strong>Name:</strong> ${escapeHtml(name)}</p>
          <p><strong>Email:</strong> ${escapeHtml(email)}</p>
          <p><strong>Message:</strong></p>
          <div style="padding: 12px 14px; border: 1px solid #ddd; border-radius: 8px; background: #fafafa; white-space: pre-wrap;">${escapeHtml(message)}</div>
        </div>
      `,
    });

    return res.status(200).json({ success: true, message: "Message sent successfully." });
  } catch (error) {
    // Log the error type only: never the message contents or credentials.
    console.error("Contact form send failed:", error?.code || error?.name || "unknown");
    return res.status(500).json({ success: false, message: "Error sending email." });
  }
}
