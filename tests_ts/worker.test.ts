import { describe, expect, it, vi } from "vitest";
import worker from "../src/worker";
import type { Env } from "../src/env";

function createMemoryKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string, type?: string) => {
      const val = store.get(key) ?? null;
      if (val === null) return null;
      return type === "json" ? JSON.parse(val) : val;
    },
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
    getWithMetadata: async () => ({ value: null, metadata: null, cacheStatus: null }),
  } as unknown as KVNamespace;
}

interface MockUserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  plan: string;
  credits_remaining: number;
  scans_used: number;
  scans_limit: number;
  plan_expires_at: string | null;
}

function createMemoryD1(): D1Database {
  const users = new Map<string, MockUserRow>();
  const sessions = new Map<string, { user_id: string; expires_at: string }>();

  return {
    prepare: (sql: string) => {
      let args: unknown[] = [];
      const stmt = {
        bind: (...vals: unknown[]) => {
          args = vals;
          return stmt;
        },
        first: async <T>() => {
          if (sql.includes("FROM users WHERE email = ?")) {
            const email = String(args[0] || "").toLowerCase();
            return ([...users.values()].find((u) => u.email === email) ?? null) as T;
          }
          if (sql.includes("FROM sessions s") && sql.includes("JOIN users u")) {
            const tok = String(args[0] || "");
            const sess = sessions.get(tok);
            if (!sess) return null;
            const u = users.get(sess.user_id);
            return (u ? { ...u } : null) as T;
          }
          if (sql.includes("UPDATE users SET scans_used = scans_used + 1")) {
            const uid = String(args[0] || "");
            const u = users.get(uid);
            if (!u || u.scans_used >= u.scans_limit) return null;
            u.scans_used += 1;
            return { scans_used: u.scans_used } as T;
          }
          return null;
        },
        run: async () => {
          if (sql.startsWith("INSERT INTO users")) {
            const [id, email, name, password_hash, credits, scans_limit] = args as [
              string, string, string, string, number, number
            ];
            users.set(id, {
              id,
              email,
              name,
              password_hash,
              plan: "free",
              credits_remaining: credits,
              scans_used: 0,
              scans_limit,
              plan_expires_at: null,
            });
          } else if (sql.startsWith("INSERT INTO sessions")) {
            const [, user_id, token_hash] = args as [string, string, string];
            sessions.set(token_hash, { user_id, expires_at: "2099-01-01" });
          } else if (sql.includes("UPDATE users") && sql.includes("SET plan = ?")) {
            const [plan, scansLimit, creditsDelta, uid] = args as [string, number, number, string];
            const u = users.get(uid);
            if (u) {
              u.plan = plan;
              u.scans_used = 0;
              u.scans_limit = scansLimit;
              u.credits_remaining += creditsDelta;
            }
          }
          return { success: true };
        },
        all: async () => ({ results: [] }),
      };
      return stmt;
    },
  } as unknown as D1Database;
}

function makeEnv(): Env {
  return {
    ASSETS: { fetch: async () => new Response("ok") } as unknown as Fetcher,
    DB: createMemoryD1(),
    JD_CACHE: createMemoryKV(),
    AI_CACHE: createMemoryKV(),
    LIMITS: createMemoryKV(),
    RESUMES_BUCKET: {} as R2Bucket,
    APP_NAME: "whzy-scanner",
    TURNSTILE_ENABLED: "false",
    ALLOW_DEMO_BILLING: "true",
  };
}

async function registerUser(env: Env, email = "sam@example.com"): Promise<string> {
  const regRes = await worker.fetch(
    new Request("http://localhost/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "Password123!", name: "Test User" }),
    }),
    env
  );
  const data = (await regRes.json()) as { token: string };
  return `Bearer ${data.token}`;
}

