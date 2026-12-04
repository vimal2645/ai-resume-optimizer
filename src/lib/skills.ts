import skillsDbJson from "../../data/skills_db.json";
import synonymMapJson from "../../data/synonym_map.json";
import type { SkillBuckets } from "./types";

export const SKILLS_DB: string[] = skillsDbJson as string[];
export const SYNONYM_MAP: Record<string, string> = synonymMapJson as Record<string, string>;

export const COMMON_WORDS_BLOCKLIST = new Set([
  "make", "build", "do", "let's", "can", "will", "framework",
  "tool", "system", "software", "product", "design", "test",
  "support", "create", "manage", "lead", "develop", "code",
  "drive", "plan", "time", "work", "use", "help", "need",
  "innovation", "innovative", "optimization", "optimize", "improvement",
  "quality", "solutions", "solution", "results", "business", "team",
]);

export const JD_FALSE_POSITIVE_BLOCKLIST = new Set([
  "streaming", "communication", "management", "writing", "reading",
  "planning", "organization", "collaboration", "teamwork", "leadership",
  "adaptability", "creativity", "innovation", "attention to detail",
  "problem solving", "critical thinking", "presentation",
  "presentation skills", "negotiation", "time management", "multitasking",
  "self-motivated", "team player", "emotional intelligence", "eq",
  "layout", "motion", "color theory", "composition",
  "research", "experiment", "debug", "optimize", "improve",
  "explore", "learn", "understand", "solve", "build",
  "ship", "own", "take ownership", "product thinking",
  "curiosity", "fundamentals", "problem-solving",
  "programming fundamentals", "hands-on",
]);

const CANONICAL_DISPLAY_CASE: Record<string, string> = {
  "aws": "AWS",
  "gcp": "GCP",
  "sql": "SQL",
  "t-sql": "T-SQL",
  "pl/sql": "PL/SQL",
  "nosql": "NoSQL",
  "html": "HTML",
  "css": "CSS",
  "scss": "SCSS",
  "sass": "Sass",
  "javascript": "JavaScript",
  "typescript": "TypeScript",
  "node.js": "Node.js",
  "next.js": "Next.js",
  "nuxt.js": "Nuxt.js",
  "react.js": "React.js",
  "vue.js": "Vue.js",
  "express.js": "Express.js",
  "asp.net": "ASP.NET",
  ".net": ".NET",
  "c++": "C++",
  "c#": "C#",
  "php": "PHP",
  "r": "R",
  "go": "Go",
  "rest api": "REST API",
  "restful api": "RESTful API",
  "graphql": "GraphQL",
  "grpc": "gRPC",
  "ci/cd": "CI/CD",
  "mlops": "MLOps",
  "devops": "DevOps",
  "devsecops": "DevSecOps",
  "llm": "LLM",
  "nlp": "NLP",
  "rag": "RAG",
  "etl": "ETL",
  "elt": "ELT",
  "ocr": "OCR",
  "gpu": "GPU",
  "cuda": "CUDA",
  "api": "API",
  "jwt": "JWT",
  "oauth": "OAuth",
  "sso": "SSO",
  "saml": "SAML",
  "iam": "IAM",
  "rbac": "RBAC",
  "siem": "SIEM",
  "soc": "SOC",
  "pki": "PKI",
  "owasp": "OWASP",
  "gdpr": "GDPR",
  "ui design": "UI Design",
  "ux design": "UX Design",
  "wcag": "WCAG",
  "seo": "SEO",
  "pwa": "PWA",
  "sre": "SRE",
  "kpi": "KPI",
  "okr": "OKR",
  "b2b": "B2B",
  "b2c": "B2C",
  "gtm": "Go-to-Market",
  "crm": "CRM",
  "rfp": "RFP",
  "mvp": "MVP",
  "ios": "iOS",
  "android sdk": "Android SDK",
  "swiftui": "SwiftUI",
  "postgresql": "PostgreSQL",
  "mysql": "MySQL",
  "mongodb": "MongoDB",
  "sqlite": "SQLite",
  "pytorch": "PyTorch",
  "tensorflow": "TensorFlow",
  "scikit-learn": "scikit-learn",
  "xgboost": "XGBoost",
  "lightgbm": "LightGBM",
  "fastapi": "FastAPI",
  "numpy": "NumPy",
  "pandas": "pandas",
  "power bi": "Power BI",
  "github actions": "GitHub Actions",
  "gitlab ci": "GitLab CI",
  "elk stack": "ELK Stack",
  "google cloud platform": "Google Cloud Platform",
  "large language model": "Large Language Model",
  "machine learning": "Machine Learning",
  "deep learning": "Deep Learning",
  "natural language processing": "Natural Language Processing",
  "retrieval augmented generation": "Retrieval Augmented Generation",
  "generative ai": "Generative AI",
  "computer vision": "Computer Vision",
  "a/b testing": "A/B Testing",
  "erp": "ERP",
  "json": "JSON",
  "sap": "SAP",
  "rop": "ROP",
  "eoq": "EOQ",
  "eda": "EDA",
  "bi": "BI",
};

