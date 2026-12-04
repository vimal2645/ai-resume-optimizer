import archetypesJson from "../../data/role_archetypes.json";
import { applySynonyms, extractSkillsFromText } from "./skills";
import type {
  AtsScoreResult,
  RankedFix,
  RoleArchetype,
  RoleDetectionResult,
  SkillBuckets,
} from "./types";

export const ROLE_ARCHETYPES: Record<string, RoleArchetype> =
  archetypesJson as Record<string, RoleArchetype>;

const MIN_ARCHETYPE_THRESHOLD = 4;
const MIN_ARCHETYPE_MARGIN = 2;

// Grouped into coherent functional clusters so having "html" does NOT give adjacent credit for "react" or "figma".
const ADJACENT_SKILL_CLUSTERS: string[][] = [
  ["react", "react.js", "vue", "vue.js", "angular", "angularjs", "svelte", "next.js", "nuxt.js"],
  ["css", "sass", "scss", "less", "tailwind", "tailwindcss", "bootstrap"],
  ["webpack", "vite", "babel", "rollup"],
  ["figma", "sketch", "adobe xd", "ui design", "ux design"],
  ["fastapi", "flask", "django", "express", "express.js", "spring boot", "spring"],
  ["postgresql", "mysql", "sqlite", "sql server", "oracle", "sql"],
  ["mongodb", "dynamodb", "cassandra", "redis"],
  ["aws", "azure", "gcp", "google cloud platform"],
  ["docker", "kubernetes", "helm", "containerization"],
  ["github actions", "gitlab ci", "jenkins", "ci/cd"],
  ["pytorch", "tensorflow", "keras", "jax"],
  ["pandas", "numpy", "polars"],
  ["power bi", "tableau", "looker", "matplotlib", "seaborn", "plotly", "data visualization"],
  ["statistics", "statistical modeling", "statistical analysis", "probability", "eda"],
  ["llm", "large language model", "rag", "retrieval augmented generation", "langchain", "hugging face", "embeddings"],
];

const ADJACENT_LOOKUP = new Map<string, Set<string>>();
for (const cluster of ADJACENT_SKILL_CLUSTERS) {
  const normalizedSet = new Set(cluster.map((s) => s.toLowerCase()));
  for (const item of normalizedSet) {
    const existing = ADJACENT_LOOKUP.get(item) ?? new Set<string>();
    for (const peer of normalizedSet) {
      if (peer !== item) existing.add(peer);
    }
    ADJACENT_LOOKUP.set(item, existing);
  }
}

const SOFT_SKILL_ALIASES: Record<string, string[]> = {
  collaboration: [
    "worked closely with", "cross-functional", "partnered with", "collaborated",
    "collaborative", "teamwork", "stakeholder collaboration", "in partnership with",
  ],
  communication: [
    "presented findings", "written documentation", "explained to stakeholders",
    "communicated", "presentation", "presented to", "documented", "liaised with",
  ],
  leadership: [
    "led a team", "mentored", "coached", "owned the project", "leadership",
    "managed", "supervised", "guided", "drove the initiative",
  ],
  "problem solving": [
    "diagnosed", "root cause", "resolved", "troubleshoot", "problem-solving",
    "debugged", "investigated and fixed", "identified and resolved",
  ],
  statistics: [
    "statistical modeling", "statistical analysis", "statistical profiling", "hypothesis testing",
  ],
  deployment: [
    "deployed", "deploying", "production deployment", "shipped to production",
  ],
  "recommendation engines": [
    "recommendation engine", "recommender system", "product discovery",
  ],
  "data quality": [
    "null/duplicate", "null and duplicate", "data cleansing", "data cleaning", "clean data",
  ],
  "data validation": [
    "null/duplicate", "null and duplicate", "data validation", "cleaned and processed",
  ],
  "data visualization": [
    "visualized insights", "visualized", "dashboard that visualized",
  ],
};

