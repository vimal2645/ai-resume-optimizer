import { Hono } from "hono";
import type { AuthUser, BYOKConfig, Env } from "./env";
import { auditExperienceYears, auditParseability } from "./lib/auditor";
import {
  computeSemanticScoreWithWorkersAI,
  generateCoverLetterAndOutreach,
  tailorExperienceBullet,
  tailorFullResume,
  tailorProfessionalSummary,
  testAiProviders,
} from "./lib/ai_router";
import {
  checkRateLimit,
  hashPassword,
  hmacSha256Hex,
  randomTokenHex,
  sha256Hex,
  timingSafeEqualHex,
  verifyPassword,
  verifyTurnstile,
} from "./lib/crypto";
import { fetchJobDescriptionFromUrl } from "./lib/jd_scraper";
import {
  calculateEnhancedAtsScore,
  detectRole,
  generateDeterministicTips,
} from "./lib/matcher";
import { PAID_PLAN_LIST, PLANS, type PlanId } from "./lib/plans";
import { parseJobDescription, parseResumeText } from "./lib/parser";
import { classifySkills } from "./lib/skills";
import type { AnalyzeResponse, ParsedJD, RoleDetectionResult } from "./lib/types";

const app = new Hono<{ Bindings: Env }>();

app.use("*", async (c, next) => {
  await next();
  const host = new URL(c.req.url).hostname;
  if (host.endsWith(".workers.dev")) {
    c.header("X-Robots-Tag", "noindex, nofollow");
  }
});

function getClientIp(req: Request): string {
  return req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for") || "local";
}

function detectCurrencyHint(req: Request): "INR" | "USD" {
  const cfCountry = (req as Request & { cf?: { country?: string } }).cf?.country;
  if (cfCountry === "IN") return "INR";
  const acceptLang = req.headers.get("accept-language") || "";
  if (/\bIN\b/i.test(acceptLang)) return "INR";
  return "USD";
}

function defaultFreeScans(env: Env): number {
  return Number.parseInt(env.DEFAULT_FREE_SCANS || "3", 10) || 3;
}

function defaultFreeCredits(env: Env): number {
  return Number.parseInt(env.DEFAULT_FREE_CREDITS || "2", 10) || 2;
}

function getBYOK(req: Request): BYOKConfig | null {
  const provider = req.headers.get("x-byok-provider");
  const apiKey = req.headers.get("x-byok-key")?.trim();
  if (!apiKey || (provider !== "groq" && provider !== "gemini")) return null;
  return { provider, apiKey };
}

function parseSessionToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  const cookie = req.headers.get("cookie") || "";
  const match = cookie.match(/(?:^|;\s*)whzy_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

async function getAuthenticatedUser(req: Request, env: Env): Promise<AuthUser | null> {
  if (!env.DB || typeof env.DB.prepare !== "function") return null;
  const token = parseSessionToken(req);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.plan, u.credits_remaining,
            COALESCE(u.scans_used, 0) AS scans_used,
            COALESCE(u.scans_limit, 3) AS scans_limit,
            u.plan_expires_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > datetime('now')
     LIMIT 1`
  )
    .bind(tokenHash)
    .first<AuthUser>();

  if (!row) return null;

  // Automatically expire timed Weekly / Monthly plans back to Free tier
  if (row.plan !== "free" && row.plan_expires_at && Date.parse(row.plan_expires_at) <= Date.now()) {
    const freeScans = defaultFreeScans(env);
    await env.DB.prepare(
      `UPDATE users
       SET plan = 'free', scans_limit = ?, plan_expires_at = NULL, updated_at = datetime('now')
       WHERE id = ?`
    )
      .bind(freeScans, row.id)
      .run();
    return { ...row, plan: "free", scans_limit: freeScans, plan_expires_at: null };
  }

  return row;
}

async function consumeCredit(userId: string, reason: string, env: Env): Promise<number | null> {
  const updated = await env.DB.prepare(
    `UPDATE users
     SET credits_remaining = credits_remaining - 1, updated_at = datetime('now')
     WHERE id = ? AND credits_remaining > 0
     RETURNING credits_remaining`
  )
    .bind(userId)
    .first<{ credits_remaining: number }>();

  if (!updated) return null;
  await env.DB.prepare(
    `INSERT INTO credit_ledger (id, user_id, delta, reason) VALUES (?, ?, -1, ?)`
  )
    .bind(crypto.randomUUID(), userId, reason)
    .run();
  return updated.credits_remaining;
}

async function checkAndConsumeScan(params: {
  user: AuthUser;
  resumeHash: string;
  jdHash: string;
  env: Env;
}): Promise<{
  allowed: boolean;
  error?: string;
  quota: NonNullable<AnalyzeResponse["quota"]>;
}> {
  const { user, resumeHash, jdHash, env } = params;
  const seenKey = `scan_seen:u:${user.id}:${resumeHash}:${jdHash}`;
  const alreadySeen = env.LIMITS ? Boolean(await env.LIMITS.get(seenKey)) : false;

  if (env.DB && typeof env.DB.prepare === "function") {
    let used = user.scans_used;
    const limit = user.scans_limit;
    if (!alreadySeen) {
      if (used >= limit) {
        return {
          allowed: false,
          error: `You've used all ${limit} ATS scans on ${user.email} (${user.plan} plan). Subscribe to Weekly ($5 / ₹399) or Monthly ($10 / ₹599) for more scans.`,
          quota: {
            plan: user.plan,
            scans_used: used,
            scans_limit: limit,
            scans_remaining: 0,
            credits_remaining: user.credits_remaining,
            plan_expires_at: user.plan_expires_at ?? null,
          },
        };
      }
      const inc = await env.DB.prepare(
        `UPDATE users SET scans_used = scans_used + 1, updated_at = datetime('now')
         WHERE id = ? AND scans_used < scans_limit
         RETURNING scans_used`
      )
        .bind(user.id)
        .first<{ scans_used: number }>();
      if (!inc) {
        return {
          allowed: false,
          error: `You've used all ${limit} ATS scans on ${user.email}. Upgrade to unlock more scans.`,
          quota: {
            plan: user.plan,
            scans_used: used,
            scans_limit: limit,
            scans_remaining: 0,
            credits_remaining: user.credits_remaining,
            plan_expires_at: user.plan_expires_at ?? null,
          },
        };
      }
      used = inc.scans_used;
      if (env.LIMITS) {
        await env.LIMITS.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 30 });
      }
    }
    return {
      allowed: true,
      quota: {
        plan: user.plan,
        scans_used: used,
        scans_limit: limit,
        scans_remaining: Math.max(0, limit - used),
        credits_remaining: user.credits_remaining,
        plan_expires_at: user.plan_expires_at ?? null,
      },
    };
  }

  return {
    allowed: true,
    quota: {
      plan: user.plan,
      scans_used: user.scans_used,
      scans_limit: user.scans_limit,
      scans_remaining: Math.max(0, user.scans_limit - user.scans_used),
      credits_remaining: user.credits_remaining,
      plan_expires_at: user.plan_expires_at ?? null,
    },
  };
}

async function authorizeAiRequest(
  req: Request,
  env: Env
): Promise<
  | { ok: true; user: AuthUser | null; byok: BYOKConfig | null }
  | { ok: false; status: 401 | 402; error: string; upgradeRequired?: boolean }
> {
  const byok = getBYOK(req);
  const user = await getAuthenticatedUser(req, env);
  if (!byok && !user) {
    return {
      ok: false,
      status: 401,
      error: "Please Sign In first (free trial includes starter credits) or enter your own API key in BYOK Settings.",
    };
  }
  if (!byok && user && user.credits_remaining <= 0) {
    return {
      ok: false,
      status: 402,
      error: "Out of AI Tailor credits. Subscribe to Basic Weekly ($5 / ₹399) or Premium Monthly ($10 / ₹599), or add a BYOK key.",
      upgradeRequired: true,
    };
  }
  return { ok: true, user, byok };
}