export function formatSkillDisplay(skill: string): string {
  const clean = skill.trim();
  const lower = clean.toLowerCase();
  if (CANONICAL_DISPLAY_CASE[lower]) {
    return CANONICAL_DISPLAY_CASE[lower];
  }
  return clean.replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Precompile synonym patterns sorted longest-first once at module load
const COMPILED_SYNONYMS: Array<{ regex: RegExp; canonical: string }> = Object.entries(SYNONYM_MAP)
  .sort((a, b) => b[0].length - a[0].length)
  .map(([alias, canonical]) => {
    const aliasLower = alias.toLowerCase();
    const startBoundary = aliasLower === "js" ? "(?<![\\w.])" : "(?<!\\w)";
    const endBoundary = aliasLower === "node" ? "(?![\\w.])" : "(?!\\w)";
    return {
      regex: new RegExp(`${startBoundary}${escapeRegex(aliasLower)}${endBoundary}`, "gi"),
      canonical,
    };
  });

export function applySynonyms(text: string, customMap?: Record<string, string>): string {
  let result = text.replace(/[\u2010-\u2015\u2212]/g, "-").toLowerCase();
  if (!customMap) {
    for (const entry of COMPILED_SYNONYMS) {
      result = result.replace(entry.regex, entry.canonical);
    }
    return result;
  }
  const entries = Object.entries(customMap).sort((a, b) => b[0].length - a[0].length);
  for (const [alias, canonical] of entries) {
    const aliasLower = alias.toLowerCase();
    const startBoundary = aliasLower === "js" ? "(?<![\\w.])" : "(?<!\\w)";
    const endBoundary = aliasLower === "node" ? "(?![\\w.])" : "(?!\\w)";
    const re = new RegExp(`${startBoundary}${escapeRegex(aliasLower)}${endBoundary}`, "gi");
    result = result.replace(re, canonical);
  }
  return result;
}

// Build fast single-pass Trie / index for SKILLS_DB once at module load
const FILTERED_SKILLS = SKILLS_DB.filter((s) => !COMMON_WORDS_BLOCKLIST.has(s.toLowerCase()));

// Word-token Trie for fast O(text_length) multi-phrase extraction
interface TrieNode {
  children: Map<string, TrieNode>;
  skill?: string;
}

const HYPHENATED_LITERALS = new Set([
  "scikit-learn",
  "go-to-market",
  "e-commerce",
  "a/b",
  "ci/cd",
]);

function tokenizeNormalized(text: string): Array<{ token: string; start: number; end: number }> {
  const tokens: Array<{ token: string; start: number; end: number }> = [];
  // Keep +, #, ., /, - inside tech tokens like c++, c#, node.js, ci/cd, scikit-learn
  const re = /[a-z0-9][a-z0-9+#./-]*/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const tok = match[0].toLowerCase().replace(/^[./-]+|[./-]+$/g, "");
    if (!tok) continue;
    if (tok.includes("-") && !HYPHENATED_LITERALS.has(tok)) {
      const parts = tok.split("-").filter(Boolean);
      for (const part of parts) {
        tokens.push({ token: part, start: match.index, end: match.index + match[0].length });
      }
    } else {
      tokens.push({ token: tok, start: match.index, end: match.index + match[0].length });
    }
  }
  return tokens;
}

const SKILL_TRIE: TrieNode = { children: new Map() };
const SPECIAL_SKILLS: Array<{ skill: string; regex: RegExp; compact: string }> = [];

for (const skill of FILTERED_SKILLS) {
  const lower = skill.toLowerCase();
  const compact = lower.replace(/[^a-z0-9]+/g, "");
  const regex = new RegExp(`(?<!\\w)${escapeRegex(lower)}(?!\\w)`, "i");
  SPECIAL_SKILLS.push({ skill, regex, compact });

  // Insert into token trie when cleanly tokenizable (handles multi-word phrases in O(N))
  const parts = lower.split(/\s+/).filter(Boolean);
  if (parts.length > 0 && !parts[0].startsWith(".")) {
    let node = SKILL_TRIE;
    for (const p of parts) {
      let next = node.children.get(p);
      if (!next) {
        next = { children: new Map() };
        node.children.set(p, next);
      }
      node = next;
    }
    node.skill = skill;
  }
}

export interface ExtractSkillsOptions {
  allowConcatenated?: boolean;
  preserveOrder?: boolean;
}

export function extractSkillsFromText(
  text: string,
  options: ExtractSkillsOptions = {}
): string[] {
  const { allowConcatenated = false, preserveOrder = false } = options;
  const normalised = applySynonyms(text);
  const tokens = tokenizeNormalized(normalised);

  const orderedFound: string[] = [];
  const foundSet = new Set<string>();

  const recordSkill = (skill: string) => {
    const lower = skill.toLowerCase();
    if (COMMON_WORDS_BLOCKLIST.has(lower) || foundSet.has(skill)) return;
    foundSet.add(skill);
    orderedFound.push(skill);
  };

  // 1. O(tokens) Trie scan
  for (let i = 0; i < tokens.length; i++) {
    let node: TrieNode | undefined = SKILL_TRIE;
    for (let j = i; j < tokens.length; j++) {
      node = node.children.get(tokens[j].token);
      if (!node) break;
      if (node.skill) {
        recordSkill(node.skill);
      }
    }
  }

  // 2. Check special symbol terms (like ".net", "c++", "c#") or concatenated lines
  const compactSources: string[] = [];
  if (allowConcatenated) {
    const lines = normalised.split(/\r?\n/);
    for (const line of lines) {
      const isSkillLine = /\b(key skills?|technical skills?|technologies|requirements?)\b/i.test(line);
      const nonSpace = line.replace(/\s+/g, "").length;
      const spaceCount = (line.match(/\s/g) || []).length;
      if (isSkillLine || (nonSpace >= 30 && spaceCount <= 2)) {
        compactSources.push(line.replace(/[^a-z0-9]+/g, ""));
      }
    }
  }

  for (const entry of SPECIAL_SKILLS) {
    const lower = entry.skill.toLowerCase();
    const needsFallbackRegex =
      lower.startsWith(".") || lower.includes("+") || lower.includes("#") || lower.includes("/");
    if (needsFallbackRegex && entry.regex.test(normalised)) {
      recordSkill(entry.skill);
      continue;
    }
    if (
      allowConcatenated &&
      entry.compact.length >= 4 &&
      compactSources.some((src) => src.includes(entry.compact))
    ) {
      recordSkill(entry.skill);
    }
  }

  // Remove short terms that only matched as part of a longer skill (e.g. "java" inside "javascript")
  const finalList = orderedFound.filter((skill) => {
    const lower = skill.toLowerCase();
    if (lower.length >= 5) return true;
    const standalone = new RegExp(`(?<!\\w)${escapeRegex(lower)}(?!\\w)`, "i").test(normalised);
    const containedInLonger = orderedFound.some(
      (other) => other !== skill && other.toLowerCase().includes(lower) && other.length > skill.length
    );
    return standalone || !containedInLonger;
  });

  return preserveOrder ? finalList : [...finalList].sort();
}

export function classifySkills(
  jdSkills: string[],
  skillsFull: string[],
  skillsInSkillsSection: string[],
  customMap?: Record<string, string>
): SkillBuckets {
  const canon = (s: string) => applySynonyms(s, customMap).toLowerCase().trim();
  const fullCanon = new Set(skillsFull.map(canon));
  const listedCanon = new Set(skillsInSkillsSection.map(canon));

  const already_listed: string[] = [];
  const optimizable: string[] = [];
  const genuinely_missing: string[] = [];

  for (const skill of jdSkills) {
    const c = canon(skill);
    if (listedCanon.has(c)) {
      already_listed.push(skill);
    } else if (fullCanon.has(c)) {
      optimizable.push(skill);
    } else {
      genuinely_missing.push(skill);
    }
  }

  return { already_listed, optimizable, genuinely_missing };
}

