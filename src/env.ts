export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  JD_CACHE: KVNamespace;
  AI_CACHE: KVNamespace;
  LIMITS: KVNamespace;
  RESUMES_BUCKET?: R2Bucket;
  AI?: Ai;
  GROQ_API_KEY?: string;
  GEMINI_API_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  AUTH_SECRET?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
  BREVO_API_KEY?: string;
  RESEND_API_KEY?: string;
  MAIL_WEBHOOK_URL?: string;
  MAIL_WEBHOOK_SECRET?: string;
  MAIL_FROM?: string;
  APP_NAME?: string;
  DEFAULT_FREE_CREDITS?: string;
  DEFAULT_FREE_SCANS?: string;
  TURNSTILE_ENABLED?: string;
  ALLOW_DEMO_BILLING?: string;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  plan: string;
  credits_remaining: number;
  scans_used: number;
  scans_limit: number;
  plan_expires_at?: string | null;
}

export interface BYOKConfig {
  provider: "groq" | "gemini";
  apiKey: string;
}