app.get("/api/health", (c) => {
  return c.json({
    ok: true,
    app: c.env.APP_NAME || "whzy-scanner",
    runtime: "cloudflare-workers",
    features: {
      turnstile: c.env.TURNSTILE_ENABLED === "true",
      workersAI: Boolean(c.env.AI),
      d1: Boolean(c.env.DB),
      r2: Boolean(c.env.RESUMES_BUCKET),
      vaultD1Fallback: !c.env.RESUMES_BUCKET,
    },
  });
});

// ---------------------------------------------------------------------------
// Auth (D1-backed accounts, zero payment coupling yet)
// ---------------------------------------------------------------------------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DISPOSABLE_EMAIL_DOMAINS = new Set([
  "mailinator.com",
  "tempmail.com",
  "temp-mail.org",
  "guerrillamail.com",
  "10minutemail.com",
  "yopmail.com",
  "trashmail.com",
  "throwawaymail.com",
  "sharklasers.com",
  "getnada.com",
  "dispostable.com",
]);

app.post("/api/auth/register", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    email?: string;
    password?: string;
    name?: string;
    turnstileToken?: string;
  };
  const email = (body.email || "").trim().toLowerCase();
  const password = body.password || "";
  const name = (body.name || "").trim().slice(0, 80);

  if (!EMAIL_RE.test(email)) {
    return c.json({ error: "Please enter a valid email address (for example: name@gmail.com)." }, 400);
  }
  if (password.length < 8) {
    return c.json({ error: "Password must be at least 8 characters long." }, 400);
  }
  const emailDomain = email.split("@")[1] || "";
  if (DISPOSABLE_EMAIL_DOMAINS.has(emailDomain)) {
    return c.json({ error: "Disposable/temporary email addresses are not allowed. Use a real email address." }, 400);
  }
  const okTurnstile = await verifyTurnstile(body.turnstileToken, getClientIp(c.req.raw), c.env);
  if (!okTurnstile) return c.json({ error: "Turnstile verification failed." }, 403);

  const existing = await c.env.DB.prepare("SELECT id FROM users WHERE email = ?")
    .bind(email)
    .first();
  if (existing) return c.json({ error: "Email is already registered." }, 409);

  const userId = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  const initialCredits = defaultFreeCredits(c.env);
  const initialScansLimit = defaultFreeScans(c.env);

  await c.env.DB.prepare(
    `INSERT INTO users (id, email, name, password_hash, plan, credits_remaining, scans_used, scans_limit)
     VALUES (?, ?, ?, ?, 'free', ?, 0, ?)`
  )
    .bind(userId, email, name, passwordHash, initialCredits, initialScansLimit)
    .run();

  await c.env.DB.prepare(
    `INSERT INTO credit_ledger (id, user_id, delta, reason) VALUES (?, ?, ?, 'welcome_credits')`
  )
    .bind(crypto.randomUUID(), userId, initialCredits)
    .run();

  const rawToken = randomTokenHex(24);
  const tokenHash = await sha256Hex(rawToken);
  await c.env.DB.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at)
     VALUES (?, ?, ?, datetime('now', '+14 days'))`
  )
    .bind(crypto.randomUUID(), userId, tokenHash)
    .run();

  const isHttps = c.req.url.startsWith("https://");
  const cookieFlags = `Path=/; HttpOnly; SameSite=Lax; Max-Age=1209600${isHttps ? "; Secure" : ""}`;
  return c.json(
    {
      token: rawToken,
      user: {
        id: userId,
        email,
        name,
        plan: "free",
        credits_remaining: initialCredits,
        scans_used: 0,
        scans_limit: initialScansLimit,
        plan_expires_at: null,
      },
    },
    201,
    {
      "Set-Cookie": `whzy_session=${encodeURIComponent(rawToken)}; ${cookieFlags}`,
    }
  );
});

app.post("/api/auth/login", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    email?: string;
    password?: string;
  };
  const email = (body.email || "").trim().toLowerCase();
  const password = body.password || "";
  if (!email || !password) {
    return c.json({ error: "Email and password required." }, 400);
  }

  const user = await c.env.DB.prepare(
    `SELECT id, email, name, password_hash, plan, credits_remaining,
            COALESCE(scans_used, 0) AS scans_used,
            COALESCE(scans_limit, 3) AS scans_limit,
            plan_expires_at
     FROM users WHERE email = ?`
  )
    .bind(email)
    .first<AuthUser & { password_hash: string }>();

  if (!user || !(await verifyPassword(password, user.password_hash))) {
    return c.json({ error: "Invalid credentials." }, 401);
  }

  const rawToken = randomTokenHex(24);
  const tokenHash = await sha256Hex(rawToken);
  await c.env.DB.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at)
     VALUES (?, ?, ?, datetime('now', '+14 days'))`
  )
    .bind(crypto.randomUUID(), user.id, tokenHash)
    .run();

  const isHttps = c.req.url.startsWith("https://");
  const cookieFlags = `Path=/; HttpOnly; SameSite=Lax; Max-Age=1209600${isHttps ? "; Secure" : ""}`;
  return c.json(
    {
      token: rawToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        plan: user.plan,
        credits_remaining: user.credits_remaining,
        scans_used: user.scans_used,
        scans_limit: user.scans_limit,
        plan_expires_at: user.plan_expires_at ?? null,
      },
    },
    200,
    {
      "Set-Cookie": `whzy_session=${encodeURIComponent(rawToken)}; ${cookieFlags}`,
    }
  );
});

app.post("/api/auth/logout", async (c) => {
  const token = parseSessionToken(c.req.raw);
  if (token && c.env.DB) {
    const tokenHash = await sha256Hex(token);
    await c.env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
  }
  return c.json(
    { ok: true },
    200,
    { "Set-Cookie": "whzy_session=; Path=/; HttpOnly; Max-Age=0" }
  );
});

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!local || !domain) return "***";
  if (local.length <= 2) return `${local[0] || "*"}***@${domain}`;
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

async function sendResetOtpEmail(env: Env, toEmail: string, otp: string): Promise<boolean> {
  const fromEmail = cleanSecret(env.MAIL_FROM) || SUPPORT_EMAIL;
  const subject = "whzy-scanner Password Reset Code";
  const html = `<p>Your <strong>whzy-scanner</strong> password reset code is:</p><h2 style="letter-spacing:4px;">${otp}</h2><p>This code expires in 15 minutes. If you did not request this, ignore this email.</p>`;

  const brevoKey = cleanSecret(env.BREVO_API_KEY);
  if (brevoKey) {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": brevoKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sender: { name: "whzy-scanner", email: fromEmail },
        to: [{ email: toEmail }],
        subject,
        htmlContent: html,
      }),
    });
    return res.ok;
  }

  const resendKey = cleanSecret(env.RESEND_API_KEY);
  if (resendKey) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: `whzy-scanner <${fromEmail}>`,
        to: [toEmail],
        subject,
        html,
      }),
    });
    return res.ok;
  }

  const mailWebhookUrl = cleanSecret(env.MAIL_WEBHOOK_URL);
  if (mailWebhookUrl) {
    const res = await fetch(mailWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: cleanSecret(env.MAIL_WEBHOOK_SECRET),
        to: toEmail,
        subject,
        html,
      }),
    });
    if (!res.ok) return false;
    const data = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    if (data && data.ok === false) return false;
    return true;
  }

  return false;
}

app.post("/api/auth/forgot-password", async (c) => {
  const ip = getClientIp(c.req.raw);
  const rl = await checkRateLimit(c.env.LIMITS, `pwreset_ip:${ip}`, 5, 900);
  if (!rl.allowed) {
    return c.json({ error: "Too many reset requests. Please wait 15 minutes." }, 429);
  }

  const body = (await c.req.json().catch(() => ({}))) as { email?: string };
  const email = (body.email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(email)) {
    return c.json({ error: "Please enter a valid email address (for example: name@gmail.com)." }, 400);
  }

  const hasMailer = Boolean(
    cleanSecret(c.env.BREVO_API_KEY) ||
      cleanSecret(c.env.RESEND_API_KEY) ||
      cleanSecret(c.env.MAIL_WEBHOOK_URL)
  );
  if (!hasMailer) {
    return c.json(
      {
        error: `Automated reset email is not active yet. Email ${SUPPORT_EMAIL} from your registered address (or send your Razorpay Payment ID) for instant account recovery.`,
        emailResetConfigured: false,
        supportEmail: SUPPORT_EMAIL,
      },
      503
    );
  }

  const user = await c.env.DB.prepare(`SELECT id, email FROM users WHERE email = ?`)
    .bind(email)
    .first<{ id: string; email: string }>();

  if (user) {
    const rand = new Uint32Array(1);
    crypto.getRandomValues(rand);
    const otp = String(100000 + (rand[0] % 900000));
    const codeHash = await sha256Hex(`${email}:${otp}`);
    await c.env.LIMITS.put(
      `pwreset:${email}`,
      JSON.stringify({ codeHash, attempts: 0 }),
      { expirationTtl: 900 }
    );
    const sent = await sendResetOtpEmail(c.env, user.email, otp);
    if (!sent) {
      return c.json({ error: `Could not deliver reset email right now. Contact ${SUPPORT_EMAIL}.` }, 502);
    }
  }

  return c.json({
    ok: true,
    message: "If that email is registered, a 6-digit reset code has been sent (valid for 15 minutes).",
  });
});