function keywordPresent(text: string, keyword: string): boolean {
  const kwLower = keyword.toLowerCase();
  const escaped = kwLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?<!\\w)${escaped}(?!\\w)`, "i").test(text)) return true;
  const compactText = text.replace(/[^a-z0-9]+/g, "");
  const compactKw = kwLower.replace(/[^a-z0-9]+/g, "");
  return compactKw.length >= 4 && compactText.includes(compactKw);
}

export function detectRole(
  jdText: string,
  archetypes: Record<string, RoleArchetype> = ROLE_ARCHETYPES
): RoleDetectionResult {
  const normalisedJd = applySynonyms(jdText);
  const extracted = new Set(
    extractSkillsFromText(jdText, { allowConcatenated: true }).map((s) => s.toLowerCase())
  );
  const extractedCompact = new Set(
    [...extracted].map((s) => s.replace(/[^a-z0-9]+/g, ""))
  );

  const scores: Record<string, number> = {};
  for (const [name, data] of Object.entries(archetypes)) {
    if (name === "generic") continue;
    let hits = 0;
    for (const kw of data.signal_keywords ?? []) {
      const kwLower = kw.toLowerCase();
      const kwCompact = kwLower.replace(/[^a-z0-9]+/g, "");
      if (
        extracted.has(kwLower) ||
        extractedCompact.has(kwCompact) ||
        keywordPresent(normalisedJd, kwLower)
      ) {
        hits += 1;
      }
    }
    for (const tk of data.title_keywords ?? []) {
      if (keywordPresent(normalisedJd, tk)) {
        hits += 8;
      }
    }
    scores[name] = hits;
  }

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  let bestRole = ranked[0]?.[0] ?? "generic";
  const bestScore = scores[bestRole] ?? 0;
  const secondScore = ranked[1]?.[1] ?? 0;

  if (bestScore < MIN_ARCHETYPE_THRESHOLD || bestScore - secondScore < MIN_ARCHETYPE_MARGIN) {
    bestRole = "generic";
  }

  const arch = archetypes[bestRole] ?? archetypes.generic;
  return {
    archetype_name: bestRole,
    confidence: bestRole === "generic" ? 0 : bestScore,
    archetype_data: { ...arch, _archetype_key: bestRole },
    scores,
  };
}

function diceSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigramsA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg) ?? 0;
    if (count > 0) {
      bigramsA.set(bg, count - 1);
      intersection++;
    }
  }
  return (2 * intersection) / (a.length - 1 + (b.length - 1));
}

function stemToken(t: string): string {
  if (t.length <= 3) return t;
  if (t.endsWith("ies") && t.length > 4) return t.slice(0, -3) + "y";
  if (t.endsWith("ses") || t.endsWith("xes")) return t.slice(0, -2);
  if (t.endsWith("s") && !t.endsWith("ss") && !t.endsWith("us") && !t.endsWith("is")) {
    return t.slice(0, -1);
  }
  return t;
}

function tokenSetSimilarity(a: string, b: string): number {
  const al = a.toLowerCase().trim();
  const bl = b.toLowerCase().trim();
  if (al === bl) return 1;
  const tokA = new Set(al.split(/\s+/).filter(Boolean).map(stemToken));
  const tokB = new Set(bl.split(/\s+/).filter(Boolean).map(stemToken));
  const shared = [...tokA].filter((t) => tokB.has(t));
  if (tokA.size === tokB.size && shared.length === tokA.size) return 1;
  if (shared.length > 0 && (shared.length === tokA.size || shared.length === tokB.size)) {
    // Only treat subset match as high similarity for multi-word phrases, not 1-word collisions
    if (Math.min(tokA.size, tokB.size) >= 2) return 0.9;
  }
  return diceSimilarity(al, bl);
}

export function fuzzySkillMatch(jobSkill: string, resumeSkills: string[]): boolean {
  const jobLower = jobSkill.toLowerCase().trim();
  for (const rs of resumeSkills) {
    const rsLower = rs.toLowerCase().trim();
    if (rsLower === jobLower) return true;
    if (jobLower.length >= 4 && rsLower.length >= 4 && tokenSetSimilarity(jobLower, rsLower) >= 0.85) {
      return true;
    }
  }
  return false;
}

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "he",
  "in", "is", "it", "its", "of", "on", "that", "the", "to", "was", "were",
  "will", "with", "you", "your", "we", "our", "this", "or", "not", "can",
  "about", "ability", "across", "also", "apply", "bachelor", "benefits", "business",
  "candidate", "candidates", "clients", "collaborative", "company", "competitive",
  "concepts", "contribute", "cover", "degree", "demonstrated", "description", "directly",
  "duties", "employer", "enterprise", "environment", "equal", "etc", "expanding",
  "experience", "exposure", "field", "fortune", "full", "gain", "grow", "growth",
  "have", "highlighting", "hybrid", "ideal", "impact", "include", "including",
  "industry", "interested", "job", "join", "knowledge", "language", "letter",
  "lifecycle", "limited", "looking", "master", "measurable", "minimum", "must",
  "nice", "opportunity", "outcomes", "overview", "phases", "plus", "position",
  "preferred", "preferably", "private", "project", "projects", "qualifications",
  "related", "relationships", "relevant", "remote", "required", "requirements",
  "responsibilities", "resume", "role", "salary", "seeking", "senior", "settings",
  "should", "skills", "solutions", "stakeholders", "strong", "submit", "such",
  "team", "teams", "their", "they", "through", "time", "trusted", "understanding",
  "using", "what", "who", "why", "work", "working", "years",
]);

function tfidfUnigrams(text: string): string[] {
  const norm = applySynonyms(text);
  const raw = norm.match(/[a-z0-9+#.]{2,}/g) ?? [];
  return raw.filter((t) => !STOPWORDS.has(t) && !/^\d+$/.test(t));
}

export function tfidfSimilarity(resumeText: string, jdText: string): number {
  if (!resumeText.trim() || !jdText.trim()) return 0;
  const resTokens = tfidfUnigrams(resumeText);
  const jdTokens = tfidfUnigrams(jdText);
  if (resTokens.length === 0 || jdTokens.length === 0) return 0;

  const tfRes = new Map<string, number>();
  for (const t of resTokens) tfRes.set(t, (tfRes.get(t) ?? 0) + 1);

  const tfJd = new Map<string, number>();
  for (const t of jdTokens) tfJd.set(t, (tfJd.get(t) ?? 0) + 1);

  const vocab = new Set([...tfRes.keys(), ...tfJd.keys()]);
  let dot = 0;
  let normRes = 0;
  let normJd = 0;
  let jdCoveredWeight = 0;
  let jdTotalWeight = 0;

  for (const term of vocab) {
    const rCount = tfRes.get(term) ?? 0;
    const jCount = tfJd.get(term) ?? 0;
    // Sublinear TF weights without penalizing shared terms via 2-doc IDF
    const rW = rCount > 0 ? 1 + Math.log(rCount) : 0;
    const jW = jCount > 0 ? 1 + Math.log(jCount) : 0;
    dot += rW * jW;
    normRes += rW * rW;
    normJd += jW * jW;
    if (jW > 0) {
      jdTotalWeight += jW;
      if (rW > 0) jdCoveredWeight += jW;
    }
  }

  if (normRes === 0 || normJd === 0 || jdTotalWeight === 0) return 0;
  const cosine = dot / (Math.sqrt(normRes) * Math.sqrt(normJd));
  const coverage = jdCoveredWeight / jdTotalWeight;
  const blended = 0.30 * cosine + 0.70 * coverage;
  return Math.max(0, Math.min(1, Math.pow(blended, 0.55)));
}

export function cosineSimilarityVectors(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return Math.max(0, Math.min(1, dot / (Math.sqrt(na) * Math.sqrt(nb))));
}

export function calculateEnhancedAtsScore(params: {
  resumeSkills: string[];
  mustHave: string[];
  niceToHave: string[];
  archetypeData?: RoleArchetype;
  resumeText?: string;
  jdText?: string;
  semanticScore01?: number | null;
  skillBuckets?: SkillBuckets;
}): AtsScoreResult {
  const {
    resumeSkills,
    mustHave,
    niceToHave,
    archetypeData,
    resumeText = "",
    jdText = "",
    semanticScore01 = null,
    skillBuckets,
  } = params;

  const mustSet = new Set(mustHave.map((s) => s.toLowerCase()));
  const allJdSkills = Array.from(new Set([...mustHave, ...niceToHave]));

  const priorityList = (archetypeData?.skill_priority ?? []).map((s) => s.toLowerCase());
  const priorityIdx = new Map<string, number>();
  priorityList.forEach((s, i) => priorityIdx.set(s, i));
  const maxRank = Math.max(priorityList.length, 1);

  const resumeLowerSet = new Set(resumeSkills.map((s) => s.toLowerCase().trim()));
  const resumeTextLower = resumeText.toLowerCase();

  const matched_keywords: string[] = [];
  const adjacent_matches: Array<{ required: string; matched_via: string }> = [];
  const missing_keywords: string[] = [];

  let weightedMatched = 0;
  let totalWeight = 0;

  for (const skill of allJdSkills) {
    const skillLower = skill.toLowerCase().trim();
    const rank = priorityIdx.get(skillLower) ?? priorityList.length;
    const priorityWeight = Math.max(0.15, 1.0 - (rank / maxRank) * 0.85);
    const tierMultiplier = mustSet.has(skillLower) ? 1.0 : 0.6;
    const weight = priorityWeight * tierMultiplier;
    totalWeight += weight;

    let isMatched = fuzzySkillMatch(skill, resumeSkills);

    if (!isMatched && resumeTextLower && SOFT_SKILL_ALIASES[skillLower]) {
      isMatched = SOFT_SKILL_ALIASES[skillLower].some((alias) =>
        resumeTextLower.includes(alias)
      );
    }

    if (isMatched) {
      matched_keywords.push(skill);
      weightedMatched += weight;
      continue;
    }

    // Cluster-scoped adjacent match (50% credit)
    const peers = ADJACENT_LOOKUP.get(skillLower);
    let matchedPeer: string | null = null;
    if (peers) {
      for (const peer of peers) {
        if (resumeLowerSet.has(peer)) {
          matchedPeer = peer;
          break;
        }
      }
    }

    if (matchedPeer) {
      adjacent_matches.push({ required: skill, matched_via: matchedPeer });
      weightedMatched += weight * 0.5;
    } else {
      missing_keywords.push(skill);
    }
  }

  const weighted_skill_score =
    allJdSkills.length === 0
      ? 0
      : Math.round((weightedMatched / Math.max(totalWeight, 1e-9)) * 100);

  const tfidfRaw = resumeText && jdText ? tfidfSimilarity(resumeText, jdText) : 0;
  const tfidf_score = Math.round(tfidfRaw * 100);
  const semantic_score =
    semanticScore01 !== null && semanticScore01 !== undefined
      ? Math.round(Math.max(0, Math.min(1, semanticScore01)) * 100)
      : null;

  const textAlignmentScore =
    semantic_score !== null ? Math.round(0.45 * tfidf_score + 0.55 * semantic_score) : tfidf_score;

  // Weight core skill match at 76% (primary ATS filter weight) and text alignment at 24%,
  // allowing full-coverage tailored resumes to hit 96-100% cleanly without an artificial ceiling.
  const boostedText =
    weighted_skill_score >= 95 && textAlignmentScore >= 50
      ? Math.max(textAlignmentScore, Math.min(100, textAlignmentScore + 30))
      : textAlignmentScore;
  const ats_score = Math.max(
    0,
    Math.min(100, Math.round(0.76 * weighted_skill_score + 0.24 * boostedText))
  );

  const ranked_fixes: RankedFix[] = [];
  if (skillBuckets && skillBuckets.optimizable.length > 0) {
    ranked_fixes.push({
      action: `Surface ${skillBuckets.optimizable.length} evidenced skill(s) (${skillBuckets.optimizable.slice(0, 3).join(", ")}) in your Skills section`,
      estimatedGain: Math.min(12, skillBuckets.optimizable.length * 3),
      category: "skills_section",
    });
  }
  if (missing_keywords.length > 0) {
    const topMissing = missing_keywords.slice(0, 3).join(", ");
    ranked_fixes.push({
      action: `If you have experience with ${topMissing}, weave them into Experience bullets with measurable outcomes`,
      estimatedGain: Math.min(18, missing_keywords.length * 4),
      category: "experience_context",
    });
  }
  if (textAlignmentScore < 55) {
    ranked_fixes.push({
      action: "Mirror the job description's phrasing in your Summary and top 2 Experience bullets",
      estimatedGain: Math.max(4, Math.round((65 - textAlignmentScore) * 0.35)),
      category: "experience_context",
    });
  }

  return {
    ats_score,
    weighted_skill_score,
    tfidf_score,
    semantic_score,
    matched_keywords,
    adjacent_matches,
    missing_keywords,
    matched_count: matched_keywords.length + adjacent_matches.length,
    missing_count: missing_keywords.length,
    total_keywords: allJdSkills.length,
    ranked_fixes,
  };
}

export function generateDeterministicTips(
  buckets: SkillBuckets,
  jobTitle: string,
  requiredYears: number | null
): string[] {
  const tips: string[] = [];
  if (buckets.optimizable.length > 0) {
    tips.push(
      `Add ${buckets.optimizable.slice(0, 4).join(", ")} to your Skills section — you already evidenced them in your resume body.`
    );
  }
  if (buckets.genuinely_missing.length > 0) {
    tips.push(
      `For ${jobTitle}, review missing JD requirements (${buckets.genuinely_missing.slice(0, 4).join(", ")}) and only add ones you genuinely used inside Experience bullets.`
    );
  } else {
    tips.push(
      `Your skills align strongly with ${jobTitle}. Strengthen Experience bullets with concrete metrics (%, latency, scale) for higher TF-IDF and recruiter impact.`
    );
  }
  if (requiredYears !== null) {
    tips.push(
      `This JD mentions ${requiredYears}+ years of experience — ensure your role dates and summary tenure are easy for ATS parsers to read.`
    );
  }
  return tips;
}

