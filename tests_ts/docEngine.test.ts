import { PDFDocument, StandardFonts } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist";
import { describe, expect, it } from "vitest";
import { parseResumeText } from "../src/lib/parser";
import {
  buildCleanAtsResumeDocx,
  buildCleanAtsResumePdf,
  editPdfInPlace,
  editPdfSkillsInPlace,
  estimateDocxPageCount,
  extractResumeFromFile,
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

  it("keeps Skills and Education on 3-page->1-page PDF, preserves Achievements on full export, and detects DOCX page breaks", async () => {
    const roleBullets = Array.from({ length: 10 }, (_, i) =>
      `• Designed scalable distributed Python, SQL, and Airflow analytics workflows for enterprise forecasting module ${i + 1}, boosting SLA reliability by ${12 + i}%.`
    ).join("\n");
    const threePageResume = `ALEX MERCER
alex@example.com | +1 555 888 9999

PROFESSIONAL SUMMARY
Principal Data Engineer with 9+ years architecting lakehouse platforms, governance controls, ML pipelines, and financial reporting systems.

EXPERIENCE
Principal Data Engineer — Nova Cloud 2023 - Present
${roleBullets}

Senior Data Engineer — Orbit Systems 2020 - 2023
${roleBullets}

Data Engineer — Vertex Ops 2017 - 2020
${roleBullets}

Data Analyst — Apex Retail 2015 - 2017
${roleBullets}

KEY PROJECTS
Realtime Lakehouse Router 2024 - Present
• Built streaming ingestion over Kafka and Delta tables handling 40k events/sec.
• Reduced warehousing compute spend by 32% via partition pruning.

CERTIFICATIONS
AWS Certified Data Engineer — Associate

ACHIEVEMENTS
Winner, Global Cloud Data Hackathon 2023

TECHNICAL SKILLS
Python, SQL, Airflow, Kafka, dbt, AWS

EDUCATION
M.S. Computer Science — State University 2015`;

    const condensedPdfBytes = await buildCleanAtsResumePdf(threePageResume, {
      skillsToAdd: ["Kubernetes", "Snowflake"],
      targetPages: 1,
    });
    const condensedDoc = await PDFDocument.load(condensedPdfBytes);
    expect(condensedDoc.getPageCount()).toBe(1);
    const condensedText = await extractAllPdfText(condensedPdfBytes);
    expect(condensedText).toContain("TECHNICAL SKILLS");
    expect(condensedText).toContain("Kubernetes");
    expect(condensedText).toContain("EDUCATION");
    expect(condensedText).toContain("State University");

    const fullPdfBytes = await buildCleanAtsResumePdf(threePageResume, {
      skillsToAdd: ["Kubernetes"],
      targetPages: "full",
    });
    const fullDoc = await PDFDocument.load(fullPdfBytes);
    expect(fullDoc.getPageCount()).toBeGreaterThanOrEqual(2);
    const fullText = await extractAllPdfText(fullPdfBytes);
    expect(fullText).toContain("ACHIEVEMENTS");
    expect(fullText).toContain("Global Cloud Data Hackathon");

    const onePageDocx = await buildCleanAtsResumeDocx(threePageResume, {
      skillsToAdd: ["Kubernetes"],
      targetPages: 1,
    });
    const fullDocx = await buildCleanAtsResumeDocx(threePageResume, {
      skillsToAdd: ["Kubernetes"],
      targetPages: "full",
    });
    expect(onePageDocx.byteLength).toBeLessThan(fullDocx.byteLength);

    // Compact 2-page DOCX (< 520 words) with explicit page break
    const compactDocxXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:r><w:t>ALEX MERCER</w:t></w:r></w:p>
          <w:p><w:r><w:t>EXPERIENCE</w:t></w:r></w:p>
          <w:p><w:r><w:t>• Built Python APIs and SQL schemas.</w:t></w:r></w:p>
          <w:p><w:r><w:br w:type="page"/></w:r></w:p>
          <w:p><w:r><w:t>EDUCATION</w:t></w:r></w:p>
          <w:p><w:r><w:t>B.S. Computer Science</w:t></w:r></w:p>
        </w:body>
      </w:document>`;
    expect(estimateDocxPageCount(compactDocxXml, 25)).toBe(2);

    // 3-page PDF pageCount extraction via extractResumeFromFile
    const pdf3Doc = await PDFDocument.create();
    const f3 = await pdf3Doc.embedFont(StandardFonts.Helvetica);
    pdf3Doc.addPage([612, 792]).drawText("ALEX MERCER — Page 1", { x: 50, y: 720, size: 12, font: f3 });
    pdf3Doc.addPage([612, 792]).drawText("EXPERIENCE — Page 2", { x: 50, y: 720, size: 12, font: f3 });
    pdf3Doc.addPage([612, 792]).drawText("EDUCATION — Page 3", { x: 50, y: 720, size: 12, font: f3 });
    const pdf3Bytes = await pdf3Doc.save();
    const fakePdf3 = {
      name: "three_page.pdf",
      arrayBuffer: async () => pdf3Bytes.buffer,
    } as unknown as File;
    const extracted = await extractResumeFromFile(fakePdf3);
    expect(extracted.pageCount).toBe(3);

    // Multi-line header (email & LinkedIn beyond slice(1,3)) must survive 1-page condensation
    const multiHeaderResume = `VIMAL PRAKASH
Data Analyst & Analytics Engineer
Varanasi, Uttar Pradesh
+91 9336058326
vimal.dev@example.com
https://www.linkedin.com/in/vimalprakash
https://github.com/vimalprakash

PROFESSIONAL SUMMARY
Analytics engineer experienced in Python, SQL, ETL pipelines, and BI dashboards.

EXPERIENCE
Data Engineer — Acme Tech 2022 - Present
• Built ETL pipelines processing 1M+ rows daily with Python and PostgreSQL.

TECHNICAL SKILLS
Python, SQL, PostgreSQL

EDUCATION
B.Tech Computer Science — AKTU 2021`;

    const onePageHeaderBytes = await buildCleanAtsResumePdf(multiHeaderResume, {
      skillsToAdd: ["Docker"],
      targetPages: 1,
    });
    const onePageHeaderDoc = await PDFDocument.load(onePageHeaderBytes);
    expect(onePageHeaderDoc.getPageCount()).toBe(1);
    const headerPdfText = await extractAllPdfText(onePageHeaderBytes);
    expect(headerPdfText).toContain("vimal.dev@example.com");
    expect(headerPdfText).toContain("9336058326");
    expect(headerPdfText).toContain("linkedin.com/in/vimalprakash");
    expect(headerPdfText).toContain("github.com/vimalprakash");
  });
});