app.post("/api/auth/reset-password", async (c) => {
  const ip = getClientIp(c.req.raw);
  const rl = await checkRateLimit(c.env.LIMITS, `pwverify_ip:${ip}`, 10, 900);
  if (!rl.allowed) {
    return c.json({ error: "Too many attempts. Please wait 15 minutes." }, 429);
  }

  const body = (await c.req.json().catch(() => ({}))) as {
    email?: string;
    otp?: string;
    newPassword?: string;
  };
  const email = (body.email || "").trim().toLowerCase();
  const otp = (body.otp || "").trim();
  const newPassword = body.newPassword || "";

  if (!EMAIL_RE.test(email)) {
    return c.json({ error: "Valid email address required." }, 400);
  }
  if (!/^\d{6}$/.test(otp)) {
    return c.json({ error: "Enter the 6-digit verification code from your email." }, 400);
  }
  if (newPassword.length < 8) {
    return c.json({ error: "New password must be at least 8 characters long." }, 400);
  }

  const kvKey = `pwreset:${email}`;
  const stored = (await c.env.LIMITS.get(kvKey, "json")) as {
    codeHash?: string;
    attempts?: number;
  } | null;

  if (!stored?.codeHash) {
    return c.json({ error: "Reset code expired or not found. Request a new code." }, 400);
  }

  const actualHash = await sha256Hex(`${email}:${otp}`);
  if (!timingSafeEqualHex(stored.codeHash, actualHash)) {
    const nextAttempts = (stored.attempts || 0) + 1;
    if (nextAttempts >= 5) {
      await c.env.LIMITS.delete(kvKey);
      return c.json({ error: "Too many wrong codes. Please request a new reset code." }, 400);
    }
    await c.env.LIMITS.put(
      kvKey,
      JSON.stringify({ codeHash: stored.codeHash, attempts: nextAttempts }),
      { expirationTtl: 900 }
    );
    return c.json({ error: "Incorrect reset code. Check your email and try again." }, 400);
  }

  const user = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`)
    .bind(email)
    .first<{ id: string }>();
  if (!user) {
    return c.json({ error: "Account not found." }, 404);
  }

  const newHash = await hashPassword(newPassword);
  await c.env.DB.prepare(
    `UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`
  )
    .bind(newHash, user.id)
    .run();
  await c.env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(user.id).run();
  await c.env.LIMITS.delete(kvKey);

  return c.json({ ok: true, message: "Password updated. You can now sign in with your new password." });
});

app.post("/api/auth/change-password", async (c) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) return c.json({ error: "Sign in required." }, 401);

  const body = (await c.req.json().catch(() => ({}))) as {
    currentPassword?: string;
    newPassword?: string;
  };
  if (!body.currentPassword || (body.newPassword || "").length < 8) {
    return c.json({ error: "Current password and a new 8+ character password are required." }, 400);
  }

  const row = await c.env.DB.prepare(`SELECT id, password_hash FROM users WHERE id = ?`)
    .bind(user.id)
    .first<{ id: string; password_hash: string }>();
  if (!row || !(await verifyPassword(body.currentPassword, row.password_hash))) {
    return c.json({ error: "Current password is incorrect." }, 401);
  }

  const nextHash = await hashPassword(body.newPassword!);
  await c.env.DB.prepare(
    `UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`
  )
    .bind(nextHash, user.id)
    .run();

  return c.json({ ok: true, message: "Password changed successfully." });
});

app.post("/api/auth/recover-by-payment", async (c) => {
  const ip = getClientIp(c.req.raw);
  const rl = await checkRateLimit(c.env.LIMITS, `paylookup:${ip}`, 8, 900);
  if (!rl.allowed) {
    return c.json({ error: "Rate limit exceeded. Wait 15 minutes." }, 429);
  }

  const body = (await c.req.json().catch(() => ({}))) as { paymentId?: string };
  const pid = (body.paymentId || "").trim();
  if (pid.length < 8) {
    return c.json({ error: "Enter a valid Razorpay Payment ID (pay_...) or Order ID (order_...)." }, 400);
  }

  const row = await c.env.DB.prepare(
    `SELECT customer_email, plan_id FROM payments WHERE provider_payment_id = ? AND status = 'paid'`
  )
    .bind(pid)
    .first<{ customer_email: string; plan_id: string }>();

  if (!row?.customer_email) {
    return c.json(
      {
        error: `No paid record found for that ID. If you need help finding your email, contact ${SUPPORT_EMAIL}.`,
      },
      404
    );
  }

  return c.json({
    ok: true,
    maskedEmail: maskEmail(row.customer_email),
    planId: row.plan_id,
  });
});

app.get("/api/auth/me", async (c) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  const maxFree = defaultFreeScans(c.env);
  const quota = user
    ? {
        plan: user.plan,
        scans_used: user.scans_used,
        scans_limit: user.scans_limit,
        scans_remaining: Math.max(0, user.scans_limit - user.scans_used),
        credits_remaining: user.credits_remaining,
        plan_expires_at: user.plan_expires_at ?? null,
      }
    : {
        plan: "free",
        scans_used: 0,
        scans_limit: maxFree,
        scans_remaining: maxFree,
        credits_remaining: null,
        plan_expires_at: null,
      };
  return c.json({ user, quota, currency_hint: detectCurrencyHint(c.req.raw) });
});

// ---------------------------------------------------------------------------
// Pricing & Plan Management (International USD + India INR)
// ---------------------------------------------------------------------------
function cleanSecret(val?: string): string {
  return (val || "").trim().replace(/^["']|["']$/g, "").trim();
}

app.get("/api/billing/plans", (c) => {
  const keyId = cleanSecret(c.env.RAZORPAY_KEY_ID);
  const keySecret = cleanSecret(c.env.RAZORPAY_KEY_SECRET);
  return c.json({
    free: PLANS.free,
    plans: PAID_PLAN_LIST,
    currency_hint: detectCurrencyHint(c.req.raw),
    demo_billing: c.env.ALLOW_DEMO_BILLING === "true",
    razorpay_enabled: Boolean(keyId && keySecret),
  });
});

async function grantPlanEntitlement(params: {
  env: Env;
  userId: string;
  customerEmail: string;
  planId: PlanId;
  provider: string;
  providerPaymentId: string;
  currency: "USD" | "INR";
  amountMinor: number;
}): Promise<boolean> {
  const { env, userId, customerEmail, planId, provider, providerPaymentId, currency, amountMinor } =
    params;
  const plan = PLANS[planId];
  const existing = await env.DB.prepare(
    `SELECT id FROM payments WHERE provider_payment_id = ? AND status = 'paid'`
  )
    .bind(providerPaymentId)
    .first<{ id: string }>();
  if (existing) return false;

  const days = plan.durationDays ?? 30;
  const expiresExpr = `datetime('now', '+${days} days')`;

  await env.DB.prepare(
    `UPDATE users
     SET plan = ?, scans_used = 0, scans_limit = ?,
         credits_remaining = credits_remaining + ?,
         plan_expires_at = ${expiresExpr},
         updated_at = datetime('now')
     WHERE id = ?`
  )
    .bind(plan.id, plan.scansLimit, plan.aiCredits, userId)
    .run();

  await env.DB.prepare(
    `INSERT INTO payments (id, user_id, customer_email, provider, provider_payment_id, plan_id, amount_minor, currency, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paid')`
  )
    .bind(crypto.randomUUID(), userId, customerEmail, provider, providerPaymentId, plan.id, amountMinor, currency)
    .run();

  await env.DB.prepare(
    `INSERT INTO credit_ledger (id, user_id, delta, reason) VALUES (?, ?, ?, ?)`
  )
    .bind(crypto.randomUUID(), userId, plan.aiCredits, `plan_${plan.id}`)
    .run();

  return true;
}

app.post("/api/billing/demo-subscribe", async (c) => {
  if (c.env.ALLOW_DEMO_BILLING !== "true") {
    return c.json({ error: "Demo billing disabled in production; use payment checkout." }, 403);
  }
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) {
    return c.json({ error: "Please sign in first before activating a plan." }, 401);
  }
  const body = (await c.req.json().catch(() => ({}))) as { planId?: PlanId; currency?: "USD" | "INR" };
  const planId = body.planId;
  if (!planId || !(planId in PLANS) || planId === "free") {
    return c.json({ error: "Valid paid planId required (scans_monthly, basic_weekly, premium_monthly)." }, 400);
  }
  const plan = PLANS[planId];
  const currency = body.currency === "INR" ? "INR" : "USD";
  const amountMinor = (currency === "INR" ? plan.priceInr : plan.priceUsd) * 100;

  await grantPlanEntitlement({
    env: c.env,
    userId: user.id,
    customerEmail: user.email,
    planId: plan.id,
    provider: "sandbox_demo",
    providerPaymentId: `demo_${crypto.randomUUID()}`,
    currency,
    amountMinor,
  });

  const updatedUser = await getAuthenticatedUser(c.req.raw, c.env);
  return c.json({ ok: true, user: updatedUser, plan });
});

