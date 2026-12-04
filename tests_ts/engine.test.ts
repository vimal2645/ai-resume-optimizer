import { describe, expect, it } from "vitest";
import { auditExperienceYears, auditParseability } from "../src/lib/auditor";
import { calculateEnhancedAtsScore, detectRole } from "../src/lib/matcher";
import { parseJobDescription, parseResumeText } from "../src/lib/parser";
import {
  applySynonyms,
  classifySkills,
  extractSkillsFromText,
  formatSkillDisplay,
} from "../src/lib/skills";

describe("Core NLP, Synonyms & Bug Fixes", () => {
  it("avoids lossy synonym collisions for crm, nosql, and python lambda", () => {
    expect(applySynonyms("Experience with HubSpot CRM and NoSQL stores")).not.toContain("salesforce");
    expect(applySynonyms("Experience with HubSpot CRM and NoSQL stores")).not.toContain("mongodb");
    expect(applySynonyms("Used Python lambda functions")).not.toContain("aws");
    expect(applySynonyms("Deployed on k8s with ts and node")).toContain("kubernetes");
    expect(applySynonyms("Deployed on k8s with ts and node")).toContain("typescript");
  });

  it("formats canonical display names instead of naive title case", () => {
    expect(formatSkillDisplay("aws")).toBe("AWS");
    expect(formatSkillDisplay("node.js")).toBe("Node.js");
    expect(formatSkillDisplay("ci/cd")).toBe("CI/CD");
    expect(formatSkillDisplay("postgresql")).toBe("PostgreSQL");
  });

  it("preserves JD skill order & explicit Nice-to-Have section instead of alphabetical slicing", () => {
    const jd = `
      Senior Backend Engineer
      Required Qualifications:
      Strong TypeScript, Docker, and PostgreSQL experience (4+ years of experience).
      Nice to have:
      AWS, Kubernetes, Terraform.
    `;
    const parsed = parseJobDescription(jd);
    expect(parsed.must_have).toContain("typescript");
    expect(parsed.must_have).toContain("docker");
    expect(parsed.must_have).toContain("postgresql");
    expect(parsed.nice_to_have).toContain("aws");
    expect(parsed.nice_to_have).toContain("kubernetes");
    expect(parsed.min_years_required).toBe(4);
  });

  it("enforces three-bucket invariant without inventing missing skills", () => {
    const resume = parseResumeText(`
      Jane Doe
      jane@example.com | +1 555-234-5678
      Technical Skills
      Python, Docker

      Experience
      • Built REST APIs with FastAPI and deployed PostgreSQL migrations on AWS (Jan 2021 - Present).
    `);
    const buckets = classifySkills(
      ["python", "docker", "aws", "postgresql", "kubernetes"],
      resume.skills_full,
      resume.skills_in_skills_section
    );
    expect(buckets.already_listed).toEqual(["python", "docker"]);
    expect(buckets.optimizable).toEqual(["aws", "postgresql"]);
    expect(buckets.genuinely_missing).toEqual(["kubernetes"]);
  });
});

