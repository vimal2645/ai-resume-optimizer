export type PlanId = "free" | "scans_monthly" | "basic_weekly" | "premium_monthly";

export interface PlanSpec {
  id: PlanId;
  name: string;
  tagline: string;
  durationDays: number | null;
  scansLimit: number;
  aiCredits: number;
  priceUsd: number;
  priceInr: number;
  badge?: string;
  features: string[];
}

export const PLANS: Record<PlanId, PlanSpec> = {
  free: {
    id: "free",
    name: "Free Starter",
    tagline: "Try the ATS scanner before subscribing",
    durationDays: null,
    scansLimit: 3,
    aiCredits: 2,
    priceUsd: 0,
    priceInr: 0,
    features: [
      "Maximum 3 Free ATS Scans",
      "2 Free AI Tailor trial credits",
      "Parseability & Experience Gap Audit",
      "Bring Your Own Key (BYOK) always free",
    ],
  },
  scans_monthly: {
    id: "scans_monthly",
    name: "Scans Monthly",
    tagline: "Unlimited ATS checks for 30 days",
    durationDays: 30,
    scansLimit: 999999,
    aiCredits: 5,
    priceUsd: 5,
    priceInr: 399,
    badge: "SCANS",
    features: [
      "Unlimited ATS Resume Scans (30 days)",
      "5 AI Tailor credits included",
      "Clean ATS PDF & DOCX exports",
      "Full 3-Bucket & Role Archetype checks",
    ],
  },
  basic_weekly: {
    id: "basic_weekly",
    name: "Basic Weekly",
    tagline: "7-day sprint: Scans + AI Tailoring",
    durationDays: 7,
    scansLimit: 50,
    aiCredits: 25,
    priceUsd: 5,
    priceInr: 399,
    badge: "7-DAY SPRINT",
    features: [
      "50 ATS Resume Scans (7 days)",
      "25 AI Full-Resume Tailor & Cover Letter credits",
      "In-place Original + Clean ATS PDF exports",
      "D1 Application Tracker + R2 Vault",
    ],
  },
  premium_monthly: {
    id: "premium_monthly",
    name: "Premium Monthly",
    tagline: "Unlimited Scans + Full AI Tailoring",
    durationDays: 30,
    scansLimit: 999999,
    aiCredits: 100,
    priceUsd: 10,
    priceInr: 599,
    badge: "BEST VALUE",
    features: [
      "Unlimited ATS Resume Scans (30 days)",
      "100 AI Full-Resume Tailor, Bullet & Cover Letter credits",
      "Workers AI Semantic Matching included",
      "Unlimited R2 Resume Vault + D1 Tracker",
    ],
  },
};

export const PAID_PLAN_LIST: PlanSpec[] = [
  PLANS.scans_monthly,
  PLANS.basic_weekly,
  PLANS.premium_monthly,
];