app.post("/api/billing/razorpay/order", async (c) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) {
    return c.json({ error: "Please sign in first before purchasing a plan." }, 401);
  }
  const keyId = cleanSecret(c.env.RAZORPAY_KEY_ID);
  const keySecret = cleanSecret(c.env.RAZORPAY_KEY_SECRET);
  if (!keyId || !keySecret) {
    return c.json({ error: "Razorpay keys are not configured yet." }, 503);
  }
  if (!keyId.startsWith("rzp_")) {
    return c.json(
      {
        error:
          "RAZORPAY_KEY_ID does not start with rzp_live_ or rzp_test_. Check if Key ID and Key Secret were swapped in Cloudflare Secrets.",
      },
      502
    );
  }

  const body = (await c.req.json().catch(() => ({}))) as { planId?: PlanId; currency?: "USD" | "INR" };
  const planId = body.planId;
  if (!planId || !(planId in PLANS) || planId === "free") {
    return c.json({ error: "Valid paid planId required." }, 400);
  }
  const plan = PLANS[planId];
  const currency: "INR" | "USD" = body.currency === "USD" ? "USD" : "INR";
  const amountMinor = (currency === "INR" ? plan.priceInr : plan.priceUsd) * 100;

  const rzpRes = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${keyId}:${keySecret}`)}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount: amountMinor,
      currency,
      receipt: `whzy_${Date.now()}_${user.id.slice(0, 8)}`,
      notes: {
        user_id: user.id,
        customer_email: user.email,
        plan_id: plan.id,
      },
    }),
  });

  const rzpData = (await rzpRes.json().catch(() => ({}))) as {
    id?: string;
    amount?: number;
    currency?: string;
    error?: { description?: string };
  };
  if (!rzpRes.ok || !rzpData.id) {
    const rawMsg = rzpData.error?.description || "Failed to initialize Razorpay order.";
    const hint = /auth/i.test(rawMsg)
      ? ` (Key prefix: ${keyId.slice(0, 12)}... — ensure RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are from the same active Razorpay key pair without extra quotes/spaces)`
      : "";
    return c.json({ error: `${rawMsg}${hint}` }, 502);
  }

  await c.env.DB.prepare(
    `INSERT INTO payments (id, user_id, customer_email, provider, provider_payment_id, plan_id, amount_minor, currency, status)
     VALUES (?, ?, ?, 'razorpay_order', ?, ?, ?, ?, 'created')`
  )
    .bind(crypto.randomUUID(), user.id, user.email, rzpData.id, plan.id, amountMinor, currency)
    .run();

  return c.json({
    order_id: rzpData.id,
    amount: rzpData.amount ?? amountMinor,
    currency: rzpData.currency ?? currency,
    key_id: keyId,
    plan,
    customer: { email: user.email, name: user.name || "Customer" },
  });
});

app.post("/api/billing/razorpay/verify", async (c) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) {
    return c.json({ error: "Please sign in first." }, 401);
  }
  const keySecret = cleanSecret(c.env.RAZORPAY_KEY_SECRET);
  if (!keySecret) {
    return c.json({ error: "Razorpay secret not configured." }, 503);
  }

  const body = (await c.req.json().catch(() => ({}))) as {
    razorpay_order_id?: string;
    razorpay_payment_id?: string;
    razorpay_signature?: string;
    planId?: PlanId;
    currency?: "USD" | "INR";
  };

  if (!body.razorpay_order_id || !body.razorpay_payment_id || !body.razorpay_signature) {
    return c.json({ error: "Missing Razorpay payment confirmation fields." }, 400);
  }
  const planId = body.planId;
  if (!planId || !(planId in PLANS) || planId === "free") {
    return c.json({ error: "Valid paid planId required." }, 400);
  }

  const expectedSig = await hmacSha256Hex(
    keySecret,
    `${body.razorpay_order_id}|${body.razorpay_payment_id}`
  );
  if (!timingSafeEqualHex(expectedSig, body.razorpay_signature.trim().toLowerCase())) {
    return c.json({ error: "Invalid Razorpay payment signature." }, 400);
  }

  const plan = PLANS[planId];
  const currency: "INR" | "USD" = body.currency === "USD" ? "USD" : "INR";
  const amountMinor = (currency === "INR" ? plan.priceInr : plan.priceUsd) * 100;

  await grantPlanEntitlement({
    env: c.env,
    userId: user.id,
    customerEmail: user.email,
    planId: plan.id,
    provider: "razorpay",
    providerPaymentId: body.razorpay_payment_id,
    currency,
    amountMinor,
  });

  const updatedUser = await getAuthenticatedUser(c.req.raw, c.env);
  return c.json({ ok: true, user: updatedUser, plan });
});

app.post("/api/billing/razorpay/webhook", async (c) => {
  const secret = (c.env.RAZORPAY_WEBHOOK_SECRET || c.env.RAZORPAY_KEY_SECRET || "").trim();
  if (!secret) return c.json({ error: "Webhook secret missing." }, 503);

  const signature = (c.req.header("x-razorpay-signature") || "").trim().toLowerCase();
  const rawBody = await c.req.text();
  const expectedSig = await hmacSha256Hex(secret, rawBody);
  if (!timingSafeEqualHex(expectedSig, signature)) {
    return c.json({ error: "Invalid webhook signature." }, 400);
  }

  const event = JSON.parse(rawBody) as {
    event?: string;
    payload?: {
      payment?: {
        entity?: {
          id?: string;
          amount?: number;
          currency?: string;
          email?: string;
          notes?: { user_id?: string; customer_email?: string; plan_id?: string };
        };
      };
    };
  };

  if (event.event === "payment.captured" || event.event === "order.paid") {
    const p = event.payload?.payment?.entity;
    const planId = p?.notes?.plan_id as PlanId | undefined;
    if (p?.id && planId && planId in PLANS && planId !== "free") {
      let userId = p.notes?.user_id || "";
      const customerEmail = (p.notes?.customer_email || p.email || "").trim().toLowerCase();
      if (!userId && customerEmail) {
        const u = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`)
          .bind(customerEmail)
          .first<{ id: string }>();
        if (u) userId = u.id;
      }
      if (userId) {
        await grantPlanEntitlement({
          env: c.env,
          userId,
          customerEmail,
          planId,
          provider: "razorpay_webhook",
          providerPaymentId: p.id,
          currency: p.currency === "USD" ? "USD" : "INR",
          amountMinor: p.amount ?? PLANS[planId].priceInr * 100,
        });
      }
    }
  }
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// One-Click JD URL Fetcher (Zero LLM calls, KV cached)
// ---------------------------------------------------------------------------
app.post("/api/jd/fetch-url", async (c) => {
  const ip = getClientIp(c.req.raw);
  const rl = await checkRateLimit(c.env.LIMITS, `jdurl:${ip}`, 15, 60);
  if (!rl.allowed) return c.json({ error: "Rate limit exceeded. Wait a minute." }, 429);

  const body = (await c.req.json().catch(() => ({}))) as { url?: string };
  if (!body.url) return c.json({ error: "URL is required." }, 400);

  try {
    const res = await fetchJobDescriptionFromUrl(body.url, c.env.JD_CACHE);
    return c.json(res);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Failed to fetch URL." }, 400);
  }
});

