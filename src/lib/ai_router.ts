import type { BYOKConfig, Env } from "../env";
import { sha256Hex } from "./crypto";
import { cosineSimilarityVectors } from "./matcher";

const WORKERS_AI_CHAT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const WORKERS_AI_EMBED_MODEL = "@cf/baai/bge-base-en-v1.5" as const;
const GROQ_MODEL = "openai/gpt-oss-120b";
const GEMINI_MODEL = "gemini-3.5-flash-lite";

export interface ProviderAttempt {
  provider: string;
  ok: boolean;
  status?: number;
  error?: string;
  latencyMs?: number;
}

async function isOnCooldown(limits: KVNamespace | undefined, provider: string): Promise<boolean> {
  if (!limits) return false;
  return Boolean(await limits.get(`cooldown:${provider}`));
}

async function setCooldown(limits: KVNamespace | undefined, provider: string, seconds = 60): Promise<void> {
  if (!limits) return;
  await limits.put(`cooldown:${provider}`, "1", { expirationTtl: seconds });
}

async function callGroq(
  prompt: string,
  apiKey: string,
  maxTokens: number,
  temperature: number,
  jsonMode = false
): Promise<{ text: string | null; status: number; error?: string }> {
  const payload: Record<string, unknown> = {
    model: GROQ_MODEL,
    messages: [{ role: "user", content: prompt }],
    temperature,
    // Reasoning models (gpt-oss-120b) count reasoning tokens toward max_tokens
    max_tokens: jsonMode ? Math.max(maxTokens * 2, 3200) : Math.max(maxTokens, 700),
  };
  if (jsonMode) {
    payload.response_format = { type: "json_object" };
  }
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const errText = (await res.text().catch(() => "")).slice(0, 180);
    return { text: null, status: res.status, error: errText || `HTTP ${res.status}` };
  }
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };
  const content = json.choices?.[0]?.message?.content?.trim() || null;
  return {
    text: content,
    status: res.status,
    error: content ? undefined : "Empty content returned by model",
  };
}

async function callGemini(
  prompt: string,
  apiKey: string,
  maxTokens: number,
  temperature: number,
  jsonMode = false
): Promise<{ text: string | null; status: number; error?: string }> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const generationConfig: Record<string, unknown> = {
    temperature,
    maxOutputTokens: jsonMode ? Math.max(maxTokens, 1800) : maxTokens,
  };
  if (jsonMode) {
    generationConfig.responseMimeType = "application/json";
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig,
    }),
  });
  if (!res.ok) {
    const errText = (await res.text().catch(() => "")).slice(0, 180);
    return { text: null, status: res.status, error: errText || `HTTP ${res.status}` };
  }
  const json = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  return {
    text: json.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? null,
    status: res.status,
  };
}

async function callWorkersAI(
  prompt: string,
  env: Env,
  maxTokens: number
): Promise<{ text: string | null; error?: string }> {
  if (!env.AI) return { text: null, error: "AI binding not attached" };
  try {
    const result = (await env.AI.run(WORKERS_AI_CHAT_MODEL as keyof AiModels, {
      messages: [{ role: "user", content: prompt }],
      max_tokens: maxTokens,
      temperature: 0.4,
    })) as { response?: string };
    const txt = result?.response?.trim() ?? null;
    return txt ? { text: txt } : { text: null, error: "Empty response from Workers AI" };
  } catch (err) {
    return { text: null, error: err instanceof Error ? err.message : "Workers AI error" };
  }
}

