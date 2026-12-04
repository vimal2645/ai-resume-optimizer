import {
  JD_FALSE_POSITIVE_BLOCKLIST,
  applySynonyms,
  extractSkillsFromText,
} from "./skills";
import type {
  ExtractionQuality,
  ParsedJD,
  ParsedResume,
  ResumeSections,
} from "./types";

const SECTION_PATTERNS: Record<keyof Omit<ResumeSections, "other">, RegExp> = {
  summary: /^(summary|objective|profile|about\s*me|about|overview|personal\s*profile|professional\s*summary|career\s*summary|executive\s*summary|profile\s*summary|summary\s*of\s*qualifications|career\s*objective)\s*:?\s*$/i,
  experience: /^(experience|work\s*experience|professional\s*experience|technical\s*experience|relevant\s*experience|employment|employment\s*history|work\s*history|career\s*history|career\s*highlights|internships?)\s*:?\s*$/i,
  skills: /^(skills|technical\s*skills?|skills?(?:\s*(?:&|\/|and)\s*(?:tools|technologies|expertise|competencies))?|core\s*competencies|competencies|technologies(?:\s*(?:&|\/|and)\s*tools)?|tools(?:\s*(?:&|\/|and)\s*technologies)?|expertise|key\s*skills?|relevant\s*skills?|technical\s*proficiencies|technical\s*competencies|areas\s*of\s*expertise|professional\s*skills?|hard\s*skills?|software\s*skills?|programming\s*skills?)\s*:?\s*$/i,
  education: /^(education|educational\s*background|academic\s*background|qualifications|academics)\s*:?\s*$/i,
  projects: /^(projects|personal\s*projects|key\s*projects|technical\s*projects|academic\s*projects|side\s*projects|open\s*source|portfolio)\s*:?\s*$/i,
  certifications: /^(certifications|certificates|credentials|licenses|courses|training)\s*:?\s*$/i,
  achievements: /^(achievements|accomplishments|awards|honors)\s*:?\s*$/i,
};

const SKILLS_HEADING_ALIASES = [
  "technical skills",
  "skills",
  "relevant skills",
  "core competencies",
  "competencies",
  "technologies",
  "expertise",
  "key skills",
  "technical proficiencies",
  "areas of expertise",
  "professional skills",
  "hard skills",
  "software skills",
  "programming skills",
];

// Tightened regex: matches standalone heading OR "Skills: Python, SQL" (colon/dash inline),
// preventing false matches on prose like "Skills developed over 5 years included..."
const SKILLS_HEADING_FALLBACK_RE = new RegExp(
  `^\\s*(?:[^\\w\\s]*\\s*)?(${SKILLS_HEADING_ALIASES.map((a) => a.replace(/\s+/g, "\\s+")).join("|")})(?:\\s*[:\\-\u2013].*|\\s*)$`,
  "i"
);

const OTHER_SECTION_HEADING_RE =
  /^(summary|objective|profile|about me|professional summary|career objective|experience|work experience|professional experience|employment|work history|career history|education|educational background|academic background|qualifications|academics|projects|personal projects|key projects|side projects|open source|portfolio|certifications|certificates|credentials|licenses|courses|training|achievements|accomplishments|awards|honors)\s*:?\s*$/i;

export function splitMergedTokens(text: string): string {
  const techWords = [
    "Databases", "Tools", "DevOps", "Projects", "Certifications",
    "SQLite", "MongoDB", "PostgreSQL", "MySQL", "Docker", "Kubernetes",
    "Swagger", "Grafana", "JWT", "Auth", "RAG", "LLM",
  ];
  let out = text;
  for (const word of techWords) {
    const pattern =
      word === "Auth"
        ? new RegExp(`(?<![oO])(?<=[A-Za-z])(?=${word})`, "gi")
        : new RegExp(`(?<=[A-Za-z])(?=${word})`, "gi");
    out = out.replace(pattern, " ");
  }
  return out;
}