// ---------------------------------------------------------------------------
// Core Free Analysis (Zero External LLM Key Drain + Optional Workers AI Embeddings)
// ---------------------------------------------------------------------------
app.post("/api/analyze", async (c) => {
  const ip = getClientIp(c.req.raw);
  const rl = await checkRateLimit(c.env.LIMITS, `analyze:${ip}`, 40, 60);
  if (!rl.allowed) return c.json({ error: "Too many analyze requests." }, 429);

  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) {
    return c.json(
      {
        error: "Please Sign In or Create a Free Account with your email first to scan your resume (includes 3 free scans).",
        loginRequired: true,
      },
      401
    );
  }

  const body = (await c.req.json().catch(() => ({}))) as {
    resumeText?: string;
    jobDescription?: string;
    multiColumnSuspected?: boolean;
    pageCount?: number;
    useSemantic?: boolean;
    turnstileToken?: string;
  };

  const okTurnstile = await verifyTurnstile(body.turnstileToken, ip, c.env);
  if (!okTurnstile) return c.json({ error: "Bot check failed." }, 403);

  const resumeText = (body.resumeText || "").trim();
  const jdText = (body.jobDescription || "").trim();
  if (resumeText.length < 40) {
    return c.json({ error: "Resume text is empty or too short." }, 400);
  }
  if (jdText.length < 20) {
    return c.json({ error: "Please paste a job description (at least 20 characters)." }, 400);
  }

  const [resumeHash, jdHash] = await Promise.all([
    sha256Hex(resumeText),
    sha256Hex(jdText),
  ]);

  const scanGate = await checkAndConsumeScan({
    user,
    resumeHash,
    jdHash,
    env: c.env,
  });
  if (!scanGate.allowed) {
    return c.json(
      { error: scanGate.error, upgradeRequired: true, quota: scanGate.quota },
      402
    );
  }

  // Cache JD parse + role detection in KV so identical JDs are never re-parsed
  const jdCacheKey = `jd:${jdHash}`;
  let cachedJd = false;
  let jobKeywords: ParsedJD;
  let roleResult: RoleDetectionResult;

  const kvHit = c.env.JD_CACHE ? await c.env.JD_CACHE.get(jdCacheKey, "json") : null;
  if (kvHit && typeof kvHit === "object") {
    const parsedHit = kvHit as { jobKeywords: ParsedJD; roleResult: RoleDetectionResult };
    jobKeywords = parsedHit.jobKeywords;
    roleResult = parsedHit.roleResult;
    cachedJd = true;
  } else {
    jobKeywords = parseJobDescription(jdText);
    roleResult = detectRole(jdText);
    if (c.env.JD_CACHE) {
      await c.env.JD_CACHE.put(
        jdCacheKey,
        JSON.stringify({ jobKeywords, roleResult }),
        { expirationTtl: 60 * 60 * 24 * 30 }
      );
    }
  }

  const parsedResume = parseResumeText(resumeText);
  const allJdSkills = Array.from(
    new Set([...jobKeywords.must_have, ...jobKeywords.nice_to_have])
  );
  const skillBuckets = classifySkills(
    allJdSkills,
    parsedResume.skills_full,
    parsedResume.skills_in_skills_section
  );

  // Semantic embeddings run on Cloudflare Workers AI (cached in KV) only if signed in or requested
  const semantic01 =
    body.useSemantic !== false && user
      ? await computeSemanticScoreWithWorkersAI(parsedResume.text, jdText, c.env)
      : null;

  const scoreData = calculateEnhancedAtsScore({
    resumeSkills: parsedResume.skills_full,
    mustHave: jobKeywords.must_have,
    niceToHave: jobKeywords.nice_to_have,
    archetypeData: roleResult.archetype_data,
    resumeText: parsedResume.text,
    jdText,
    semanticScore01: semantic01,
    skillBuckets,
  });

  const parseability = auditParseability(parsedResume, {
    multiColumnSuspected: body.multiColumnSuspected,
    pageCount: body.pageCount,
  });

  const experienceAudit = auditExperienceYears(
    parsedResume.text,
    jobKeywords.min_years_required,
    parsedResume.sections.experience
  );

  const deterministicTips = generateDeterministicTips(
    skillBuckets,
    jobKeywords.job_title,
    jobKeywords.min_years_required
  );

  const response: AnalyzeResponse = {
    jd_hash: jdHash,
    resume_hash: resumeHash,
    cached_jd: cachedJd,
    resume_summary: {
      skills_heading_found: parsedResume.skills_heading_found,
      skills_heading_label: parsedResume.skills_heading_label,
      skills_section_warning: parsedResume.skills_section_warning,
      quality: parsedResume.quality,
      summary_text: parsedResume.sections.summary,
      bullets: parsedResume.bullets,
      skills_full: parsedResume.skills_full,
      skills_in_skills_section: parsedResume.skills_in_skills_section,
    },
    job_keywords: jobKeywords,
    role_result: roleResult,
    score_data: scoreData,
    skill_buckets: skillBuckets,
    parseability,
    experience_audit: experienceAudit,
    deterministic_tips: deterministicTips,
    quota: scanGate.quota,
  };

  return c.json(response);
});

// ---------------------------------------------------------------------------
// AI Provider Diagnostics (Local dev / Signed-in / BYOK, rate-limited)
// ---------------------------------------------------------------------------
app.post("/api/ai/test", async (c) => {
  const ip = getClientIp(c.req.raw);
  const rl = await checkRateLimit(c.env.LIMITS, `testai:${ip}`, 8, 60);
  if (!rl.allowed) return c.json({ error: "Rate limit exceeded. Wait a minute." }, 429);

  const byok = getBYOK(c.req.raw);
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  const hostname = new URL(c.req.url).hostname;
  const isLocal = hostname === "127.0.0.1" || hostname === "localhost";

  if (!isLocal && !user && !byok) {
    return c.json({ error: "Sign in or provide a BYOK key to test AI providers." }, 401);
  }

  const results = await testAiProviders(c.env, byok);
  return c.json({
    ok: results.some((r) => r.ok),
    results,
  });
});

// ---------------------------------------------------------------------------
// Explicit On-Demand AI Actions (Protected by Auth + Credits OR BYOK + KV Cache)
// ---------------------------------------------------------------------------
app.post("/api/ai/tailor-full-resume", async (c) => {
  const gate = await authorizeAiRequest(c.req.raw, c.env);
  if (!gate.ok) {
    return c.json({ error: gate.error, upgradeRequired: gate.upgradeRequired }, gate.status);
  }
  const { user, byok } = gate;

  const body = (await c.req.json().catch(() => ({}))) as {
    existingSummary?: string;
    bullets?: string[];
    jobTitle?: string;
    matchedSkills?: string[];
    optimizableSkills?: string[];
    mustHaveSkills?: string[];
    estimatedYears?: number | null;
    jdContext?: string;
    targetPages?: 1 | "full";
  };

  const result = await tailorFullResume({
    existingSummary: (body.existingSummary || "").trim(),
    bullets: body.bullets || [],
    jobTitle: (body.jobTitle || "Technical Role").trim(),
    matchedSkills: body.matchedSkills || [],
    optimizableSkills: body.optimizableSkills || [],
    mustHaveSkills: body.mustHaveSkills || [],
    estimatedYears: body.estimatedYears ?? null,
    jdContext: (body.jdContext || "").trim(),
    targetPages: body.targetPages === "full" ? "full" : 1,
    env: c.env,
    byok,
  });

  let creditsRemaining = user?.credits_remaining ?? null;
  if (!byok && user && !result.cached && result.provider !== "local-fallback") {
    const remaining = await consumeCredit(user.id, "tailor_full_resume", c.env);
    if (remaining === null) {
      return c.json(
        { error: "Out of AI credits. Use BYOK mode in Settings to continue with your own key." },
        402
      );
    }
    creditsRemaining = remaining;
  }

  return c.json({ ...result, credits_remaining: creditsRemaining });
});