export async function runProtectedPrompt(params: {
  prompt: string;
  env: Env;
  byok?: BYOKConfig | null;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
  validate?: (text: string) => boolean;
}): Promise<{ text: string | null; provider: string; attempts: ProviderAttempt[] }> {
  const {
    prompt,
    env,
    byok,
    maxTokens = 450,
    temperature = 0.4,
    jsonMode = false,
    validate,
  } = params;
  const attempts: ProviderAttempt[] = [];
  const accepts = (txt: string | null): txt is string => Boolean(txt && (!validate || validate(txt)));

  // 1. User-supplied BYOK runs directly without using server quota or keys
  if (byok?.apiKey) {
    const t0 = Date.now();
    try {
      const res =
        byok.provider === "groq"
          ? await callGroq(prompt, byok.apiKey, maxTokens, temperature, jsonMode)
          : await callGemini(prompt, byok.apiKey, maxTokens, temperature, jsonMode);
      const valid = accepts(res.text);
      attempts.push({
        provider: `byok:${byok.provider}`,
        ok: valid,
        status: res.status,
        error: valid ? undefined : res.error || "Invalid JSON returned",
        latencyMs: Date.now() - t0,
      });
      if (valid) return { text: res.text!, provider: `byok:${byok.provider}`, attempts };
    } catch (err) {
      attempts.push({
        provider: `byok:${byok.provider}`,
        ok: false,
        error: err instanceof Error ? err.message : "Network error",
        latencyMs: Date.now() - t0,
      });
    }
    return { text: null, provider: "byok-failed", attempts };
  }

  // 2. Groq (1 fast attempt unless on 429 cooldown)
  if (env.GROQ_API_KEY) {
    if (await isOnCooldown(env.LIMITS, "groq")) {
      attempts.push({ provider: "groq", ok: false, error: "On 60s rate-limit cooldown" });
    } else {
      const t0 = Date.now();
      try {
        const res = await callGroq(prompt, env.GROQ_API_KEY, maxTokens, temperature, jsonMode);
        const valid = accepts(res.text);
        attempts.push({
          provider: "groq",
          ok: valid,
          status: res.status,
          error: valid ? undefined : res.error || "Malformed or truncated JSON",
          latencyMs: Date.now() - t0,
        });
        if (valid) return { text: res.text!, provider: "groq", attempts };
        if (res.status === 429 || res.status >= 500) {
          await setCooldown(env.LIMITS, "groq", 60);
        }
      } catch (err) {
        attempts.push({
          provider: "groq",
          ok: false,
          error: err instanceof Error ? err.message : "Network error",
          latencyMs: Date.now() - t0,
        });
        await setCooldown(env.LIMITS, "groq", 60);
      }
    }
  } else {
    attempts.push({ provider: "groq", ok: false, error: "GROQ_API_KEY not configured" });
  }

  // 3. Gemini (1 fast attempt unless on 429 cooldown)
  if (env.GEMINI_API_KEY) {
    if (await isOnCooldown(env.LIMITS, "gemini")) {
      attempts.push({ provider: "gemini", ok: false, error: "On 60s rate-limit cooldown" });
    } else {
      const t0 = Date.now();
      try {
        const res = await callGemini(prompt, env.GEMINI_API_KEY, maxTokens, temperature, jsonMode);
        const valid = accepts(res.text);
        attempts.push({
          provider: "gemini",
          ok: valid,
          status: res.status,
          error: valid ? undefined : res.error || "Malformed or truncated JSON",
          latencyMs: Date.now() - t0,
        });
        if (valid) return { text: res.text!, provider: "gemini", attempts };
        if (res.status === 429 || res.status >= 500) {
          await setCooldown(env.LIMITS, "gemini", 60);
        }
      } catch (err) {
        attempts.push({
          provider: "gemini",
          ok: false,
          error: err instanceof Error ? err.message : "Network error",
          latencyMs: Date.now() - t0,
        });
        await setCooldown(env.LIMITS, "gemini", 60);
      }
    }
  } else {
    attempts.push({ provider: "gemini", ok: false, error: "GEMINI_API_KEY not configured" });
  }

  // 4. Built-in Cloudflare Workers AI fallback (no external API key needed)
  const w0 = Date.now();
  const wai = await callWorkersAI(prompt, env, jsonMode ? Math.max(maxTokens, 1800) : maxTokens);
  const wValid = accepts(wai.text);
  attempts.push({
    provider: "workers-ai",
    ok: wValid,
    error: wValid ? undefined : wai.error || "Malformed or truncated JSON",
    latencyMs: Date.now() - w0,
  });
  if (wValid) return { text: wai.text!, provider: "workers-ai", attempts };

  return { text: null, provider: "none", attempts };
}