export function charEntropy(text: string): number {
  if (!text) return 0;
  const freq = new Map<string, number>();
  for (const ch of text) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  const n = text.length;
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / n;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export function checkExtractionQuality(text: string): ExtractionQuality {
  const clean = text.trim();
  if (!clean) {
    return {
      ok: false,
      warning:
        "No text could be extracted from your resume. It may be scanned, image-based, or password-protected.",
      charCount: 0,
      entropy: 0,
      alphaRatio: 0,
    };
  }
  let alpha = 0;
  for (const ch of clean) {
    if (/[a-zA-Z]/.test(ch)) alpha++;
  }
  const alphaRatio = alpha / Math.max(clean.length, 1);
  const entropy = charEntropy(clean);

  if (clean.length < 200) {
    return {
      ok: false,
      warning: `Only ${clean.length} characters were extracted — complex tables, multi-column layouts, or embedded images may be blocking ATS readability.`,
      charCount: clean.length,
      entropy,
      alphaRatio,
    };
  }
  if (entropy < 3.0) {
    return {
      ok: false,
      warning:
        "Extracted text appears garbled or repetitive. This often happens with scanned PDFs or custom font encodings.",
      charCount: clean.length,
      entropy,
      alphaRatio,
    };
  }
  if (alphaRatio < 0.4) {
    return {
      ok: false,
      warning:
        "Less than 40% of extracted text is readable alphabetic characters. Heavy tables or graphics may break ATS parsing.",
      charCount: clean.length,
      entropy,
      alphaRatio,
    };
  }

  return {
    ok: true,
    warning: "",
    charCount: clean.length,
    entropy,
    alphaRatio,
  };
}

export function segmentResumeText(text: string): ResumeSections {
  const buckets: Record<keyof ResumeSections, string[]> = {
    summary: [],
    experience: [],
    skills: [],
    education: [],
    projects: [],
    certifications: [],
    achievements: [],
    other: [],
  };
  let current: keyof ResumeSections = "other";

  for (const line of text.split(/\r?\n/)) {
    const rawTrimmed = line.trim();
    const collapsed = rawTrimmed
      .split(/\s{2,}/)
      .map((chunk) => {
        const toks = chunk.split(" ");
        return toks.length >= 4 && toks.every((t) => /^[A-Za-z&/]$/.test(t)) ? toks.join("") : chunk;
      })
      .join(" ")
      .replace(/^[•▪●◦◆❖➤➢►▸*\-\s]+|[─━═_]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    let matched: keyof ResumeSections | null = null;
    for (const [sec, pattern] of Object.entries(SECTION_PATTERNS)) {
      if (pattern.test(rawTrimmed) || (collapsed && pattern.test(collapsed))) {
        matched = sec as keyof ResumeSections;
        break;
      }
    }
    if (matched) {
      current = matched;
    } else {
      buckets[current].push(line);
    }
  }

  return {
    summary: buckets.summary.join("\n").trim(),
    experience: buckets.experience.join("\n").trim(),
    skills: buckets.skills.join("\n").trim(),
    education: buckets.education.join("\n").trim(),
    projects: buckets.projects.join("\n").trim(),
    certifications: buckets.certifications.join("\n").trim(),
    achievements: buckets.achievements.join("\n").trim(),
    other: buckets.other.join("\n").trim(),
  };
}

export function extractSkillsSectionText(
  fullText: string,
  sections: ResumeSections
): { text: string; found: boolean; label: string } {
  if (sections.skills.trim()) {
    return { text: sections.skills.trim(), found: true, label: "skills" };
  }

  const lines = fullText.split(/\r?\n/);
  let inside = false;
  let label = "";
  const collected: string[] = [];

  for (const line of lines) {
    const stripped = line.trim();
    if (!inside) {
      if (SKILLS_HEADING_FALLBACK_RE.test(stripped)) {
        inside = true;
        label = stripped;
        // If inline content follows a colon/dash on the heading line, include it
        const inlineSplit = stripped.split(/[:\-\u2013]/);
        if (inlineSplit.length > 1 && inlineSplit.slice(1).join(":").trim()) {
          collected.push(inlineSplit.slice(1).join(":").trim());
        }
      }
    } else {
      if (stripped && OTHER_SECTION_HEADING_RE.test(stripped)) break;
      if (stripped && SECTION_PATTERNS.skills.test(stripped)) break;
      collected.push(line);
    }
  }

  if (inside && collected.length > 0) {
    return { text: collected.join("\n").trim(), found: true, label };
  }
  return { text: "", found: false, label: "" };
}

export function extractExperienceBullets(sections: ResumeSections, fullText: string): string[] {
  const source = [sections.experience, sections.projects].filter(Boolean).join("\n") || fullText;
  const rawLines = source.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  // Merge multi-line wrapped bullets into single logical bullets
  const mergedLines: string[] = [];
  const isRoleOrHeaderLine = (line: string) =>
    /\b((?:19|20)\d{2}|present|current)\b/i.test(line) && line.length < 110;

  for (const line of rawLines) {
    const startsBullet = /^[•\-\*\u2022\u25CF\u25AA▪]\s*/.test(line);
    if (startsBullet) {
      mergedLines.push(line);
    } else if (
      mergedLines.length > 0 &&
      /^[•\-\*\u2022\u25CF\u25AA▪]/.test(mergedLines[mergedLines.length - 1]) &&
      !isRoleOrHeaderLine(line) &&
      !OTHER_SECTION_HEADING_RE.test(line) &&
      !/[.!?]$/.test(mergedLines[mergedLines.length - 1])
    ) {
      mergedLines[mergedLines.length - 1] = `${mergedLines[mergedLines.length - 1]} ${line}`;
    } else {
      mergedLines.push(line);
    }
  }

  const bullets: string[] = [];
  const seen = new Set<string>();

  for (const line of mergedLines) {
    const isBullet = /^[•\-\*\u2022\u25CF\u25AA▪]\s*/.test(line);
    const cleaned = line.replace(/^[•\-\*\u2022\u25CF\u25AA▪]\s*/, "").trim();
    if (cleaned.length < 25 || cleaned.length > 450) continue;
    if (
      !isBullet &&
      !/\b(built|developed|designed|led|implemented|created|improved|reduced|increased|deployed|managed|architected|automated|engineered|optimized|analyzed|cleaned)\b/i.test(
        cleaned
      )
    ) {
      continue;
    }
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      bullets.push(cleaned);
    }
    if (bullets.length >= 25) break;
  }
  return bullets;
}

export function parseResumeText(rawText: string): ParsedResume {
  const text = splitMergedTokens(rawText.trim());
  const quality = checkExtractionQuality(text);
  const sections = segmentResumeText(text);
  const skills_full = extractSkillsFromText(text);
  const skillsSec = extractSkillsSectionText(text, sections);
  const skills_in_skills_section = skillsSec.text
    ? extractSkillsFromText(skillsSec.text)
    : [];
  const bullets = extractExperienceBullets(sections, text);

  const skills_section_warning = skillsSec.found
    ? ""
    : "Couldn't identify a Skills section heading in your resume. Add a heading such as 'Technical Skills' or 'Core Competencies' for accurate placement.";

  return {
    text,
    sections,
    skills_full,
    skills_in_skills_section,
    bullets,
    quality,
    skills_heading_found: skillsSec.found,
    skills_heading_label: skillsSec.label,
    skills_section_warning,
  };
}

export function extractMinYearsFromJD(jdText: string): number | null {
  const matches = [
    ...jdText.matchAll(/\b(\d{1,2})\s*(?:\+|to|\-|\u2013)?\s*(?:\d{1,2})?\s+years?\s+(?:of\s+)?(?:experience|exp|relevant)/gi),
    ...jdText.matchAll(/(?:minimum|at least)\s+(\d{1,2})\s+years?/gi),
  ];
  const years = matches
    .map((m) => Number.parseInt(m[1], 10))
    .filter((n) => Number.isFinite(n) && n >= 0 && n <= 25);
  if (years.length === 0) return null;
  return Math.max(...years);
}

export function parseJobDescription(jobText: string): ParsedJD {
  const normalisedJd = applySynonyms(jobText);

  // Preserve appearance order instead of alphabetical sorting
  const orderedSkills = extractSkillsFromText(normalisedJd, {
    allowConcatenated: true,
    preserveOrder: true,
  }).filter((s) => !JD_FALSE_POSITIVE_BLOCKLIST.has(s.trim().toLowerCase()));

  // Split around explicit "Nice to have" / "Preferred" / "Bonus" section if present
  const niceMarker = jobText.search(
    /\b(nice\s+to\s+have|preferred\s+(?:qualifications|skills)|bonus\s+points?|good\s+to\s+have|optional)\b/i
  );

  let must_have: string[];
  let nice_to_have: string[];

  if (niceMarker !== -1) {
    const requiredPart = applySynonyms(jobText.slice(0, niceMarker));
    const preferredPart = applySynonyms(jobText.slice(niceMarker));
    const reqSkills = extractSkillsFromText(requiredPart, {
      allowConcatenated: true,
      preserveOrder: true,
    }).filter((s) => !JD_FALSE_POSITIVE_BLOCKLIST.has(s.trim().toLowerCase()));
    const prefSkills = extractSkillsFromText(preferredPart, {
      allowConcatenated: true,
      preserveOrder: true,
    }).filter((s) => !JD_FALSE_POSITIVE_BLOCKLIST.has(s.trim().toLowerCase()));

    const reqSet = new Set(reqSkills.map((s) => s.toLowerCase()));
    must_have = reqSkills;
    nice_to_have = prefSkills.filter((s) => !reqSet.has(s.toLowerCase()));
    if (must_have.length === 0 && nice_to_have.length > 0) {
      must_have = nice_to_have;
      nice_to_have = [];
    }
  } else {
    const splitIdx = orderedSkills.length <= 2 ? orderedSkills.length : Math.ceil((orderedSkills.length * 2) / 3);
    must_have = orderedSkills.slice(0, splitIdx);
    nice_to_have = orderedSkills.slice(splitIdx);
  }

  const titlePatterns = [
    /(?:job title|position|role|title)\s*[:\-\u2013]\s*([A-Za-z][A-Za-z\s/&,\-]{2,60})/i,
    /(?:we are looking for|seeking|hiring)\s+(?:a|an)\s+([A-Za-z][A-Za-z\s/&,\-]{2,60})/i,
    /(?:^|\n)([A-Z][A-Za-z\s/&\-]{3,45})\s*(?:\n|$)/,
  ];
  let job_title = "Technical Position";
  for (const pat of titlePatterns) {
    const m = jobText.match(pat);
    if (m && m[1]) {
      const candidate = m[1]
        .replace(/\s+(?:to|who|with|that|whose|responsible|experienced)\b.*$/i, "")
        .trim()
        .replace(/[.,;:]+$/, "");
      if (candidate.length >= 3 && candidate.length <= 55) {
        job_title = candidate;
        break;
      }
    }
  }

  const companyPatterns = [
    /(?:company|employer|organisation|organization)\s*[:\-\u2013]\s*([A-Za-z0-9][A-Za-z0-9\s&.,\-]{1,55})/i,
    /(?:join|joining)\s+([A-Z][A-Za-z0-9\s&.,\-]{2,40})/,
  ];
  let company = "Company";
  for (const pat of companyPatterns) {
    const m = jobText.match(pat);
    if (m && m[1]) {
      const candidate = m[1].trim().replace(/[.,;:]+$/, "");
      if (candidate.length >= 2 && candidate.length <= 60) {
        company = candidate;
        break;
      }
    }
  }

  const jdLower = jobText.toLowerCase();
  let experience: "Entry" | "Mid" | "Senior" = "Mid";
  if (/(senior|lead|principal|staff|7\+ year|8\+ year|10\+ year)/.test(jdLower)) {
    experience = "Senior";
  } else if (/(junior|entry|fresher|graduate|intern|0-2 year|1-2 year)/.test(jdLower)) {
    experience = "Entry";
  }

  return {
    must_have,
    nice_to_have,
    job_title,
    company,
    experience,
    min_years_required: extractMinYearsFromJD(jobText),
    raw_skills: orderedSkills,
  };
}