describe("Cloudflare Worker API & Zero-Drain Protections", () => {
  it("serves /api/health", async () => {
    const res = await worker.fetch(new Request("http://localhost/api/health"), makeEnv());
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; runtime: string };
    expect(data.ok).toBe(true);
    expect(data.runtime).toBe("cloudflare-workers");
  });

  it("requires login before scanning, caches JD parsing in KV, and makes zero outbound LLM fetch calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const env = makeEnv();
    const payload = {
      resumeText: `
        Sam Patel
        sam@example.com | +1 555-010-2000
        Technical Skills
        Python, SQL
        Experience
        • Built Docker pipelines and FastAPI services on AWS (Jan 2022 - Present).
      `,
      jobDescription: `
        Backend Engineer
        Looking for Python, Docker, FastAPI, SQL, and Kubernetes (3+ years of experience).
      `,
    };

    // Unauthenticated scan must return 401
    const unauthRes = await worker.fetch(
      new Request("http://localhost/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      env
    );
    expect(unauthRes.status).toBe(401);

    const authHeader = await registerUser(env);
    const req1 = new Request("http://localhost/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authHeader },
      body: JSON.stringify(payload),
    });
    const res1 = await worker.fetch(req1, env);
    expect(res1.status).toBe(200);
    const data1 = (await res1.json()) as {
      cached_jd: boolean;
      skill_buckets: { already_listed: string[]; optimizable: string[]; genuinely_missing: string[] };
    };
    expect(data1.cached_jd).toBe(false);
    expect(data1.skill_buckets.optimizable).toContain("docker");
    expect(data1.skill_buckets.genuinely_missing).toContain("kubernetes");

    const req2 = new Request("http://localhost/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authHeader },
      body: JSON.stringify(payload),
    });
    const res2 = await worker.fetch(req2, env);
    const data2 = (await res2.json()) as { cached_jd: boolean };
    expect(data2.cached_jd).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("blocks anonymous requests to AI endpoints on production hosts (prevents API key drain)", async () => {
    const env = makeEnv();
    const res1 = await worker.fetch(
      new Request("https://whzy-scanner.example.com/api/ai/tailor-bullet", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bullet: "Built backend APIs", targetSkill: "docker" }),
      }),
      env
    );
    expect(res1.status).toBe(401);

    const res2 = await worker.fetch(
      new Request("https://whzy-scanner.example.com/api/ai/tailor-summary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ existingSummary: "Python dev", jobTitle: "Backend Engineer" }),
      }),
      env
    );
    expect(res2.status).toBe(401);

    const res3 = await worker.fetch(
      new Request("https://whzy-scanner.example.com/api/ai/tailor-full-resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ existingSummary: "Python dev", bullets: ["Built APIs"], jobTitle: "Backend Engineer" }),
      }),
      env
    );
    expect(res3.status).toBe(401);
  });

  it("tests AI providers on localhost and returns structured results for full-resume tailoring via BYOK", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: "Backend Engineer building scalable Python and Docker systems.",
                  bullets: [{ index: 0, rewritten: "Engineered containerized Python REST APIs using Docker." }],
                  notes: "Aligned summary and bullet with Backend Engineer JD.",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const env = makeEnv();
    const testRes = await worker.fetch(
      new Request("http://localhost/api/ai/test", {
        method: "POST",
        headers: { "x-byok-provider": "groq", "x-byok-key": "test-key" },
      }),
      env
    );
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as { ok: boolean; results: Array<{ provider: string; ok: boolean }> };
    expect(testJson.ok).toBe(true);
    expect(testJson.results.some((r) => r.provider === "byok:groq" && r.ok)).toBe(true);

    const fullRes = await worker.fetch(
      new Request("http://localhost/api/ai/tailor-full-resume", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-byok-provider": "groq",
          "x-byok-key": "test-key",
        },
        body: JSON.stringify({
          existingSummary: "Developer",
          bullets: ["Built Python APIs"],
          jobTitle: "Backend Engineer",
          matchedSkills: ["python"],
          optimizableSkills: ["docker"],
          mustHaveSkills: ["python", "docker"],
          jdContext: "Backend Engineer with Python and Docker.",
        }),
      }),
      env
    );
    expect(fullRes.status).toBe(200);
    const fullJson = (await fullRes.json()) as {
      provider: string;
      summary: string;
      bullets: Array<{ original: string; rewritten: string }>;
    };
    expect(fullJson.provider).toBe("byok:groq");
    expect(fullJson.summary).toContain("Backend Engineer");
    expect(fullJson.bullets[0].rewritten).toContain("Docker");

    fetchSpy.mockRestore();
  });

  it("blocks SSRF / non-https targets in /api/jd/fetch-url", async () => {
    const env = makeEnv();
    for (const badUrl of ["http://example.com/job", "https://127.0.0.1/job", "https://192.168.1.5/job"]) {
      const res = await worker.fetch(
        new Request("http://localhost/api/jd/fetch-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: badUrl }),
        }),
        env
      );
      expect(res.status).toBe(400);
    }
  });

  it("enforces email-bound max 3 free scans, blocks disposable mail, and allows upgrade on that email", async () => {
    const env = makeEnv();
    // Disposable email blocked
    const dispRes = await worker.fetch(
      new Request("http://localhost/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "spam@mailinator.com", password: "Password123!" }),
      }),
      env
    );
    expect(dispRes.status).toBe(400);

    const authHeader = await registerUser(env, "alex@example.com");
    const baseResume = `
      Alex Doe
      alex@example.com | +1 555-010-9999
      Technical Skills
      Python, SQL, Docker
      Experience
      • Built scalable data pipelines and microservices in Python and SQL (2022 - 2025).
    `;

    for (let i = 1; i <= 3; i++) {
      const res = await worker.fetch(
        new Request("http://localhost/api/analyze", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: authHeader },
          body: JSON.stringify({
            resumeText: baseResume,
            jobDescription: `Software Engineer Role #${i}: Python, SQL, Docker, PostgreSQL, AWS required.`,
          }),
        }),
        env
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { quota?: { scans_remaining: number } };
      expect(body.quota?.scans_remaining).toBe(3 - i);
    }

    // 4th unique scan hits 402 paywall
    const blocked = await worker.fetch(
      new Request("http://localhost/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authHeader },
        body: JSON.stringify({
          resumeText: baseResume,
          jobDescription: `Software Engineer Role #4: Python, SQL, Docker, Kubernetes, Terraform.`,
        }),
      }),
      env
    );
    expect(blocked.status).toBe(402);
    const blockedBody = (await blocked.json()) as { upgradeRequired?: boolean };
    expect(blockedBody.upgradeRequired).toBe(true);

    const plansRes = await worker.fetch(new Request("http://localhost/api/billing/plans"), env);
    expect(plansRes.status).toBe(200);
    const plansJson = (await plansRes.json()) as {
      plans: Array<{ id: string; priceUsd: number; priceInr: number }>;
    };
    expect(plansJson.plans.map((p) => p.id)).toEqual([
      "scans_monthly",
      "basic_weekly",
      "premium_monthly",
    ]);
    expect(plansJson.plans.some((p) => p.priceUsd === 5 && p.priceInr === 399)).toBe(true);
    expect(plansJson.plans.some((p) => p.priceUsd === 10 && p.priceInr === 599)).toBe(true);

    // Upgrade bound to that email unlocks scan #4
    const subRes = await worker.fetch(
      new Request("http://localhost/api/billing/demo-subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authHeader },
        body: JSON.stringify({ planId: "premium_monthly", currency: "USD" }),
      }),
      env
    );
    expect(subRes.status).toBe(200);

    const afterSub = await worker.fetch(
      new Request("http://localhost/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authHeader },
        body: JSON.stringify({
          resumeText: baseResume,
          jobDescription: `Software Engineer Role #4: Python, SQL, Docker, Kubernetes, Terraform.`,
        }),
      }),
      env
    );
    expect(afterSub.status).toBe(200);
  });

  it("serves standalone KYC legal pages with email-only contact and strict no-refund policy", async () => {
    const env = makeEnv();
    for (const path of ["/terms", "/privacy", "/refund", "/contact"]) {
      const res = await worker.fetch(new Request(`http://localhost${path}`), env);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("vimalprakashgnesvns@gmail.com");
      expect(html).not.toContain("9336058326");
    }
    const refundRes = await worker.fetch(new Request("http://localhost/refund"), env);
    const refundHtml = await refundRes.text();
    expect(refundHtml).toContain("3 free ATS");
    expect(refundHtml.toLowerCase()).toContain("non-refundable");
  });
});