export async function testAiProviders(
  env: Env,
  byok?: BYOKConfig | null
): Promise<ProviderAttempt[]> {
  const results: ProviderAttempt[] = [];
  const ping = "Reply with only the word OK.";

  if (byok?.apiKey) {
    const t0 = Date.now();
    try {
      const r =
        byok.provider === "groq"
          ? await callGroq(ping, byok.apiKey, 150, 0)
          : await callGemini(ping, byok.apiKey, 20, 0);
      results.push({
        provider: `byok:${byok.provider}`,
        ok: Boolean(r.text),
        status: r.status,
        error: r.error,
        latencyMs: Date.now() - t0,
      });
    } catch (err) {
      results.push({
        provider: `byok:${byok.provider}`,
        ok: false,
        error: err instanceof Error ? err.message : "Network error",
        latencyMs: Date.now() - t0,
      });
    }
  }

  if (env.GROQ_API_KEY) {
    const t0 = Date.now();
    try {
      const r = await callGroq(ping, env.GROQ_API_KEY, 150, 0);
      results.push({
        provider: `groq (${GROQ_MODEL})`,
        ok: Boolean(r.text),
        status: r.status,
        error: r.error,
        latencyMs: Date.now() - t0,
      });
    } catch (err) {
      results.push({
        provider: `groq (${GROQ_MODEL})`,
        ok: false,
        error: err instanceof Error ? err.message : "Network error",
        latencyMs: Date.now() - t0,
      });
    }
  } else {
    results.push({ provider: "groq", ok: false, error: "GROQ_API_KEY not set" });
  }

  if (env.GEMINI_API_KEY) {
    const t0 = Date.now();
    try {
      const r = await callGemini(ping, env.GEMINI_API_KEY, 12, 0);
      results.push({
        provider: `gemini (${GEMINI_MODEL})`,
        ok: Boolean(r.text),
        status: r.status,
        error: r.error,
        latencyMs: Date.now() - t0,
      });
    } catch (err) {
      results.push({
        provider: `gemini (${GEMINI_MODEL})`,
        ok: false,
        error: err instanceof Error ? err.message : "Network error",
        latencyMs: Date.now() - t0,
      });
    }
  } else {
    results.push({ provider: "gemini", ok: false, error: "GEMINI_API_KEY not set" });
  }

  const w0 = Date.now();
  const wai = await callWorkersAI(ping, env, 12);
  results.push({
    provider: `workers-ai (${WORKERS_AI_CHAT_MODEL})`,
    ok: Boolean(wai.text),
    error: wai.error,
    latencyMs: Date.now() - w0,
  });

  return results;
}

export async function computeSemanticScoreWithWorkersAI(
  resumeText: string,
  jdText: string,
  env: Env
): Promise<number | null> {
  if (!env.AI) return null;
  const rSlice = resumeText.slice(0, 2000);
  const jSlice = jdText.slice(0, 2000);
  const cacheKey = `sem:${await sha256Hex(`${rSlice}\n---\n${jSlice}`)}`;

  if (env.AI_CACHE) {
    const cached = await env.AI_CACHE.get(cacheKey);
    if (cached !== null) {
      const parsed = Number.parseFloat(cached);
      if (Number.isFinite(parsed)) return parsed;
    }
  }

  try {
    const res = (await env.AI.run(WORKERS_AI_EMBED_MODEL, {
      text: [rSlice, jSlice],
    })) as { data?: number[][] };
    const vectors = res?.data;
    if (!vectors || vectors.length < 2) return null;
    const score = cosineSimilarityVectors(vectors[0], vectors[1]);
    if (env.AI_CACHE) {
      await env.AI_CACHE.put(cacheKey, String(score), { expirationTtl: 60 * 60 * 24 * 7 });
    }
    return score;
  } catch {
    return null;
  }
}

function parseJsonObject<T>(raw: string): T | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : raw).trim();
  const tryParse = (s: string): T | null => {
    try {
      const parsed = JSON.parse(s);
      return parsed && typeof parsed === "object" ? (parsed as T) : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(candidate);
  if (direct) return direct;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return tryParse(candidate.slice(firstBrace, lastBrace + 1));
  }
  return null;
}