app.post("/api/ai/tailor-bullet", async (c) => {
  const gate = await authorizeAiRequest(c.req.raw, c.env);
  if (!gate.ok) {
    return c.json({ error: gate.error, upgradeRequired: gate.upgradeRequired }, gate.status);
  }
  const { user, byok } = gate;

  const body = (await c.req.json().catch(() => ({}))) as {
    bullet?: string;
    targetSkill?: string;
    jobTitle?: string;
    jdContext?: string;
  };
  if (!body.bullet || !body.targetSkill) {
    return c.json({ error: "bullet and targetSkill are required." }, 400);
  }

  let creditsRemaining = user?.credits_remaining ?? null;
  const result = await tailorExperienceBullet({
    bullet: body.bullet.trim(),
    targetSkill: body.targetSkill.trim(),
    jobTitle: (body.jobTitle || "Technical Role").trim(),
    jdContext: (body.jdContext || "").trim(),
    env: c.env,
    byok,
  });

  // Only deduct a credit on uncached server-key / Workers-AI generations
  if (!byok && user && !result.cached && result.provider !== "local-fallback") {
    const remaining = await consumeCredit(user.id, "tailor_bullet", c.env);
    if (remaining === null) {
      return c.json(
        { error: "Out of AI credits. Use BYOK mode in Settings to continue with your own key." },
        402
      );
    }
    creditsRemaining = remaining;
  }

  return c.json({ ...result, credits_remaining: creditsRemaining });
});

app.post("/api/ai/tailor-summary", async (c) => {
  const gate = await authorizeAiRequest(c.req.raw, c.env);
  if (!gate.ok) {
    return c.json({ error: gate.error, upgradeRequired: gate.upgradeRequired }, gate.status);
  }
  const { user, byok } = gate;

  const body = (await c.req.json().catch(() => ({}))) as {
    existingSummary?: string;
    jobTitle?: string;
    matchedSkills?: string[];
    optimizableSkills?: string[];
    estimatedYears?: number | null;
    jdContext?: string;
  };

  const result = await tailorProfessionalSummary({
    existingSummary: (body.existingSummary || "").trim(),
    jobTitle: (body.jobTitle || "Technical Role").trim(),
    matchedSkills: body.matchedSkills || [],
    optimizableSkills: body.optimizableSkills || [],
    estimatedYears: body.estimatedYears ?? null,
    jdContext: (body.jdContext || "").trim(),
    env: c.env,
    byok,
  });

  let creditsRemaining = user?.credits_remaining ?? null;
  if (!byok && user && !result.cached && result.provider !== "local-fallback") {
    const remaining = await consumeCredit(user.id, "tailor_summary", c.env);
    if (remaining === null) {
      return c.json(
        { error: "Out of AI credits. Use BYOK mode in Settings to continue with your own key." },
        402
      );
    }
    creditsRemaining = remaining;
  }

  return c.json({ ...result, credits_remaining: creditsRemaining });
});

app.post("/api/ai/cover-letter", async (c) => {
  const gate = await authorizeAiRequest(c.req.raw, c.env);
  if (!gate.ok) {
    return c.json({ error: gate.error, upgradeRequired: gate.upgradeRequired }, gate.status);
  }
  const { user, byok } = gate;

  const body = (await c.req.json().catch(() => ({}))) as {
    candidateName?: string;
    resumeExcerpt?: string;
    jobTitle?: string;
    company?: string;
    matchedSkills?: string[];
    atsScore?: number;
  };
  if (!body.resumeExcerpt) {
    return c.json({ error: "resumeExcerpt is required." }, 400);
  }

  const result = await generateCoverLetterAndOutreach({
    candidateName: body.candidateName || "Candidate",
    resumeExcerpt: body.resumeExcerpt,
    jobTitle: body.jobTitle || "Technical Role",
    company: body.company || "Hiring Team",
    matchedSkills: body.matchedSkills || [],
    atsScore: body.atsScore || 0,
    env: c.env,
    byok,
  });

  let creditsRemaining = user?.credits_remaining ?? null;
  if (!byok && user && !result.cached && result.provider !== "local-fallback") {
    const remaining = await consumeCredit(user.id, "cover_letter", c.env);
    if (remaining === null) {
      return c.json(
        { error: "Out of AI credits. Use BYOK mode in Settings to continue with your own key." },
        402
      );
    }
    creditsRemaining = remaining;
  }

  return c.json({ ...result, credits_remaining: creditsRemaining });
});

// ---------------------------------------------------------------------------
// Resume Variants Vault (D1 + R2)
// ---------------------------------------------------------------------------
app.get("/api/vault/resumes", async (c) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) return c.json({ error: "Authentication required." }, 401);

  const rows = await c.env.DB.prepare(
    `SELECT id, label, role_family, file_name, mime_type, text_hash, is_master, created_at
     FROM resumes WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`
  )
    .bind(user.id)
    .all();

  return c.json({ resumes: rows.results || [] });
});

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

app.post("/api/vault/resumes", async (c) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) return c.json({ error: "Authentication required." }, 401);

  const form = await c.req.formData();
  const file = form.get("file");
  const label = String(form.get("label") || "Master Resume").trim();
  const roleFamily = String(form.get("role_family") || "generic").trim();
  const extractedText = String(form.get("extracted_text") || "").trim();
  const isMaster = String(form.get("is_master") || "0") === "1" ? 1 : 0;

  if (!file || typeof file === "string") {
    return c.json({ error: "Resume file is required." }, 400);
  }
  const uploadedFile = file as unknown as {
    name: string;
    size: number;
    type: string;
    arrayBuffer: () => Promise<ArrayBuffer>;
  };
  const maxBytes = c.env.RESUMES_BUCKET ? 5 * 1024 * 1024 : 750 * 1024;
  if (uploadedFile.size > maxBytes) {
    return c.json(
      {
        error: c.env.RESUMES_BUCKET
          ? "File exceeds 5MB limit."
          : "File exceeds 750KB D1 Vault limit (enable Cloudflare R2 for files up to 5MB).",
      },
      400
    );
  }

  const id = crypto.randomUUID();
  const ext = uploadedFile.name.split(".").pop()?.toLowerCase() || "pdf";
  const buffer = await uploadedFile.arrayBuffer();
  let r2Key = `d1:${id}.${ext}`;
  let fileBase64 = "";

  if (c.env.RESUMES_BUCKET) {
    r2Key = `resumes/${user.id}/${id}.${ext}`;
    await c.env.RESUMES_BUCKET.put(r2Key, buffer, {
      httpMetadata: { contentType: uploadedFile.type || "application/octet-stream" },
    });
  } else {
    fileBase64 = arrayBufferToBase64(buffer);
  }

  const textHash = await sha256Hex(extractedText || uploadedFile.name);
  await c.env.DB.prepare(
    `INSERT INTO resumes (id, user_id, label, role_family, file_name, mime_type, r2_key, file_base64, text_hash, extracted_text, is_master)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      user.id,
      label,
      roleFamily,
      uploadedFile.name,
      uploadedFile.type || "application/octet-stream",
      r2Key,
      fileBase64,
      textHash,
      extractedText.slice(0, 50_000),
      isMaster
    )
    .run();

  return c.json({ id, label, role_family: roleFamily, file_name: uploadedFile.name, is_master: isMaster }, 201);
});

app.get("/api/vault/resumes/:id/download", async (c) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) return c.json({ error: "Authentication required." }, 401);

  const id = c.req.param("id");
  const row = await c.env.DB.prepare(
    `SELECT file_name, mime_type, r2_key, file_base64 FROM resumes WHERE id = ? AND user_id = ?`
  )
    .bind(id, user.id)
    .first<{ file_name: string; mime_type: string; r2_key: string; file_base64?: string }>();

  if (!row) return c.json({ error: "Resume not found." }, 404);

  const headers = {
    "Content-Type": row.mime_type,
    "Content-Disposition": `attachment; filename="${row.file_name.replace(/"/g, "")}"`,
  };

  if (row.r2_key.startsWith("d1:") || !c.env.RESUMES_BUCKET) {
    if (!row.file_base64) return c.json({ error: "Stored file missing." }, 404);
    const bytes = base64ToUint8Array(row.file_base64);
    return new Response(bytes as unknown as BodyInit, { headers });
  }

  const obj = await c.env.RESUMES_BUCKET.get(row.r2_key);
  if (!obj) return c.json({ error: "Stored file missing." }, 404);
  return new Response(obj.body, { headers });
});

