import type {
  AuditIssue,
  ExperienceAudit,
  ParseabilityAudit,
  ParsedResume,
} from "./types";

const MONTHS: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

export interface AuditLayoutHints {
  multiColumnSuspected?: boolean;
  pageCount?: number;
}

export function auditParseability(
  parsed: ParsedResume,
  hints: AuditLayoutHints = {}
): ParseabilityAudit {
  const text = parsed.text;
  const issues: AuditIssue[] = [];
  const passed: string[] = [];
  let score = 100;

  const hasEmail = /[\w.-]+@[\w.-]+\.\w{2,}/.test(text);
  const hasPhone = /(\+?\d{1,3}[-\s.]?)?\(?\d{3}\)?[-\s.]?\d{3}[-\s.]?\d{4}|(\+91[-\s]?)?[6-9]\d{9}/.test(text);
  const hasLinkedInOrGithub = /(linkedin\.com\/in\/|github\.com\/|gitlab\.com\/|portfolio)/i.test(text);

  if (!parsed.quality.ok) {
    score -= 35;
    issues.push({
      id: "extraction-quality",
      severity: "high",
      title: "Low text extraction quality",
      detail: parsed.quality.warning,
    });
  } else {
    passed.push("Text is cleanly selectable and machine-readable");
  }

  if (hints.multiColumnSuspected) {
    score -= 15;
    issues.push({
      id: "multi-column",
      severity: "medium",
      title: "Multi-column layout detected",
      detail:
        "Legacy ATS parsers can read multi-column PDFs out of order. A single-column layout is safest.",
    });
  } else {
    passed.push("Single-column reading order looks clean");
  }

  if (!hasEmail) {
    score -= 10;
    issues.push({
      id: "missing-email",
      severity: "high",
      title: "No email address detected",
      detail: "Ensure your email is in plain body text (not inside a PDF header graphic).",
    });
  } else {
    passed.push("Email address detected");
  }

  if (!hasPhone) {
    score -= 5;
    issues.push({
      id: "missing-phone",
      severity: "medium",
      title: "No phone number detected",
      detail: "Include a standard phone number so recruiters can reach you directly.",
    });
  }

  if (!hasLinkedInOrGithub) {
    score -= 5;
    issues.push({
      id: "missing-links",
      severity: "info",
      title: "No LinkedIn or GitHub URL detected",
      detail: "Adding a LinkedIn or GitHub URL increases recruiter verification trust.",
    });
  } else {
    passed.push("Profile link (LinkedIn/GitHub) detected");
  }

  if (!parsed.skills_heading_found) {
    score -= 12;
    issues.push({
      id: "missing-skills-heading",
      severity: "high",
      title: "Skills section heading not recognized",
      detail:
        "Use a standard heading like 'Technical Skills' or 'Skills' so ATS classifiers locate your stack.",
    });
  } else {
    passed.push(`Standard Skills heading detected ("${parsed.skills_heading_label}")`);
  }

  if (!parsed.sections.experience) {
    score -= 10;
    issues.push({
      id: "missing-experience-heading",
      severity: "medium",
      title: "Experience section heading not detected",
      detail: "Use 'Experience' or 'Work Experience' as a standalone heading.",
    });
  } else {
    passed.push("Experience section detected");
  }

  const bullets = parsed.bullets;
  const quantifiedCount = bullets.filter((b) =>
    /(\d+%|\$\d+|\d+x|\b\d{2,}\b)/i.test(b)
  ).length;
  const quantifiedBulletRatio =
    bullets.length > 0 ? quantifiedCount / bullets.length : 0;

  if (bullets.length > 0 && quantifiedBulletRatio < 0.25) {
    score -= 8;
    issues.push({
      id: "low-quantification",
      severity: "medium",
      title: "Few quantified impact metrics in bullets",
      detail: `Only ${quantifiedCount}/${bullets.length} bullets include numbers, percentages, or scale metrics.`,
    });
  } else if (bullets.length > 0) {
    passed.push(`${quantifiedCount}/${bullets.length} bullets include measurable metrics`);
  }

  const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
  const pageCount = hints.pageCount ?? 1;
  if (pageCount > 1 || wordCount > 650) {
    score -= 5;
    issues.push({
      id: "multi-page-length",
      severity: "medium",
      title:
        pageCount > 1
          ? `${pageCount}-page resume detected — 1 page recommended`
          : `Long resume (${wordCount} words) — 1 page recommended`,
      detail:
        "Most recruiters and ATS screeners prefer a crisp 1-page resume. Use 'Condense to 1 Page' in AI Tailor & Clean ATS PDF unless you have 10+ years of executive history.",
    });
  } else {
    passed.push("Resume length fits crisp 1-page recruiter standard");
  }

  return {
    score: Math.max(0, Math.min(100, score)),
    passed,
    issues,
    contact: { hasEmail, hasPhone, hasLinkedInOrGithub },
    quantifiedBulletRatio,
  };
}