export async function tailorExperienceBullet(params: {
  bullet: string;
  targetSkill: string;
  jobTitle: string;
  jdContext: string;
  env: Env;
  byok?: BYOKConfig | null;
}): Promise<{
  rewrites: string[];
  note: string;
  provider: string;
  cached: boolean;
  attempts?: ProviderAttempt[];
}> {
  const { bullet, targetSkill, jobTitle, jdContext, env, byok } = params;
  const cacheKey = `bullet:${await sha256Hex(`${bullet}|${targetSkill}|${jobTitle}|${jdContext.slice(0, 400)}`)}`;

  if (!byok?.apiKey && env.AI_CACHE) {
    const hit = await env.AI_CACHE.get(cacheKey, "json");
    if (hit && typeof hit === "object") {
      return { ...(hit as { rewrites: string[]; note: string; provider: string }), cached: true };
    }
  }

  const prompt = `You are a strict, truthful technical resume editor.
Rewrite the candidate's resume bullet for a "${jobTitle}" role so it naturally highlights "${targetSkill}" using stronger action verbs and JD-aligned phrasing.
RULES:
1. NEVER invent tools, companies, or numbers not present in the original bullet.
2. Keep each rewrite concise (18-32 words).
3. Return ONLY valid JSON: {"rewrites": ["option 1", "option 2"], "note": "one short explanation"}.

Original Bullet: "${bullet}"
JD Context Snippet: "${jdContext.slice(0, 400)}"`;

  const { text, provider, attempts } = await runProtectedPrompt({
    prompt,
    env,
    byok,
    maxTokens: 500,
    temperature: 0.35,
    jsonMode: true,
    validate: (raw) => {
      const parsed = parseJsonObject<{ rewrites?: unknown[] }>(raw);
      return Boolean(parsed && Array.isArray(parsed.rewrites) && parsed.rewrites.length > 0);
    },
  });

  if (text) {
    const parsed = parseJsonObject<{ rewrites?: string[]; note?: string }>(text);
    if (parsed && Array.isArray(parsed.rewrites) && parsed.rewrites.length > 0) {
      const result = {
        rewrites: parsed.rewrites.slice(0, 2).map((r) => String(r).trim()),
        note: String(parsed.note || "Aligned phrasing with JD terminology without adding unverified claims."),
        provider,
      };
      if (!byok?.apiKey && env.AI_CACHE) {
        await env.AI_CACHE.put(cacheKey, JSON.stringify(result), { expirationTtl: 60 * 60 * 24 * 7 });
      }
      return { ...result, cached: false, attempts };
    }
  }

  const cleanBullet = bullet.trim().replace(/\.$/, "");
  return {
    rewrites: [
      `${cleanBullet}, leveraging ${targetSkill} to support ${jobTitle} workflows.`,
      `${cleanBullet} (aligned with ${targetSkill} best practices).`,
    ],
    note: "Generated via local template fallback (check AI provider diagnostics).",
    provider: "local-fallback",
    cached: false,
    attempts,
  };
}

