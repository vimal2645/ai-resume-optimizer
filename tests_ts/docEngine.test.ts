import { PDFDocument, StandardFonts } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist";
import { describe, expect, it } from "vitest";
import { parseResumeText } from "../src/lib/parser";
import {
  buildCleanAtsResumeDocx,
  buildCleanAtsResumePdf,
  editPdfInPlace,
  editPdfSkillsInPlace,
} from "../web/docEngine";

async function extractAllPdfText(bytes: Uint8Array): Promise<string> {
  const task = pdfjsLib.getDocument({ data: bytes.slice(), disableWorker: true } as Parameters<
    typeof pdfjsLib.getDocument
  >[0]);
  const doc = await task.promise;
  const parts: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    parts.push(
      tc.items
        .map((i) => ("str" in i ? i.str : ""))
        .join(" ")
    );
  }
  return parts.join("\n");
}

describe("In-Place PDF Skill Editor", () => {
  it("adds ALL selected skills even when vertical space below Skills is tight", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);

    page.drawText("John Smith", { x: 50, y: 740, size: 16, font });
    page.drawText("TECHNICAL SKILLS", { x: 50, y: 690, size: 12, font });
    page.drawText("----------------------------------------", { x: 50, y: 678, size: 10, font });
    page.drawText("Python, SQL", { x: 50, y: 662, size: 10, font });
    // Very tight gap above Experience
    page.drawText("PROFESSIONAL EXPERIENCE", { x: 50, y: 642, size: 12, font });
    page.drawText("Built backend APIs and services.", { x: 50, y: 625, size: 10, font });

    const originalBytes = await doc.save();
    const skillsToAdd = [
      "docker",
      "kubernetes",
      "aws",
      "typescript",
      "postgresql",
      "redis",
      "graphql",
      "terraform",
      "ci/cd",
      "fastapi",
    ];

    const res = await editPdfSkillsInPlace(originalBytes, skillsToAdd);
    expect(res.wasChanged).toBe(true);
    expect(res.addedCount).toBe(skillsToAdd.length);
    expect(res.skippedNames).toEqual([]);

    const outText = await extractAllPdfText(res.outBytes);
    expect(outText).toContain("Docker");
    expect(outText).toContain("Kubernetes");
    expect(outText).toContain("AWS");
    expect(outText).toContain("TypeScript");
    expect(outText).toContain("PostgreSQL");
    expect(outText).toContain("CI/CD");
    expect(outText).toContain("FastAPI");
    expect(outText).toContain("PROFESSIONAL EXPERIENCE");
    expect(outText).toContain("Built backend APIs");
  });

  it("replaces Experience bullet + Summary + Skills in PDF in-place and exports Clean ATS templates", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);

    page.drawText("Jane Doe", { x: 50, y: 745, size: 16, font });
    page.drawText("PROFESSIONAL SUMMARY", { x: 50, y: 710, size: 12, font });
    page.drawText("Software developer with Python experience.", { x: 50, y: 694, size: 10, font });
    page.drawText("TECHNICAL SKILLS", { x: 50, y: 665, size: 12, font });
    page.drawText("Python, SQL", { x: 50, y: 649, size: 10, font });
    page.drawText("EXPERIENCE", { x: 50, y: 618, size: 12, font });
    page.drawText("• Built internal dashboard tools for reporting.", { x: 50, y: 600, size: 10, font });

    const originalBytes = await doc.save();
    const res = await editPdfInPlace(originalBytes, {
      skillsToAdd: ["docker", "typescript"],
      summaryReplacement: "Backend Engineer with 4+ years building Python, Docker, and TypeScript systems.",
      bulletReplacements: [
        {
          original: "Built internal dashboard tools for reporting.",
          replacement: "Architected TypeScript and Dockerized internal reporting dashboards used across teams.",
        },
      ],
    });

    expect(res.wasChanged).toBe(true);
    expect(res.summaryApplied).toBe(true);
    expect(res.bulletsApplied).toBe(1);
    expect(res.addedCount).toBe(2);

    const outText = await extractAllPdfText(res.outBytes);
    expect(outText).toContain("Dockerized internal reporting dashboards");
    expect(outText).toContain("Backend Engineer with 4+ years");
    expect(outText).toContain("TypeScript");
    // Ensure page was NOT duplicated during single-pass editing
    expect(outText.split("Jane Doe").length - 1).toBe(1);

    // Verify Clean ATS Template PDF & DOCX exports
    const sampleRawText = `
Jane Doe
jane@example.com | +1 555-000-1111
SUMMARY
Software developer with Python experience.
SKILLS
Python, SQL
EXPERIENCE
• Built internal dashboard tools for reporting.
EDUCATION
B.Tech Computer Science
`;
    const cleanPdf = await buildCleanAtsResumePdf(sampleRawText, {
      skillsToAdd: ["docker"],
      summaryReplacement: "Tailored summary for Backend Engineer.",
      bulletReplacements: [
        {
          original: "Built internal dashboard tools for reporting.",
          replacement: "Engineered containerized reporting dashboards.",
        },
      ],
    });
    const cleanPdfText = await extractAllPdfText(cleanPdf);
    expect(cleanPdfText).toContain("Tailored summary for Backend Engineer.");
    expect(cleanPdfText).toContain("Engineered containerized reporting dashboards.");
    expect(cleanPdfText).toContain("Docker");
    expect(cleanPdfText).not.toContain("Built internal dashboard tools for reporting.");
    expect(cleanPdfText).not.toContain("Software developer with Python experience.");

    const cleanDocx = await buildCleanAtsResumeDocx(sampleRawText, {
      skillsToAdd: ["docker"],
    });
    expect(cleanDocx.byteLength).toBeGreaterThan(1000);
  });

  it("handles fragmented PDF runs, centered headings, and bottom overflow without losing edits", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.TimesRoman);
    const bold = await doc.embedFont(StandardFonts.TimesRomanBold);

    // Centered headings + multi-column location rows + fragmented word runs
    page.drawText("VIMAL PRAKASH", { x: 235, y: 745, size: 16, font: bold });
    page.drawText("P R O F E S S I O N A L   S U M M A R Y", { x: 205, y: 700, size: 10, font: bold });
    page.drawText("Entry", { x: 35, y: 682, size: 9.5, font });
    page.drawText("-", { x: 56, y: 682, size: 9.5, font });
    page.drawText("level Data Analyst building SQL ETL pipelines.", { x: 59, y: 682, size: 9.5, font });

    page.drawText("EXPERIENCE", { x: 245, y: 645, size: 10, font: bold });
    page.drawText("Data Science Intern", { x: 35, y: 625, size: 10, font: bold });
    page.drawText("Remote Location", { x: 470, y: 625, size: 9, font });
    page.drawText("• Automated the scraper to run on a schedule, cutting effort by 20 hrs/wee", {
      x: 38,
      y: 608,
      size: 9.5,
      font,
    });
    page.drawText("k.", { x: 515, y: 608, size: 9.5, font });
    page.drawText("• Built an LLM chatbot over MySQL using RAG and NLP for quick replies.", {
      x: 38,
      y: 592,
      size: 9.5,
      font,
    });

    page.drawText("T E C H N I C A L   S K I L L S", { x: 220, y: 120, size: 10, font: bold });
    page.drawText("Python, SQL, Pandas", { x: 35, y: 102, size: 9.5, font });
    page.drawText("EDUCATION", { x: 250, y: 75, size: 10, font: bold });
    page.drawText("BCA — MGKVP Varanasi", { x: 35, y: 58, size: 9.5, font });

    const origBytes = await doc.save();
    const extracted = await extractAllPdfText(origBytes);
    const parsed = parseResumeText(extracted.replace(/\s{2,}/g, "\n"));
    expect(parsed.bullets.length).toBeGreaterThanOrEqual(0);

    const res = await editPdfInPlace(origBytes, {
      skillsToAdd: ["Terraform", "Kubernetes", "Snowflake", "Airflow", "dbt", "PyTorch", "Docker", "FastAPI", "Redis"],
      summaryReplacement:
        "Data Scientist & Analytics Engineer experienced in Python, SQL, Airflow, and automated ETL pipelines delivering measurable business impact.",
      bulletReplacements: [
        {
          original: "Automated the scraper to run on a schedule, cutting effort by 20 hrs/week.",
          replacement: "Orchestrated scheduled Python & Airflow scraping workflows, saving 20 hours per week.",
        },
        {
          original: "Built an LLM chatbot over MySQL using RAG and NLP for quick replies.",
          replacement: "Engineered a production RAG & NLP chatbot integrated with MySQL for instant user discovery.",
        },
      ],
    });

    expect(res.wasChanged).toBe(true);
    expect(res.summaryApplied).toBe(true);
    expect(res.bulletsApplied).toBe(2);
    expect(res.addedCount).toBe(9);

    const outText = await extractAllPdfText(res.outBytes);
    expect(outText).toContain("Orchestrated scheduled Python");
    expect(outText).toContain("Engineered a production RAG");
    expect(outText).toContain("Data Scientist & Analytics Engineer");
    expect(outText).toContain("Snowflake");
    expect(outText).toContain("EDUCATION");
    expect(outText).toContain("MGKVP");
  });

  it("condenses a long multi-page resume to 1 page when targetPages=1, or preserves multi-page when targetPages='full'", async () => {
    const longBullets = Array.from({ length: 18 }, (_, i) =>
      `• Engineered distributed Python, SQL, and Snowflake data pipelines across enterprise ERP datasets for inventory analytics module ${i + 1}, improving throughput by ${20 + i}%.`
    ).join("\n");
    const longResume = `JANE DOE
jane@example.com | +1 555 222 3333

PROFESSIONAL SUMMARY
Experienced Data Scientist and Analytics Engineer with 5+ years delivering enterprise machine learning, ETL automation, SQL optimization, and executive BI dashboards.

EXPERIENCE
Senior Data Scientist — Acme Analytics 2022 - Present
${longBullets}

Data Analyst — Beta Logistics 2019 - 2022
${longBullets}

KEY PROJECTS
Supply Chain Forecasting Engine 2023 - Present
• Built demand planning models reducing stockouts by 18% across regional warehouses.
• Automated weekly Excel and SQL reporting workflows saving 15 hours per week.

TECHNICAL SKILLS
Python, SQL, Pandas, NumPy, Snowflake

EDUCATION
M.S. Data Science — State University 2019`;

    const onePageBytes = await buildCleanAtsResumePdf(longResume, {
      skillsToAdd: ["Power BI", "Kubernetes"],
      targetPages: 1,
    });
    const onePageDoc = await PDFDocument.load(onePageBytes);
    expect(onePageDoc.getPageCount()).toBe(1);

    const fullBytes = await buildCleanAtsResumePdf(longResume, {
      skillsToAdd: ["Power BI", "Kubernetes"],
      targetPages: "full",
    });
    const fullDoc = await PDFDocument.load(fullBytes);
    expect(fullDoc.getPageCount()).toBeGreaterThan(1);
  });
});