app.delete("/api/vault/resumes/:id", async (c) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) return c.json({ error: "Authentication required." }, 401);

  const id = c.req.param("id");
  const row = await c.env.DB.prepare(
    `SELECT r2_key FROM resumes WHERE id = ? AND user_id = ?`
  )
    .bind(id, user.id)
    .first<{ r2_key: string }>();
  if (!row) return c.json({ error: "Resume not found." }, 404);

  if (c.env.RESUMES_BUCKET && !row.r2_key.startsWith("d1:")) {
    await c.env.RESUMES_BUCKET.delete(row.r2_key);
  }
  await c.env.DB.prepare(`DELETE FROM resumes WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Application Tracker (D1)
// ---------------------------------------------------------------------------
app.get("/api/vault/applications", async (c) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) return c.json({ error: "Authentication required." }, 401);

  const rows = await c.env.DB.prepare(
    `SELECT id, resume_id, company, job_title, jd_url, role_archetype, score_before, score_after, status, notes, created_at, updated_at
     FROM applications WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`
  )
    .bind(user.id)
    .all();

  return c.json({ applications: rows.results || [] });
});

app.post("/api/vault/applications", async (c) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) return c.json({ error: "Authentication required." }, 401);

  const body = (await c.req.json().catch(() => ({}))) as {
    resume_id?: string | null;
    company?: string;
    job_title?: string;
    jd_url?: string;
    jd_hash?: string;
    role_archetype?: string;
    score_before?: number;
    score_after?: number;
    status?: string;
    notes?: string;
  };

  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    `INSERT INTO applications (id, user_id, resume_id, company, job_title, jd_url, jd_hash, role_archetype, score_before, score_after, status, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      user.id,
      body.resume_id || null,
      (body.company || "Company").trim(),
      (body.job_title || "Technical Role").trim(),
      (body.jd_url || "").trim(),
      (body.jd_hash || "").trim(),
      (body.role_archetype || "generic").trim(),
      body.score_before ?? 0,
      body.score_after ?? body.score_before ?? 0,
      (body.status || "saved").trim(),
      (body.notes || "").trim()
    )
    .run();

  return c.json({ id }, 201);
});

app.patch("/api/vault/applications/:id", async (c) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) return c.json({ error: "Authentication required." }, 401);

  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as {
    status?: string;
    score_after?: number;
    notes?: string;
  };

  await c.env.DB.prepare(
    `UPDATE applications
     SET status = COALESCE(?, status),
         score_after = COALESCE(?, score_after),
         notes = COALESCE(?, notes),
         updated_at = datetime('now')
     WHERE id = ? AND user_id = ?`
  )
    .bind(body.status ?? null, body.score_after ?? null, body.notes ?? null, id, user.id)
    .run();

  return c.json({ ok: true });
});

app.delete("/api/vault/applications/:id", async (c) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) return c.json({ error: "Authentication required." }, 401);

  await c.env.DB.prepare(`DELETE FROM applications WHERE id = ? AND user_id = ?`)
    .bind(c.req.param("id"), user.id)
    .run();
  return c.json({ ok: true });
});

const SUPPORT_EMAIL = "vimalprakashgnesvns@gmail.com";