export async function tailorProfessionalSummary(params: {
  existingSummary: string;
  jobTitle: string;
  matchedSkills: string[];
  optimizableSkills: string[];
  estimatedYears: number | null;
  jdContext: string;
  targetPages?: 1 | "full";
  env: Env;
  byok?: BYOKConfig | null;
}): Promise<{
  summaries: string[];
  provider: string;
  cached: boolean;
  attempts?: ProviderAttempt[];
}> {
  const {
    existingSummary,
    jobTitle,
    matchedSkills,
    optimizableSkills,
    estimatedYears,
    jdContext,
    env,
    byok,
  } = params;
  const verifiedSkills = Array.from(new Set([...matchedSkills, ...optimizableSkills])).slice(0, 8);
  const cacheKey = `sum:${await sha256Hex(`${existingSummary}|${jobTitle}|${verifiedSkills.join(",")}|${jdContext.slice(0, 350)}`)}`;

  if (!byok?.apiKey && env.AI_CACHE) {
    const hit = await env.AI_CACHE.get(cacheKey, "json");
    if (hit && typeof hit === "object") {
      return { ...(hit as { summaries: string[]; provider: string }), cached: true };
    }
  }

  const yearsStr =
    estimatedYears !== null && estimatedYears >= 1
      ? `${Math.floor(estimatedYears)}+ years of experience`
      : "hands-on project and internship experience";
  const prompt = `Write 2 concise, ATS-friendly Professional Summary options (2-3 sentences, max 55 words each) for a "${jobTitle}" candidate with ${yearsStr}.
RULES:
1. Only mention these verified skills: ${verifiedSkills.join(", ")}.
2. Preserve truthfulness to the existing summary if provided; do NOT invent companies or metrics.
3. Return ONLY valid JSON: {"summaries": ["option 1", "option 2"]}.

Existing Summary: "${existingSummary || "None provided"}"
JD Context: "${jdContext.slice(0, 350)}"`;

  const { text, provider, attempts } = await runProtectedPrompt({
    prompt,
    env,
    byok,
    maxTokens: 500,
    temperature: 0.35,
    jsonMode: true,
    validate: (raw) => {
      const parsed = parseJsonObject<{ summaries?: unknown[] }>(raw);
      return Boolean(parsed && Array.isArray(parsed.summaries) && parsed.summaries.length > 0);
    },
  });

  if (text) {
    const parsed = parseJsonObject<{ summaries?: string[] }>(text);
    if (parsed && Array.isArray(parsed.summaries) && parsed.summaries.length > 0) {
      const result = {
        summaries: parsed.summaries.slice(0, 2).map((s) => String(s).trim()),
        provider,
      };
      if (!byok?.apiKey && env.AI_CACHE) {
        await env.AI_CACHE.put(cacheKey, JSON.stringify(result), { expirationTtl: 60 * 60 * 24 * 7 });
      }
      return { ...result, cached: false, attempts };
    }
  }

  const topSkills = verifiedSkills.slice(0, 5).join(", ") || "software engineering";
  return {
    summaries: [
      `${jobTitle} with ${yearsStr} delivering reliable, production-ready systems using ${topSkills}. Proven track record of translating complex requirements into measurable technical outcomes.`,
      `Results-focused ${jobTitle} skilled in ${topSkills}, with ${yearsStr} building scalable architectures and cross-functional solutions aligned with modern engineering standards.`,
    ],
    provider: "local-fallback",
    cached: false,
    attempts,
  };
}