export function auditExperienceYears(
  resumeText: string,
  requiredYears: number | null,
  experienceSectionText?: string
): ExperienceAudit {
  const source = experienceSectionText?.trim() ? experienceSectionText : resumeText;
  const now = new Date();
  const currentMonthIdx = now.getFullYear() * 12 + now.getMonth();

  const ranges: Array<[number, number, string]> = [];

  // Match "Jan 2021 - Present", "2020 - 2023", "03/2021 – 11/2024"
  const monthYearRangeRe =
    /\b([A-Za-z]{3,9})\s+(\d{4})\s*(?:\-|–|—|to)\s*(?:([A-Za-z]{3,9})\s+(\d{4})|(present|current|now|till date))\b/gi;
  for (const m of source.matchAll(monthYearRangeRe)) {
    const startMon = MONTHS[m[1].toLowerCase()];
    const startYear = Number.parseInt(m[2], 10);
    if (startMon === undefined || startYear < 1980 || startYear > now.getFullYear() + 1) continue;
    const startIdx = startYear * 12 + startMon;
    let endIdx = currentMonthIdx;
    if (!m[5] && m[3] && m[4]) {
      const endMon = MONTHS[m[3].toLowerCase()] ?? 11;
      const endYear = Number.parseInt(m[4], 10);
      endIdx = endYear * 12 + endMon;
    }
    if (endIdx >= startIdx && endIdx - startIdx <= 300) {
      ranges.push([startIdx, endIdx, m[0]]);
    }
  }

  // Fallback year-only ranges if no month-year ranges matched
  if (ranges.length === 0) {
    const yearRangeRe =
      /\b((?:19|20)\d{2})\s*(?:\-|–|—|to)\s*((?:19|20)\d{2}|present|current|now)\b/gi;
    for (const m of source.matchAll(yearRangeRe)) {
      const startYear = Number.parseInt(m[1], 10);
      const startIdx = startYear * 12;
      const endIdx = /^(present|current|now)$/i.test(m[2])
        ? currentMonthIdx
        : Number.parseInt(m[2], 10) * 12 + 11;
      if (endIdx >= startIdx && endIdx - startIdx <= 300) {
        ranges.push([startIdx, endIdx, m[0]]);
      }
    }
  }

  let estimatedYears: number | null = null;
  if (ranges.length > 0) {
    ranges.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const [s, e] of ranges) {
      if (merged.length === 0 || s > merged[merged.length - 1][1]) {
        merged.push([s, e]);
      } else {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
      }
    }
    const totalMonths = merged.reduce((sum, [s, e]) => sum + Math.max(1, e - s + 1), 0);
    estimatedYears = Math.round((totalMonths / 12) * 10) / 10;
  } else {
    // Check explicit "X years of experience" claim in summary
    const claim = resumeText.match(/\b(\d{1,2})\+?\s+years?\s+(?:of\s+)?experience\b/i);
    if (claim) {
      estimatedYears = Number.parseInt(claim[1], 10);
    }
  }

  let status: ExperienceAudit["status"] = "unknown";
  let message = "Could not verify total years of experience from resume dates.";

  if (estimatedYears !== null && requiredYears !== null) {
    if (estimatedYears >= requiredYears + 1.5) {
      status = "exceeds";
      message = `Estimated ~${estimatedYears} yrs experience meets/exceeds the JD's ${requiredYears}+ yrs requirement.`;
    } else if (estimatedYears >= requiredYears) {
      status = "match";
      message = `Estimated ~${estimatedYears} yrs experience matches the JD's ${requiredYears}+ yrs requirement.`;
    } else {
      status = "shortfall";
      message = `JD asks for ${requiredYears}+ yrs, while detected dates total ~${estimatedYears} yrs. Highlight relevant project/internship tenure if applicable.`;
    }
  } else if (estimatedYears !== null) {
    status = "match";
    message = `Detected ~${estimatedYears} yrs of dated experience (JD did not specify a minimum).`;
  } else if (requiredYears !== null) {
    message = `JD specifies ${requiredYears}+ yrs experience, but no clear date ranges were detected on your resume.`;
  }

  return {
    estimatedYears,
    requiredYears,
    status,
    message,
    dateRangesFound: ranges.map((r) => r[2]),
  };
}