function renderLegalPage(
  title: string,
  sections: Array<{ heading: string; body: string }>,
  meta: { description?: string; path?: string } = {}
): Response {
  const canonicalUrl = `https://ats-resume.vpixcel.com${meta.path || "/"}`;
  const desc =
    meta.description ||
    "VPixcel ATS Resume & CV Scanner — free ATS keyword compatibility check, 1-page condenser, and AI resume tailoring.";
  const blocks = sections
    .map(
      (s) =>
        `<section style="margin-bottom:20px;">
          <h2 style="font-size:18px;margin:0 0 8px;color:#edf2fb;">${s.heading}</h2>
          <p style="margin:0;color:#b8c4d9;line-height:1.65;">${s.body}</p>
        </section>`
    )
    .join("");
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1.0" />
  <meta name="robots" content="index, follow" />
  <meta name="description" content="${desc}" />
  <link rel="canonical" href="${canonicalUrl}" />
  <link rel="icon" type="image/png" href="https://ats-resume.vpixcel.com/logo_transparent.png" />
  <meta property="og:title" content="${title} — VPixcel ATS Resume Scanner" />
  <meta property="og:description" content="${desc}" />
  <meta property="og:url" content="${canonicalUrl}" />
  <title>${title} — VPixcel ATS Resume Scanner</title>
</head>
<body style="margin:0;background:#0b1120;color:#e2e8f0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;">
  <main style="max-width:780px;margin:40px auto;padding:28px;background:#111a2e;border:1px solid rgba(148,163,184,0.2);border-radius:14px;">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:20px;gap:12px;flex-wrap:wrap;">
      <strong style="font-size:18px;color:#60a5fa;">whzy-scanner</strong>
      <a href="/" style="color:#93c5fd;text-decoration:none;font-size:14px;">← Back to Resume Optimizer</a>
    </div>
    <h1 style="margin:0 0 18px;font-size:26px;color:#ffffff;">${title}</h1>
    ${blocks}
    <hr style="border:none;border-top:1px solid rgba(148,163,184,0.2);margin:24px 0 16px;" />
    <div style="font-size:13px;color:#94a3b8;display:flex;gap:16px;flex-wrap:wrap;">
      <span>Support: <a href="mailto:${SUPPORT_EMAIL}" style="color:#93c5fd;">${SUPPORT_EMAIL}</a></span>
      <a href="/terms" style="color:#93c5fd;">Terms</a>
      <a href="/privacy" style="color:#93c5fd;">Privacy</a>
      <a href="/refund" style="color:#93c5fd;">Refund Policy</a>
      <a href="/contact" style="color:#93c5fd;">Contact</a>
    </div>
  </main>
</body>
</html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

app.get("/terms", () =>
  renderLegalPage("Terms of Service", [
    {
      heading: "1. Service Scope",
      body: "whzy-scanner provides automated ATS keyword scanning, resume structure diagnostics, document formatting, and AI-assisted resume tailoring software delivered digitally online.",
    },
    {
      heading: "2. Account & Pricing",
      body: "Every registered email account receives 3 free ATS scans and 2 free AI tailoring credits prior to any purchase. Paid plans (Scans Monthly, Weekly Pass, and Monthly Pro) unlock expanded scans and AI generation quota bound strictly to the registered email address used at signup.",
    },
    {
      heading: "3. User Responsibility",
      body: "Users remain solely responsible for reviewing and verifying the accuracy of all resume edits, metrics, skills, and cover letters before submitting job applications. Governing law: India.",
    },
    {
      heading: "4. Support",
      body: `For account or billing inquiries, email <a href="mailto:${SUPPORT_EMAIL}" style="color:#93c5fd;">${SUPPORT_EMAIL}</a>.`,
    },
  ], { path: "/terms", description: "Terms of Service for VPixcel ATS Resume & CV Scanner." })
);

app.get("/privacy", () =>
  renderLegalPage("Privacy Policy", [
    {
      heading: "1. Data We Collect",
      body: "When you register, we store your email address, display name, salted password hash, scan quota, and subscription billing records in Cloudflare D1.",
    },
    {
      heading: "2. Resume Processing",
      body: "File text extraction and PDF/DOCX exports run in your browser. Resumes you explicitly save to your private Vault or submit for AI rewriting are associated only with your authenticated account and can be deleted anytime.",
    },
    {
      heading: "3. No Third-Party Data Sale",
      body: `Your resume contents and contact email are never sold or shared with advertisers or data brokers. Privacy requests may be emailed to <a href="mailto:${SUPPORT_EMAIL}" style="color:#93c5fd;">${SUPPORT_EMAIL}</a>.`,
    },
  ], { path: "/privacy", description: "Privacy Policy for VPixcel ATS Resume & CV Scanner." })
);

app.get("/refund", () =>
  renderLegalPage("Refund & Cancellation Policy", [
    {
      heading: "1. Free Trial Before Payment",
      body: "Every account includes 3 free ATS resume scans and 2 free AI credits after email registration so you can fully test ATS scoring, skill gap diagnostics, and formatting before purchasing a paid plan.",
    },
    {
      heading: "2. Strict No-Refund Policy",
      body: "Because digital scan quotas and AI compute credits are provisioned immediately upon payment confirmation after your free 3-scan evaluation, all purchases are final and non-refundable.",
    },
    {
      heading: "3. Billing Exceptions & Cancellation",
      body: `The only exceptions are verified duplicate charges or proven technical non-delivery of paid quota. Contact <a href="mailto:${SUPPORT_EMAIL}" style="color:#93c5fd;">${SUPPORT_EMAIL}</a> within 48 hours with your registered email and payment reference. Subscriptions may be cancelled anytime prior to the next renewal cycle.`,
    },
  ], { path: "/refund", description: "No-Refund & Cancellation Policy for VPixcel ATS Resume & CV Scanner." })
);

app.get("/contact", () =>
  renderLegalPage("Contact & Support", [
    {
      heading: "Email Support",
      body: `For technical assistance, billing queries, duplicate-charge checks, or data deletion requests, reach us at <a href="mailto:${SUPPORT_EMAIL}" style="color:#93c5fd;">${SUPPORT_EMAIL}</a>.`,
    },
    {
      heading: "Response Hours",
      body: "Support inquiries are handled by email Monday through Saturday, typically within 24–48 business hours.",
    },
  ], { path: "/contact", description: "Contact Support for VPixcel ATS Resume & CV Scanner." })
);

app.get("/ats-resume-scanner", () =>
  renderLegalPage(
    "Free ATS Resume Scanner & Keyword Checker (Worldwide)",
    [
      {
        heading: "How ATS Resume Scanning Works",
        body: "Modern Applicant Tracking Systems (Workday, Greenhouse, Lever, iCIMS) parse plain text, section headings, and weighted skill matches before a recruiter reviews your resume. Upload a PDF or DOCX on VPixcel ATS Resume Scanner to get 3 free scans and exact keyword gap analysis.",
      },
      {
        heading: "1-Page Resume Condenser & In-Place Editing",
        body: "Multi-page resumes are automatically flagged. Choose one-click condensation to a clean 1-page ATS PDF or preserve your existing layout without broken tables or overlapping text.",
      },
      {
        heading: "Start Scanning Free",
        body: `<a href="https://ats-resume.vpixcel.com/" style="color:#93c5fd;">Open the ATS Resume Scanner →</a>`,
      },
    ],
    {
      path: "/ats-resume-scanner",
      description:
        "Scan your resume PDF or DOCX against any job description for free. Identify missing ATS skills and boost your score above 75% cleanly.",
    }
  )
);

app.get("/ats-cv-checker", () =>
  renderLegalPage(
    "Global ATS CV Checker — UK, Europe, Australia, New Zealand, Canada & Worldwide",
    [
      {
        heading: "Optimizing CVs & Resumes for Global Employers",
        body: "Hiring portals worldwide (Workday, Greenhouse, Lever, Seek, StepStone, SAP SuccessFactors, LinkedIn) evaluate machine-readable single-column CVs for required skills, domain terms, and measurable impact across Australia, New Zealand, Canada, UK, Europe, the US, and Asia.",
      },
      {
        heading: "International USD & Global Card Support",
        body: "Every account receives 3 free ATS CV scans and 2 AI Tailoring credits. International plans start at $5 USD with automatic browser-side PDF/DOCX processing for privacy.",
      },
      {
        heading: "Check Your CV Now",
        body: `<a href="https://ats-resume.vpixcel.com/" style="color:#93c5fd;">Open the ATS CV Checker →</a>`,
      },
    ],
    {
      path: "/ats-cv-checker",
      description:
        "Free global ATS CV checker for job applications across UK, Europe, Australia, New Zealand, Canada, US, and Asia. Check CV keywords and export clean PDFs.",
    }
  )
);

app.get("/1-page-resume-condenser", () =>
  renderLegalPage(
    "1-Page Resume Condenser — Convert 2–3 Page Resumes to 1 Crisp Page",
    [
      {
        heading: "Why 1 Page Wins Recruiter Reviews",
        body: "Recruiters typically scan resumes in under 10 seconds. Two or three page resumes with repetitive filler hurt readability for early- and mid-career roles.",
      },
      {
        heading: "Automatic Multi-Page Detection & 1-Page Export",
        body: "VPixcel detects 2+ page PDF and DOCX resumes automatically, asks whether you want to condense to 1 page or keep full history, and fits your tailored Clean ATS PDF cleanly onto 1 single page without overlapping text.",
      },
      {
        heading: "Condense Your Resume Now",
        body: `<a href="https://ats-resume.vpixcel.com/" style="color:#93c5fd;">Try the 1-Page Resume Condenser →</a>`,
      },
    ],
    {
      path: "/1-page-resume-condenser",
      description:
        "Automatically condense 2-page or 3-page resumes into a clean, single-page ATS-friendly PDF without losing matched skills.",
    }
  )
);

app.get("/ai-resume-tailor", () =>
  renderLegalPage(
    "AI Resume Tailor & Truthful Bullet Rewriter",
    [
      {
        heading: "Truthful Keyword Tailoring (Zero Fabricated Skills)",
        body: "Unlike generic AI writers that invent fake job metrics, VPixcel distinguishes skills evidenced in your projects from genuinely missing skills so your resume remains accurate in interviews.",
      },
      {
        heading: "Summary, Experience Bullets, Cover Letter & Clean Export",
        body: "Rewrite your summary and experience bullets to mirror the job description, generate a tailored cover letter and recruiter cold DM, and export Clean ATS PDF/DOCX or edit your original PDF in place.",
      },
      {
        heading: "Try AI Resume Tailor Free",
        body: `<a href="https://ats-resume.vpixcel.com/" style="color:#93c5fd;">Open AI Resume Tailor →</a>`,
      },
    ],
    {
      path: "/ai-resume-tailor",
      description:
        "Truthful AI resume tailoring for any job description. Rewrite bullets, match ATS keywords, generate cover letters, and export clean PDF/DOCX.",
    }
  )
);

app.get("/robots.txt", (c) => {
  const url = new URL(c.req.url);
  if (url.hostname.endsWith(".workers.dev")) {
    return new Response("User-agent: *\nDisallow: /\n", {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  return new Response(`User-agent: *\nAllow: /\nSitemap: ${url.origin}/sitemap.xml\n`, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
});

app.get("/sitemap.xml", (c) => {
  const origin = new URL(c.req.url).origin;
  const lastmod = "2026-12-09";
  const entries: Array<[string, string]> = [
    ["/", "1.0"],
    ["/ats-resume-scanner", "0.9"],
    ["/ats-cv-checker", "0.9"],
    ["/1-page-resume-condenser", "0.9"],
    ["/ai-resume-tailor", "0.9"],
    ["/terms", "0.4"],
    ["/privacy", "0.4"],
    ["/refund", "0.4"],
    ["/contact", "0.4"],
  ];
  const urls = entries
    .map(
      ([p, prio]) =>
        `<url><loc>${origin}${p}</loc><lastmod>${lastmod}</lastmod><changefreq>weekly</changefreq><priority>${prio}</priority></url>`
    )
    .join("");
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
  return new Response(xml, {
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  });
});

// Serve Vite-built frontend assets for all non-API routes
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