export async function tailorFullResume(params: {
  existingSummary: string;
  bullets: string[];
  jobTitle: string;
  matchedSkills: string[];
  optimizableSkills: string[];
  mustHaveSkills: string[];
  estimatedYears: number | null;
  jdContext: string;
  targetPages?: 1 | "full";
  env: Env;
  byok?: BYOKConfig | null;
}): Promise<{
  summary: string;
  bullets: Array<{ original: string; rewritten: string }>;
  notes: string;
  provider: string;
  cached: boolean;
  attempts?: ProviderAttempt[];
}> {
  const {
    existingSummary,
    bullets,
    jobTitle,
    matchedSkills,
    optimizableSkills,
    mustHaveSkills,
    estimatedYears,
    jdContext,
    targetPages = 1,
    env,
    byok,
  } = params;

  const targetBullets = bullets.slice(0, targetPages === 1 ? 6 : 12);
  const verifiedSkills = Array.from(new Set([...matchedSkills, ...optimizableSkills])).slice(0, 14);
  const priorityTerms = Array.from(
    new Set([...optimizableSkills, ...mustHaveSkills])
  ).slice(0, 16);
  const cacheKey = `full:v5:${await sha256Hex(
    `${targetPages}|${existingSummary}|${targetBullets.join("||")}|${jobTitle}|${priorityTerms.join(",")}|${jdContext.slice(0, 500)}`
  )}`;

  if (!byok?.apiKey && env.AI_CACHE) {
    const hit = await env.AI_CACHE.get(cacheKey, "json");
    if (hit && typeof hit === "object") {
      return {
        ...(hit as {
          summary: string;
          bullets: Array<{ original: string; rewritten: string }>;
          notes: string;
          provider: string;
        }),
        cached: true,
      };
    }
  }

  const yearsStr =
    estimatedYears !== null && estimatedYears >= 1
      ? `${Math.floor(estimatedYears)}+ years of experience`
      : "hands-on project and internship experience";

  const numberedBullets = targetBullets.map((b, i) => `${i}: "${b}"`).join("\n");
  const lengthRule =
    targetPages === 1
      ? `1. STRICT 1-PAGE LENGTH MODE: Rewrite the Professional Summary tightly (2 short sentences, max 40 words) and rewrite EACH numbered bullet strictly concise (13-22 words each) so the full tailored resume fits cleanly on 1 single page without overflow.`
      : `1. Rewrite the Professional Summary (2-3 sentences, max 58 words) and EACH numbered bullet below (18-34 words each) preserving multi-page depth.`;
  const prompt = `You are a senior technical resume writer tailoring a candidate's resume for a "${jobTitle}" job description.
RULES (STRICT TRUTHFULNESS & ATS OPTIMIZATION):
${lengthRule}
2. Highlight the candidate's verified stack (${verifiedSkills.join(", ")}) and mirror exact terminology from the JD priority list (${priorityTerms.join(", ")}) ONLY where truthfully supported by that bullet's real work (for example: EDA/null-duplicate cleanup -> "data quality", "data validation" & "statistics"; Power BI/Tableau dashboards -> "data visualization" & "business intelligence"; scheduled scrapers -> "batch processing"; deployed apps/chatbots -> "deployment"; RAG chatbots -> "recommendation engines" / "machine learning"). NEVER invent companies, ERP/SAP tools, or domain metrics not implied by the original bullet.
3. CRITICAL ATS FORMATTING RULE: Write multi-word skill names with normal ASCII spaces (e.g. "machine learning", "business intelligence", "data quality", "data visualization", "batch processing"), NEVER hyphenated ("machine-learning", "business-intelligence") or non-breaking hyphens.
4. Return ONLY valid JSON with exact indices:
{"summary": "...", "bullets": [{"index": 0, "rewritten": "..."}], "notes": "1-sentence summary of improvements"}.

Candidate tenure: ${yearsStr}
Target JD priority keywords: ${priorityTerms.join(", ")}
Existing Summary: "${existingSummary || "None provided"}"
Bullets:
${numberedBullets}

JD Excerpt:
${jdContext.slice(0, 750)}`;

  const { text, provider, attempts } = await runProtectedPrompt({
    prompt,
    env,
    byok,
    maxTokens: 2000,
    temperature: 0.35,
    jsonMode: true,
    validate: (raw) => {
      const parsed = parseJsonObject<{ summary?: string; bullets?: Array<{ rewritten?: string }> }>(raw);
      if (!parsed || !parsed.summary?.trim()) return false;
      if (targetBullets.length > 0) {
        return Array.isArray(parsed.bullets) && parsed.bullets.some((b) => Boolean(b.rewritten?.trim()));
      }
      return true;
    },
  });

  if (text) {
    const parsed = parseJsonObject<{
      summary?: string;
      bullets?: Array<{ index?: number | string; rewritten?: string }>;
      notes?: string;
    }>(text);
    if (parsed) {
      const mappedBullets: Array<{ original: string; rewritten: string }> = [];
      for (const item of parsed.bullets || []) {
        const idx =
          typeof item.index === "number"
            ? item.index
            : typeof item.index === "string" && /^\d+$/.test(item.index.trim())
            ? Number.parseInt(item.index.trim(), 10)
            : -1;
        if (idx >= 0 && idx < targetBullets.length && item.rewritten?.trim()) {
          mappedBullets.push({
            original: targetBullets[idx],
            rewritten: item.rewritten.trim(),
          });
        }
      }
      if (parsed.summary?.trim() || mappedBullets.length > 0) {
        const result = {
          summary: (parsed.summary || existingSummary).trim(),
          bullets: mappedBullets,
          notes: String(parsed.notes || `Tailored summary and ${mappedBullets.length} bullet(s) for ${jobTitle}.`),
          provider,
        };
        if (!byok?.apiKey && env.AI_CACHE) {
          await env.AI_CACHE.put(cacheKey, JSON.stringify(result), { expirationTtl: 60 * 60 * 24 * 7 });
        }
        return { ...result, cached: false, attempts };
      }
    }
  }

  const topSkills = verifiedSkills.slice(0, 5).join(", ") || "software engineering";
  return {
    summary: `${jobTitle} with ${yearsStr} delivering production-grade solutions using ${topSkills}. Proven track record of solving complex engineering and analytical challenges.`,
    bullets: targetBullets.map((b) => ({
      original: b,
      rewritten: b.trim(),
    })),
    notes: "Local fallback used (AI providers unavailable — see Test AI for details).",
    provider: "local-fallback",
    cached: false,
    attempts,
  };
}

