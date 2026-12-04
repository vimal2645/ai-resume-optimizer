export type BucketName = "already_listed" | "optimizable" | "genuinely_missing";

export interface RoleArchetype {
  display_name: string;
  title_keywords?: string[];
  signal_keywords: string[];
  skill_priority: string[];
  preferred_section_order?: string[];
  summary_template?: string;
  role_label?: string;
}

export interface ExtractionQuality {
  ok: boolean;
  warning: string;
  charCount: number;
  entropy: number;
  alphaRatio: number;
}

export interface ResumeSections {
  summary: string;
  experience: string;
  skills: string;
  education: string;
  projects: string;
  certifications: string;
  achievements: string;
  other: string;
}

export interface ParsedResume {
  text: string;
  sections: ResumeSections;
  skills_full: string[];
  skills_in_skills_section: string[];
  bullets: string[];
  quality: ExtractionQuality;
  skills_heading_found: boolean;
  skills_heading_label: string;
  skills_section_warning: string;
}

export interface ParsedJD {
  must_have: string[];
  nice_to_have: string[];
  job_title: string;
  company: string;
  experience: "Entry" | "Mid" | "Senior";
  min_years_required: number | null;
  raw_skills: string[];
}

export interface SkillBuckets {
  already_listed: string[];
  optimizable: string[];
  genuinely_missing: string[];
}

export interface RoleDetectionResult {
  archetype_name: string;
  confidence: number;
  archetype_data: RoleArchetype & { _archetype_key: string };
  scores: Record<string, number>;
}

export interface AuditIssue {
  id: string;
  severity: "high" | "medium" | "info";
  title: string;
  detail: string;
}

export interface ParseabilityAudit {
  score: number;
  passed: string[];
  issues: AuditIssue[];
  contact: {
    hasEmail: boolean;
    hasPhone: boolean;
    hasLinkedInOrGithub: boolean;
  };
  quantifiedBulletRatio: number;
}

export interface ExperienceAudit {
  estimatedYears: number | null;
  requiredYears: number | null;
  status: "match" | "shortfall" | "exceeds" | "unknown";
  message: string;
  dateRangesFound: string[];
}

export interface RankedFix {
  action: string;
  estimatedGain: number;
  category: "skills_section" | "experience_context" | "parseability" | "hard_requirement";
}

export interface AtsScoreResult {
  ats_score: number;
  weighted_skill_score: number;
  tfidf_score: number;
  semantic_score: number | null;
  matched_keywords: string[];
  adjacent_matches: Array<{ required: string; matched_via: string }>;
  missing_keywords: string[];
  matched_count: number;
  missing_count: number;
  total_keywords: number;
  ranked_fixes: RankedFix[];
}

export interface AnalyzeResponse {
  jd_hash: string;
  resume_hash: string;
  cached_jd: boolean;
  resume_summary: {
    skills_heading_found: boolean;
    skills_heading_label: string;
    skills_section_warning: string;
    quality: ExtractionQuality;
    summary_text: string;
    bullets: string[];
    skills_full: string[];
    skills_in_skills_section: string[];
  };
  job_keywords: ParsedJD;
  role_result: RoleDetectionResult;
  score_data: AtsScoreResult;
  skill_buckets: SkillBuckets;
  parseability: ParseabilityAudit;
  experience_audit: ExperienceAudit;
  deterministic_tips: string[];
  quota?: {
    plan: string;
    scans_used: number;
    scans_limit: number;
    scans_remaining: number;
    credits_remaining: number | null;
    plan_expires_at?: string | null;
  };
}