describe("Role Detection, Cluster-Scoped Adjacent Matching & Auditors", () => {
  it("detects AI Engineer and GTM Engineer archetypes", () => {
    const aiRole = detectRole(
      "Senior AI Engineer: PyTorch, TensorFlow, LLM, RAG, embeddings, Hugging Face, MLOps, Python"
    );
    expect(aiRole.archetype_name).toBe("ai_engineer");

    const gtmRole = detectRole(
      "Go-to-Market Solutions Engineer: Salesforce, enterprise sales, product demo, POC, B2B pipeline, customer success"
    );
    expect(gtmRole.archetype_name).toBe("gtm_engineer");
  });

  it("only awards adjacent credit within the same functional cluster", () => {
    const score = calculateEnhancedAtsScore({
      resumeSkills: ["html"],
      mustHave: ["react", "figma"],
      niceToHave: [],
      resumeText: "Frontend developer skilled in html",
      jdText: "Looking for react and figma",
    });
    expect(score.adjacent_matches).toEqual([]);
    expect(score.missing_keywords).toEqual(["react", "figma"]);

    const frameworkScore = calculateEnhancedAtsScore({
      resumeSkills: ["react"],
      mustHave: ["vue", "figma"],
      niceToHave: [],
      resumeText: "Frontend developer skilled in react",
      jdText: "Looking for vue and figma",
    });
    expect(frameworkScore.adjacent_matches).toEqual([{ required: "vue", matched_via: "react" }]);
    expect(frameworkScore.missing_keywords).toEqual(["figma"]);
  });

  it("audits parseability and merges overlapping work experience dates", () => {
    const resume = parseResumeText(`
      Alex Smith
      alex@example.com | linkedin.com/in/alexsmith
      Technical Skills
      Python, TypeScript, Docker
      Experience
      • Improved API latency by 45% across 120k daily requests (Jan 2021 - Dec 2023)
      • Built worker queues and dashboards (Jun 2022 - Jun 2024)
    `);
    const parseAudit = auditParseability(resume, { multiColumnSuspected: false });
    expect(parseAudit.score).toBeGreaterThanOrEqual(85);
    expect(parseAudit.contact.hasEmail).toBe(true);

    const expAudit = auditExperienceYears(resume.text, 5, resume.sections.experience);
    expect(expAudit.estimatedYears).toBeCloseTo(3.5, 0);
    expect(expAudit.status).toBe("shortfall");
  });

  it("extracts special symbol skills like C++, C#, and .NET", () => {
    const skills = extractSkillsFromText("Built services using C++, C#, and .NET Core");
    expect(skills).toContain("c++");
    expect(skills).toContain("c#");
    expect(skills).toContain(".net");
  });

  it("merges multi-line wrapped experience bullets cleanly", () => {
    const parsed = parseResumeText(`
      Vimal Prakash
      vimal@example.com
      EXPERIENCE
      Data Science Intern — Honeybee Digital    Apr 2026 - Jul 2026
      • Built automated scrapers for product listings, storing cleaned data in a
      MySQL database.
      • Automated daily pipelines cutting effort by 20 hrs/week.
    `);
    expect(parsed.bullets[0]).toBe(
      "Built automated scrapers for product listings, storing cleaned data in a MySQL database."
    );
    expect(parsed.bullets[1]).toBe("Automated daily pipelines cutting effort by 20 hrs/week.");
  });

  it("produces realistic TF-IDF text scores for aligned resumes vs unrelated ones", () => {
    const jd = `
      Junior Data Scientist
      Requirements: Python, SQL, Pandas, NumPy, machine learning, NLP, RAG, ETL pipelines,
      data visualization, Power BI, statistical analysis, model deployment.
      Equal opportunity employer. Competitive salary and benefits.
    `;
    const alignedResume = `
      Vimal Prakash
      Data Analyst & Data Scientist
      Skills: Python, SQL, Pandas, NumPy, NLP, RAG, Power BI, ETL pipelines, machine learning.
      Experience: Built automated ETL pipelines, performed statistical analysis and data visualization.
    `;
    const unrelatedResume = `
      Chef specializing in pastry baking, menu planning, kitchen inventory, and hospitality management.
    `;
    const high = calculateEnhancedAtsScore({
      resumeSkills: ["python", "sql", "pandas", "numpy", "nlp", "rag", "power bi"],
      mustHave: ["python", "sql", "pandas", "numpy", "nlp", "rag"],
      niceToHave: ["power bi"],
      resumeText: alignedResume,
      jdText: jd,
    });
    const low = calculateEnhancedAtsScore({
      resumeSkills: [],
      mustHave: ["python", "sql", "pandas"],
      niceToHave: [],
      resumeText: unrelatedResume,
      jdText: jd,
    });
    expect(high.tfidf_score).toBeGreaterThanOrEqual(45);
    expect(low.tfidf_score).toBeLessThan(15);
  });
});