export async function generateCoverLetterAndOutreach(params: {
  candidateName: string;
  resumeExcerpt: string;
  jobTitle: string;
  company: string;
  matchedSkills: string[];
  atsScore: number;
  env: Env;
  byok?: BYOKConfig | null;
}): Promise<{
  coverLetter: string;
  recruiterDM: string;
  provider: string;
  cached: boolean;
  attempts?: ProviderAttempt[];
}> {
  const { candidateName, resumeExcerpt, jobTitle, company, matchedSkills, atsScore, env, byok } = params;
  const cleanSkills = matchedSkills.filter((s) => !s.includes("(adjacent)")).slice(0, 6);
  const cacheKey = `cl:${await sha256Hex(`${resumeExcerpt.slice(0, 1200)}|${jobTitle}|${company}|${cleanSkills.join(",")}`)}`;

  if (!byok?.apiKey && env.AI_CACHE) {
    const hit = await env.AI_CACHE.get(cacheKey, "json");
    if (hit && typeof hit === "object") {
      return { ...(hit as { coverLetter: string; recruiterDM: string; provider: string }), cached: true };
    }
  }

  const prompt = `Write a concise, high-impact Cover Letter (3 short paragraphs, max 190 words) and a LinkedIn/Recruiter Cold DM (max 75 words) for ${candidateName} applying to ${jobTitle} at ${company}.
Only reference real facts from the resume excerpt and these verified matched skills: ${cleanSkills.join(", ")}.
Return ONLY valid JSON: {"coverLetter": "...", "recruiterDM": "..."}.

Resume Excerpt:
${resumeExcerpt.slice(0, 1400)}`;

  const { text, provider, attempts } = await runProtectedPrompt({
    prompt,
    env,
    byok,
    maxTokens: 700,
    temperature: 0.45,
    jsonMode: true,
    validate: (raw) => {
      const parsed = parseJsonObject<{ coverLetter?: string; recruiterDM?: string }>(raw);
      return Boolean(parsed?.coverLetter && parsed?.recruiterDM);
    },
  });

  if (text) {
    const parsed = parseJsonObject<{ coverLetter?: string; recruiterDM?: string }>(text);
    if (parsed?.coverLetter && parsed?.recruiterDM) {
      const result = {
        coverLetter: String(parsed.coverLetter).trim(),
        recruiterDM: String(parsed.recruiterDM).trim(),
        provider,
      };
      if (!byok?.apiKey && env.AI_CACHE) {
        await env.AI_CACHE.put(cacheKey, JSON.stringify(result), { expirationTtl: 60 * 60 * 24 * 7 });
      }
      return { ...result, cached: false, attempts };
    }
  }

  const skillsStr = cleanSkills.slice(0, 4).join(", ") || "relevant engineering technologies";
  return {
    coverLetter: [
      `Dear ${company} Hiring Team,`,
      "",
      `I am excited to apply for the ${jobTitle} position at ${company}. My background centers on ${skillsStr}, with a ${atsScore}% core skill alignment against your stated role requirements.`,
      "",
      `Across my recent roles and projects, I have focused on shipping reliable, measurable solutions using ${skillsStr}. I would welcome the opportunity to bring this hands-on execution to your team.`,
      "",
      `Thank you for your time and consideration.`,
      "",
      `Sincerely,`,
      candidateName || "Candidate",
    ].join("\n"),
    recruiterDM: `Hi! I just applied for the ${jobTitle} role at ${company}. My experience in ${skillsStr} matches your team's core requirements closely — would love to connect briefly if you're reviewing candidates this week.`,
    provider: "local-fallback",
    cached: false,
    attempts,
  };
}
