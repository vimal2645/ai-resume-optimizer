import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { PAID_PLAN_LIST, PLANS, type PlanSpec } from "../src/lib/plans";
import { calculateEnhancedAtsScore } from "../src/lib/matcher";
import { extractSkillsFromText } from "../src/lib/skills";
import type { AnalyzeResponse } from "../src/lib/types";
import {
  buildAtsReportDocx,
  buildCleanAtsResumeDocx,
  buildCleanAtsResumePdf,
  buildCoverLetterDocx,
  editDocxInPlace,
  editPdfInPlace,
  extractResumeFromFile,
  type BulletReplacement,
} from "./docEngine";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface AuthUser {
  id: string;
  email: string;
  name: string;
  plan: string;
  credits_remaining: number;
  scans_used?: number;
  scans_limit?: number;
  plan_expires_at?: string | null;
}

interface QuotaSnapshot {
  plan: string;
  scans_used: number;
  scans_limit: number;
  scans_remaining: number;
  credits_remaining: number | null;
  plan_expires_at?: string | null;
}

const state = {
  file: null as File | null,
  fileBytes: null as Uint8Array | null,
  resumeText: "",
  jdText: "",
  pageCount: 1,
  targetPages: 1 as 1 | "full",
  multiColumnSuspected: false,
  analysis: null as AnalyzeResponse | null,
  user: null as AuthUser | null,
  quota: {
    plan: "free",
    scans_used: 0,
    scans_limit: 3,
    scans_remaining: 3,
    credits_remaining: null,
    plan_expires_at: null,
  } as QuotaSnapshot,
  currency: "USD" as "USD" | "INR",
  demoBilling: false,
  razorpayEnabled: false,
  latestEditedBytes: null as Uint8Array | null,
  latestEditedName: null as string | null,
  latestEditedMime: null as string | null,
  latestCoverText: "",
  bulletReplacements: new Map<string, string>(),
  summaryReplacement: null as string | null,
  projectedScore: null as number | null,
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function getByokHeaders(): Record<string, string> {
  const provider = localStorage.getItem("whzy_byok_provider");
  const key = localStorage.getItem("whzy_byok_key");
  if (provider && key) {
    return { "x-byok-provider": provider, "x-byok-key": key };
  }
  return {};
}

function downloadBytes(bytes: Uint8Array, filename: string, mime: string) {
  const blob = new Blob([bytes.slice().buffer], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function guessCandidateName(text: string): string {
  for (const line of text.split(/\r?\n/).slice(0, 8)) {
    const clean = line.trim();
    const words = clean.split(/\s+/);
    if (clean && !clean.includes("@") && words.length >= 2 && words.length <= 4) {
      return clean;
    }
  }
  return state.user?.name || "Candidate";
}

async function copyText(text: string, btn?: HTMLButtonElement) {
  await navigator.clipboard.writeText(text);
  if (btn) {
    const prev = btn.textContent;
    btn.textContent = "Copied!";
    setTimeout(() => {
      btn.textContent = prev;
    }, 1400);
  }
}

function getSelectedSkills(): string[] {
  return Array.from(document.querySelectorAll<HTMLInputElement>(".inject-skill-cb"))
    .filter((cb) => cb.checked)
    .map((cb) => cb.value);
}

function getBulletReplacementsList(): BulletReplacement[] {
  return Array.from(state.bulletReplacements.entries()).map(([original, replacement]) => ({
    original,
    replacement,
  }));
}

function updateProjectedScore() {
  const a = state.analysis;
  const banner = $("projectedScoreBanner");
  const summaryEl = $("appliedEditsSummary");
  if (!a || !banner) return;

  const selectedSkills = getSelectedSkills();
  const bulletEdits = getBulletReplacementsList();
  const hasEdits =
    selectedSkills.length > 0 || bulletEdits.length > 0 || Boolean(state.summaryReplacement);

  let simulatedText = state.resumeText;
  if (selectedSkills.length > 0) {
    simulatedText += `\nTechnical Skills: ${selectedSkills.join(", ")}`;
  }
  if (state.summaryReplacement) {
    if (a.resume_summary.summary_text) {
      simulatedText = simulatedText.replace(a.resume_summary.summary_text, state.summaryReplacement);
    } else {
      simulatedText += `\nSummary: ${state.summaryReplacement}`;
    }
  }
  for (const b of bulletEdits) {
    if (simulatedText.includes(b.original)) {
      simulatedText = simulatedText.replace(b.original, b.replacement);
    } else {
      simulatedText += `\n${b.replacement}`;
    }
  }

  const simulatedSkills = extractSkillsFromText(simulatedText);
  const newScoreData = calculateEnhancedAtsScore({
    resumeSkills: simulatedSkills,
    mustHave: a.job_keywords.must_have,
    niceToHave: a.job_keywords.nice_to_have,
    archetypeData: a.role_result.archetype_data,
    resumeText: simulatedText,
    jdText: state.jdText,
    semanticScore01: a.score_data.semantic_score !== null ? a.score_data.semantic_score / 100 : null,
  });

  const before = a.score_data.ats_score;
  const after = Math.max(before, newScoreData.ats_score);
  state.projectedScore = after;
  const delta = after - before;

  banner.innerHTML = hasEdits
    ? `<div class="alert good">
        <strong>Projected ATS Score: ${before}% → ${after}% (${delta >= 0 ? `+${delta}%` : `${delta}%`})</strong>
        <div class="muted" style="margin-top:4px;">Skill Match: ${a.score_data.weighted_skill_score}% → ${newScoreData.weighted_skill_score}% • Text Alignment: ${a.score_data.tfidf_score}% → ${newScoreData.tfidf_score}%</div>
      </div>`
    : `<div class="alert">Current ATS Score: <strong>${before}%</strong> — select skills or apply tailored bullets/summary to see projected gain.</div>`;

  summaryEl.textContent = `Queued edits: ${selectedSkills.length} skill(s), ${bulletEdits.length} rewritten bullet(s), ${state.summaryReplacement ? "1 tailored summary" : "0 summary edits"}.`;
}

function renderQuotaUi() {
  const q = state.quota;
  const authBanner = document.getElementById("authBanner");
  if (authBanner) {
    authBanner.classList.toggle("hidden", Boolean(state.user));
  }
  const badge = document.getElementById("quotaBadge");
  if (!state.user) {
    if (badge) {
      badge.textContent = "Sign in required (3 free scans)";
      badge.style.borderColor = "var(--amber)";
    }
    return;
  }
  const planName =
    q.plan === "premium_monthly"
      ? "Premium Monthly"
      : q.plan === "basic_weekly"
      ? "Basic Weekly"
      : q.plan === "scans_monthly"
      ? "Scans Monthly"
      : "Free Trial";
  const scansStr =
    q.scans_limit >= 100000
      ? "Unlimited scans"
      : `${q.scans_remaining}/${q.scans_limit} scans left`;
  const credStr = ` • ${state.user.credits_remaining} AI credits`;
  if (badge) {
    badge.textContent = `${planName}: ${scansStr}${credStr}`;
    badge.style.borderColor =
      q.scans_remaining === 0 && q.scans_limit < 100000 ? "var(--coral)" : "var(--navy-4)";
  }
}

async function refreshAuth() {
  const res = await fetch("/api/auth/me");
  const data = (await res.json()) as {
    user: AuthUser | null;
    quota?: QuotaSnapshot;
    currency_hint?: "USD" | "INR";
  };
  state.user = data.user;
  if (data.quota) state.quota = data.quota;
  if (data.currency_hint && !localStorage.getItem("whzy_currency")) {
    state.currency = data.currency_hint;
  }
  const authBtn = $("authBtn");
  if (state.user) {
    authBtn.textContent = `${state.user.email.split("@")[0]} (${state.user.credits_remaining} cr)`;
  } else {
    authBtn.textContent = "Sign In";
  }
  const byokBtn = $("byokBtn");
  byokBtn.textContent = localStorage.getItem("whzy_byok_key") ? "BYOK: Active" : "BYOK Key";
  renderQuotaUi();
  if (!$("view-pricing").classList.contains("hidden")) {
    renderPricingCards("pricingCardsGrid", "pricingStatusBanner");
  }
}

function switchView(viewName: "optimizer" | "pricing" | "vault" | "tracker") {
  document.querySelectorAll<HTMLButtonElement>(".tab-btn[data-view]").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === viewName);
  });
  (["optimizer", "pricing", "vault", "tracker"] as const).forEach((v) => {
    $(`view-${v}`).classList.toggle("hidden", v !== viewName);
  });
  if (viewName === "pricing") void loadAndRenderPricing();
  if (viewName === "vault") void loadVault();
  if (viewName === "tracker") void loadTracker();
}

document.querySelectorAll<HTMLButtonElement>(".tab-btn[data-view]").forEach((btn) => {
  btn.addEventListener("click", () => {
    switchView(btn.dataset.view as "optimizer" | "pricing" | "vault" | "tracker");
  });
});

// Drag & Drop File Upload
const dropzone = $("dropzone");
const resumeInput = $<HTMLInputElement>("resumeInput");

dropzone.addEventListener("click", () => resumeInput.click());
dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("drag");
});
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag"));
dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("drag");
  if (e.dataTransfer?.files[0]) void handleResumeSelect(e.dataTransfer.files[0]);
});
resumeInput.addEventListener("change", () => {
  if (resumeInput.files?.[0]) void handleResumeSelect(resumeInput.files[0]);
});

async function handleResumeSelect(file: File) {
  $("fileLabel").textContent = `Loaded: ${file.name}`;
  $("fileMeta").textContent = "Extracting text locally in browser...";
  try {
    state.file = file;
    state.fileBytes = new Uint8Array(await file.arrayBuffer());
    state.latestEditedBytes = null;
    state.latestEditedName = null;
    state.latestEditedMime = null;
    state.bulletReplacements.clear();
    state.summaryReplacement = null;
    const extracted = await extractResumeFromFile(file);
    state.resumeText = extracted.text;
    state.pageCount = extracted.pageCount;
    state.targetPages = 1;
    state.multiColumnSuspected = extracted.multiColumnSuspected;
    const optWarn = /_optimized\.(pdf|docx)$/i.test(file.name)
      ? " — Warning: upload your ORIGINAL resume rather than a previously exported _optimized file to avoid stacking edits."
      : "";
    $("fileMeta").textContent = `Extracted ${extracted.text.length} chars (${extracted.pageCount} page${extracted.pageCount > 1 ? "s" : ""})${
      extracted.multiColumnSuspected ? " — multi-column layout detected" : ""
    }${optWarn}`;
    renderLengthPrompt();
  } catch (err) {
    $("fileMeta").textContent = err instanceof Error ? err.message : "Failed to parse file.";
  }
}

// Fetch JD URL
$("fetchUrlBtn").addEventListener("click", async () => {
  const url = $<HTMLInputElement>("jdUrlInput").value.trim();
  if (!url) return;
  const btn = $<HTMLButtonElement>("fetchUrlBtn");
  btn.disabled = true;
  btn.textContent = "Fetching...";
  try {
    const res = await fetch("/api/jd/fetch-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    const data = (await res.json()) as { text?: string; error?: string };
    if (!res.ok || !data.text) throw new Error(data.error || "Failed to fetch JD.");
    $<HTMLTextAreaElement>("jdInput").value = data.text;
  } catch (err) {
    alert(err instanceof Error ? err.message : "Could not fetch URL.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Fetch URL";
  }
});

// Free Analysis (Requires Sign In; Max 3 Free Scans)
$("analyzeBtn").addEventListener("click", async () => {
  if (!state.user) {
    openAuthModal(
      "login",
      "Please Sign In or Create a Free Account with your email first (includes 3 free scans)."
    );
    return;
  }
  const jdText = $<HTMLTextAreaElement>("jdInput").value.trim();
  if (!state.resumeText) {
    alert("Please upload a PDF or DOCX resume first.");
    return;
  }
  if (jdText.length < 20) {
    alert("Please paste a job description (at least 20 characters).");
    return;
  }

  state.jdText = jdText;
  state.bulletReplacements.clear();
  state.summaryReplacement = null;
  const btn = $<HTMLButtonElement>("analyzeBtn");
  btn.disabled = true;
  $("analyzeStatus").textContent = "Running ATS analysis...";

  try {
    const res = await fetch("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        resumeText: state.resumeText,
        jobDescription: jdText,
        multiColumnSuspected: state.multiColumnSuspected,
        pageCount: state.pageCount,
      }),
    });
    const data = (await res.json()) as AnalyzeResponse & {
      error?: string;
      loginRequired?: boolean;
      upgradeRequired?: boolean;
      quota?: QuotaSnapshot;
    };
    if (data.quota) {
      state.quota = data.quota;
      renderQuotaUi();
    }
    if (res.status === 401 || data.loginRequired) {
      $("analyzeStatus").textContent = data.error || "Sign in required.";
      openAuthModal("login", data.error || "Please sign in with your email before scanning.");
      return;
    }
    if (res.status === 402 && data.upgradeRequired) {
      $("analyzeStatus").textContent = data.error || "Free scan limit reached.";
      void openPricingModal(data.error || "You used all 3 free ATS scans. Choose a plan to continue.");
      return;
    }
    if (!res.ok) throw new Error(data.error || "Analysis failed.");
    state.analysis = data;
    renderAnalysis(data);
    $("analyzeStatus").textContent = data.cached_jd ? "Done (JD loaded from KV cache)" : "Done";
  } catch (err) {
    $("analyzeStatus").textContent = err instanceof Error ? err.message : "Error";
  } finally {
    btn.disabled = false;
  }
});

function isUploadedResumeMultiPage(): boolean {
  const wordCount = state.resumeText.trim().split(/\s+/).filter(Boolean).length;
  return state.pageCount > 1 || wordCount > 520;
}

function getEffectiveMultiPageCount(): number {
  const wordCount = state.resumeText.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(2, state.pageCount, Math.ceil(wordCount / 430));
}

function updatePageModeBadge() {
  const isMulti = isUploadedResumeMultiPage();
  const estPages = getEffectiveMultiPageCount();
  const badge = document.getElementById("pageModeBadge");
  if (badge) {
    badge.textContent =
      state.targetPages === 1
        ? "Target: Strict 1-Page"
        : `Target: Full Length (${estPages} Pages)`;
  }

  const condenseActive = isMulti && state.targetPages === 1;
  const applyBtn = document.getElementById("applyEditBtn");
  const cleanPdfBtn = document.getElementById("exportCleanPdfBtn");
  const inlineOrigBtn = document.getElementById("inlineDownloadOrigBtn");
  const inlinePdfBtn = document.getElementById("inlineDownloadCleanPdfBtn");

  if (applyBtn) {
    applyBtn.className = condenseActive ? "ghost-btn" : "primary-btn";
    applyBtn.textContent = condenseActive
      ? `Edit Original (${estPages}p) In-Place`
      : "Preview & Download Optimized Original";
  }
  if (cleanPdfBtn) {
    cleanPdfBtn.className = condenseActive ? "primary-btn" : "ghost-btn";
    cleanPdfBtn.textContent = condenseActive
      ? "Download 1-Page ATS PDF (Recommended)"
      : isMulti
      ? `Clean ATS Template (${estPages}p .pdf)`
      : "Clean ATS Template (.pdf)";
  }
  if (inlineOrigBtn) {
    inlineOrigBtn.className = condenseActive ? "ghost-btn" : "primary-btn";
    inlineOrigBtn.textContent = condenseActive
      ? `Edit Original (${estPages}p) In-Place`
      : "Download Tailored Original Resume";
  }
  if (inlinePdfBtn) {
    inlinePdfBtn.className = condenseActive ? "primary-btn" : "ghost-btn";
    inlinePdfBtn.textContent = condenseActive
      ? "Download 1-Page ATS PDF (Recommended)"
      : "Download Clean ATS PDF";
  }
}

function renderLengthPrompt() {
  const banner = document.getElementById("lengthPromptBanner");
  if (!banner) return;
  const wordCount = state.resumeText.trim().split(/\s+/).filter(Boolean).length;
  const isMultiPage = isUploadedResumeMultiPage();
  updatePageModeBadge();

  if (!isMultiPage) {
    banner.classList.add("hidden");
    banner.innerHTML = "";
    return;
  }

  const pageLabel = state.pageCount > 1 ? `${state.pageCount} pages` : `~${Math.max(2, Math.ceil(wordCount / 475))} pages (${wordCount} words)`;
  const isOne = state.targetPages === 1;
  banner.classList.remove("hidden");
  banner.innerHTML = `
    <div class="alert warn" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin:0;">
      <div style="flex:1;min-width:260px;">
        <strong>Multi-Page Resume Detected (${escapeHtml(pageLabel)}):</strong>
        Recruiters and ATS screeners strongly prefer a crisp <strong>1-page</strong> resume unless 10+ yrs senior.
        Would you like us to condense your tailored resume &amp; Clean ATS PDF into <strong>1 tight page</strong>, or keep all <strong>${escapeHtml(pageLabel)}</strong>?
        <div class="muted" style="margin-top:4px;font-size:12px;">
          Active setting: <strong>${isOne ? "Condense to 1 Page (AI Tailor + Clean ATS PDF)" : `Keep Full ${escapeHtml(pageLabel)}`}</strong>
        </div>
      </div>
      <div class="row-gap">
        <button type="button" class="${isOne ? "primary-btn" : "ghost-btn"}" id="chooseOnePageBtn">Condense to 1 Page (Recommended)</button>
        <button type="button" class="${!isOne ? "primary-btn" : "ghost-btn"}" id="chooseFullPagesBtn">Keep ${escapeHtml(pageLabel)}</button>
      </div>
    </div>
  `;

  $("chooseOnePageBtn").addEventListener("click", () => {
    state.targetPages = 1;
    renderLengthPrompt();
  });
  $("chooseFullPagesBtn").addEventListener("click", () => {
    state.targetPages = "full";
    renderLengthPrompt();
  });
}

function renderAnalysis(a: AnalyzeResponse) {
  $("resultsSection").classList.remove("hidden");
  renderLengthPrompt();

  $("metricsRow").innerHTML = `
    <div class="metric-card">
      <div class="metric-label">ATS Score</div>
      <div class="metric-value">${a.score_data.ats_score}%</div>
      <div class="metric-sub">Skills ${a.score_data.weighted_skill_score}% • Text ${a.score_data.tfidf_score}%${
        a.score_data.semantic_score !== null ? ` • Semantic ${a.score_data.semantic_score}%` : ""
      }</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Matched Skills</div>
      <div class="metric-value">${a.score_data.matched_count}/${a.score_data.total_keywords}</div>
      <div class="metric-sub">${a.score_data.adjacent_matches.length} adjacent matches</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Parseability Audit</div>
      <div class="metric-value">${a.parseability.score}%</div>
      <div class="metric-sub">${a.parseability.issues.length} issue(s) flagged</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Experience Match</div>
      <div class="metric-value">${a.experience_audit.estimatedYears ?? "?"} yrs</div>
      <div class="metric-sub">${a.experience_audit.requiredYears ? `JD asks ${a.experience_audit.requiredYears}+ yrs` : "No min yrs stated"}</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Detected Role</div>
      <div class="metric-value" style="font-size:16px;line-height:1.3;">${escapeHtml(a.role_result.archetype_data.display_name)}</div>
      <div class="metric-sub">${a.role_result.confidence} signal hits</div>
    </div>
  `;

  // Ranked Fixes + Audit
  const fixesHtml = a.score_data.ranked_fixes.length
    ? a.score_data.ranked_fixes
        .map(
          (f) =>
            `<div class="alert good"><strong>+${f.estimatedGain}% est.</strong> — ${escapeHtml(f.action)}</div>`
        )
        .join("")
    : `<div class="alert good">Strong baseline alignment across skills and phrasing.</div>`;

  const tipsHtml = a.deterministic_tips
    .map((t) => `<li style="margin-bottom:6px;">${escapeHtml(t)}</li>`)
    .join("");

  $("fixesContainer").innerHTML = `${fixesHtml}<ul class="muted" style="padding-left:18px;">${tipsHtml}</ul>`;

  const expAlertCls = a.experience_audit.status === "shortfall" ? "warn" : "good";
  const auditIssuesHtml = a.parseability.issues
    .map(
      (iss) =>
        `<div class="alert ${iss.severity === "high" ? "err" : "warn"}"><strong>${escapeHtml(iss.title)}:</strong> ${escapeHtml(iss.detail)}</div>`
    )
    .join("");
  $("auditContainer").innerHTML = `
    <div class="alert ${expAlertCls}"><strong>Tenure Check:</strong> ${escapeHtml(a.experience_audit.message)}</div>
    ${auditIssuesHtml}
  `;

  // Three-bucket chips
  const { already_listed, optimizable, genuinely_missing } = a.skill_buckets;
  $("bucketsContainer").innerHTML = `
    <div style="margin-bottom:12px;">
      <div class="muted" style="margin-bottom:4px;"><strong>Already Listed (${already_listed.length})</strong></div>
      ${already_listed.map((s) => `<span class="chip listed">${escapeHtml(s)}</span>`).join("") || '<span class="muted">None</span>'}
    </div>
    <div style="margin-bottom:12px;">
      <div class="muted" style="margin-bottom:4px;"><strong>Evidenced Elsewhere — Safe to Add (${optimizable.length})</strong></div>
      ${optimizable.map((s) => `<span class="chip opt">${escapeHtml(s)}</span>`).join("") || '<span class="muted">None</span>'}
    </div>
    <div>
      <div class="muted" style="margin-bottom:4px;"><strong>Genuinely Missing — Advisory Only (${genuinely_missing.length})</strong></div>
      ${genuinely_missing.map((s) => `<span class="chip missing">${escapeHtml(s)}</span>`).join("") || '<span class="muted">Full coverage!</span>'}
    </div>
  `;

  // Skill picker
  const pickerItems = [
    ...optimizable.map((s) => ({ skill: s, checked: true, bucket: "Evidenced" })),
    ...genuinely_missing.map((s) => ({ skill: s, checked: false, bucket: "Missing — verify first" })),
  ];
  $("skillPicker").innerHTML = pickerItems.length
    ? `
      <div class="row-gap" style="margin-bottom:8px;">
        <button type="button" class="ghost-btn" id="selectAllSkillsBtn">Select All (${pickerItems.length})</button>
        <button type="button" class="ghost-btn" id="selectEvidencedBtn">Evidenced Only (${optimizable.length})</button>
        <button type="button" class="ghost-btn" id="clearSkillsBtn">Clear</button>
      </div>
      ${pickerItems
        .map(
          (item) => `
      <label class="skill-check">
        <input type="checkbox" class="inject-skill-cb" data-bucket="${item.bucket === "Evidenced" ? "evidenced" : "missing"}" value="${escapeHtml(item.skill)}" ${item.checked ? "checked" : ""} />
        <span>${escapeHtml(item.skill)}</span>
        <span class="muted" style="font-size:11px;">(${item.bucket})</span>
      </label>`
        )
        .join("")}`
    : `<div class="alert good">All JD skills are already in your Skills section.</div>`;

  if (pickerItems.length) {
    document.querySelectorAll<HTMLInputElement>(".inject-skill-cb").forEach((cb) => {
      cb.addEventListener("change", updateProjectedScore);
    });
    $("selectAllSkillsBtn").addEventListener("click", () => {
      document.querySelectorAll<HTMLInputElement>(".inject-skill-cb").forEach((cb) => {
        cb.checked = true;
      });
      updateProjectedScore();
    });
    $("selectEvidencedBtn").addEventListener("click", () => {
      document.querySelectorAll<HTMLInputElement>(".inject-skill-cb").forEach((cb) => {
        cb.checked = cb.dataset.bucket === "evidenced";
      });
      updateProjectedScore();
    });
    $("clearSkillsBtn").addEventListener("click", () => {
      document.querySelectorAll<HTMLInputElement>(".inject-skill-cb").forEach((cb) => {
        cb.checked = false;
      });
      updateProjectedScore();
    });
  }

  // Summary section
  $("existingSummaryBox").textContent =
    a.resume_summary.summary_text || "No Summary section detected in resume (will be added in Clean ATS Template exports).";
  $("summaryOutput").innerHTML = "";
  $("clearSummaryEditBtn").classList.add("hidden");
  $("fullTailorOutput").innerHTML = "";
  $("revertFullBtn").classList.add("hidden");

  // Populate bullet rewriter
  const targetOptions = [...optimizable, ...genuinely_missing, ...a.job_keywords.must_have].filter(
    (v, idx, arr) => arr.indexOf(v) === idx
  );
  $("targetSkillSelect").innerHTML =
    targetOptions.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("") ||
    `<option value="architecture">architecture</option>`;

  $("bulletsList").innerHTML = a.resume_summary.bullets.length
    ? a.resume_summary.bullets
        .slice(0, 8)
        .map(
          (b, idx) => `
      <div class="bullet-row">
        <div style="flex:1;font-size:13px;">${escapeHtml(b)}</div>
        <button class="ghost-btn tailor-bullet-btn" data-idx="${idx}">Tailor for JD</button>
      </div>
      <div id="bullet-out-${idx}"></div>`
        )
        .join("")
    : `<div class="muted">No experience bullets detected. Ensure your bullets start with • or action verbs under Experience.</div>`;

  document.querySelectorAll<HTMLButtonElement>(".tailor-bullet-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const idx = Number(btn.dataset.idx);
      const originalBullet = a.resume_summary.bullets[idx];
      const targetSkill = $<HTMLSelectElement>("targetSkillSelect").value;
      btn.disabled = true;
      btn.textContent = "Rewriting...";
      try {
        const res = await fetch("/api/ai/tailor-bullet", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...getByokHeaders() },
          body: JSON.stringify({
            bullet: originalBullet,
            targetSkill,
            jobTitle: a.job_keywords.job_title,
            jdContext: state.jdText.slice(0, 500),
          }),
        });
        const data = (await res.json()) as {
          rewrites?: string[];
          note?: string;
          provider?: string;
          cached?: boolean;
          error?: string;
        };
        if (res.status === 401) {
      openAuthModal("login", data.error || "Sign in or create an account to use AI bullet rewriting.");
      throw new Error(data.error || "Sign in required.");
    }
    if (res.status === 402) {
      void openPricingModal(data.error || "Out of AI credits. Upgrade to continue.");
      throw new Error(data.error || "Out of AI credits.");
    }
    if (!res.ok) throw new Error(data.error || "Tailoring failed.");
        await refreshAuth();

        const rewrites = data.rewrites || [];
        const outEl = $(`bullet-out-${idx}`);
        outEl.innerHTML = `
          <div class="code-box" style="margin-bottom:12px;">
            <div class="muted" style="margin-bottom:8px;">Provider: ${escapeHtml(data.provider || "")} ${data.cached ? "(cached)" : ""} — ${escapeHtml(data.note || "")}</div>
            ${rewrites
              .map(
                (r, optIdx) => `
              <div style="margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--navy-4);">
                <div style="margin-bottom:6px;"><strong>Option ${optIdx + 1}:</strong> ${escapeHtml(r)}</div>
                <div class="row-gap">
                  <button type="button" class="primary-btn apply-bullet-btn" data-opt="${optIdx}" style="padding:6px 12px;font-size:12px;">Apply to Resume</button>
                  <button type="button" class="ghost-btn copy-bullet-btn" data-opt="${optIdx}" style="padding:6px 12px;font-size:12px;">Copy</button>
                </div>
              </div>`
              )
              .join("")}
          </div>`;

        outEl.querySelectorAll<HTMLButtonElement>(".apply-bullet-btn").forEach((applyBtn) => {
          applyBtn.addEventListener("click", () => {
            const chosen = rewrites[Number(applyBtn.dataset.opt)];
            if (!chosen) return;
            state.bulletReplacements.set(originalBullet, chosen);
            outEl.querySelectorAll<HTMLButtonElement>(".apply-bullet-btn").forEach((b) => {
              b.textContent = "Apply to Resume";
            });
            applyBtn.textContent = "Applied ✓";
            updateProjectedScore();
          });
        });

        outEl.querySelectorAll<HTMLButtonElement>(".copy-bullet-btn").forEach((copyBtn) => {
          copyBtn.addEventListener("click", () => {
            const chosen = rewrites[Number(copyBtn.dataset.opt)];
            if (chosen) void copyText(chosen, copyBtn);
          });
        });
      } catch (err) {
        $(`bullet-out-${idx}`).innerHTML = `<div class="alert err">${escapeHtml(
          err instanceof Error ? err.message : "Error"
        )}</div>`;
      } finally {
        btn.disabled = false;
        btn.textContent = "Tailor for JD";
      }
    });
  });

  updateProjectedScore();
}

// 1-Click AI Tailor Full Resume
$("tailorFullBtn").addEventListener("click", async () => {
  const a = state.analysis;
  if (!a) return;
  const btn = $<HTMLButtonElement>("tailorFullBtn");
  const outEl = $("fullTailorOutput");
  btn.disabled = true;
  btn.textContent = "Tailoring Full Resume...";
  try {
    const res = await fetch("/api/ai/tailor-full-resume", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getByokHeaders() },
      body: JSON.stringify({
        existingSummary: a.resume_summary.summary_text,
        bullets: a.resume_summary.bullets.slice(0, state.targetPages === 1 ? 8 : 14),
        jobTitle: a.job_keywords.job_title,
        matchedSkills: a.score_data.matched_keywords,
        optimizableSkills: a.skill_buckets.optimizable,
        mustHaveSkills: [...a.job_keywords.must_have, ...a.job_keywords.nice_to_have.slice(0, 8)],
        estimatedYears: a.experience_audit.estimatedYears,
        jdContext: state.jdText.slice(0, 800),
        targetPages: state.targetPages,
      }),
    });
    const data = (await res.json()) as {
      summary?: string;
      bullets?: Array<{ original: string; rewritten: string }>;
      notes?: string;
      provider?: string;
      cached?: boolean;
      attempts?: Array<{ provider: string; ok: boolean; status?: number; error?: string; latencyMs?: number }>;
      error?: string;
    };
    if (res.status === 401) {
      openAuthModal("login", data.error || "Sign in or create an account to use AI Full-Resume Tailor.");
      throw new Error(data.error || "Sign in required.");
    }
    if (res.status === 402) {
      void openPricingModal(data.error || "Out of AI credits. Upgrade to continue.");
      throw new Error(data.error || "Out of AI credits.");
    }
    if (!res.ok) throw new Error(data.error || "Full resume tailoring failed.");
    await refreshAuth();

    // Auto-apply tailored summary + rewritten bullets into state
    if (data.summary) {
      state.summaryReplacement = data.summary;
      $("clearSummaryEditBtn").classList.remove("hidden");
    }
    state.bulletReplacements.clear();
    const rewrittenBullets = data.bullets || [];
    for (const item of rewrittenBullets) {
      if (item.original && item.rewritten && item.original !== item.rewritten) {
        state.bulletReplacements.set(item.original, item.rewritten);
      }
    }
    $("revertFullBtn").classList.remove("hidden");
    updateProjectedScore();

    const tierLabel =
      data.provider === "groq"
        ? "Tier 1: Groq"
        : data.provider === "gemini"
        ? "Tier 2 Fallback: Gemini"
        : data.provider === "workers-ai"
        ? "Tier 3 Fallback: Workers AI"
        : data.provider || "local-fallback";

    const fallbackTrace = (data.attempts || [])
      .map(
        (att) =>
          `${escapeHtml(att.provider)}: ${
            att.ok ? `OK (${att.latencyMs ?? 0}ms)` : escapeHtml(att.error || `HTTP ${att.status}`)
          }`
      )
      .join(" → ");

    const fallbackBanner =
      data.provider === "local-fallback"
        ? `<div class="alert warn"><strong>AI Fallback Diagnostics:</strong> ${fallbackTrace || "Providers unavailable"}</div>`
        : fallbackTrace
        ? `<div class="muted" style="font-size:12px;margin-bottom:8px;">Fallback chain trace: ${fallbackTrace}</div>`
        : "";

    const selectedSkillsList = getSelectedSkills();
    const previewSkillsLine = Array.from(
      new Set([...a.resume_summary.skills_in_skills_section, ...selectedSkillsList])
    ).join(", ");

    outEl.innerHTML = `
      ${fallbackBanner}
      <div class="alert good">
        <strong>Generated via ${escapeHtml(tierLabel)}</strong> ${data.cached ? "(from KV cache)" : ""} — ${escapeHtml(data.notes || "")}
      </div>
      <div class="code-box" style="margin-bottom:10px;">
        <div class="muted" style="margin-bottom:4px;"><strong>1. Tailored Professional Summary (Applied ✓):</strong></div>
        <div>${escapeHtml(data.summary || "")}</div>
      </div>
      <div class="code-box" style="margin-bottom:10px;">
        <div class="muted" style="margin-bottom:4px;"><strong>2. Updated Technical Skills (${selectedSkillsList.length} added):</strong></div>
        <div>${escapeHtml(previewSkillsLine || "No new skills queued")}</div>
      </div>
      <div class="code-box" style="margin-bottom:12px;">
        <div class="muted" style="margin-bottom:6px;"><strong>3. Rewritten Experience Bullets (${state.bulletReplacements.size} Applied ✓):</strong></div>
        ${rewrittenBullets
          .map(
            (b, i) => `
          <div style="margin-bottom:8px;padding-bottom:8px;border-bottom:1px solid var(--navy-4);">
            <label style="display:flex;gap:8px;align-items:flex-start;cursor:pointer;">
              <input type="checkbox" class="full-bullet-cb" data-idx="${i}" ${
                b.original !== b.rewritten ? "checked" : ""
              } />
              <div>
                <div class="muted" style="font-size:11px;">Before: ${escapeHtml(b.original)}</div>
                <div>After: ${escapeHtml(b.rewritten)}</div>
              </div>
            </label>
          </div>`
          )
          .join("")}
      </div>
      <div class="row-gap">
        <button type="button" class="primary-btn" id="inlineDownloadOrigBtn">Download Tailored Original Resume</button>
        <button type="button" class="ghost-btn" id="inlineDownloadCleanPdfBtn">Download Clean ATS PDF</button>
        <button type="button" class="ghost-btn" id="inlineDownloadCleanDocxBtn">Download Clean ATS DOCX</button>
      </div>
      <div id="inlineDownloadStatus" style="margin-top:10px;"></div>
    `;

    $("inlineDownloadOrigBtn").addEventListener("click", () => $("applyEditBtn").click());
    $("inlineDownloadCleanPdfBtn").addEventListener("click", () => $("exportCleanPdfBtn").click());
    $("inlineDownloadCleanDocxBtn").addEventListener("click", () => $("exportCleanDocxBtn").click());
    updatePageModeBadge();

    outEl.querySelectorAll<HTMLInputElement>(".full-bullet-cb").forEach((cb) => {
      cb.addEventListener("change", () => {
        const item = rewrittenBullets[Number(cb.dataset.idx)];
        if (!item) return;
        if (cb.checked) {
          state.bulletReplacements.set(item.original, item.rewritten);
        } else {
          state.bulletReplacements.delete(item.original);
        }
        updateProjectedScore();
      });
    });
  } catch (err) {
    outEl.innerHTML = `<div class="alert err">${escapeHtml(
      err instanceof Error ? err.message : "Error"
    )}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "AI Tailor Full Resume";
  }
});

$("revertFullBtn").addEventListener("click", () => {
  state.summaryReplacement = null;
  state.bulletReplacements.clear();
  $("revertFullBtn").classList.add("hidden");
  $("clearSummaryEditBtn").classList.add("hidden");
  $("fullTailorOutput").innerHTML = `<div class="alert">Reverted AI summary and bullet edits.</div>`;
  updateProjectedScore();
});

// Tailor Summary
$("tailorSummaryBtn").addEventListener("click", async () => {
  const a = state.analysis;
  if (!a) return;
  const btn = $<HTMLButtonElement>("tailorSummaryBtn");
  btn.disabled = true;
  btn.textContent = "Tailoring...";
  try {
    const res = await fetch("/api/ai/tailor-summary", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getByokHeaders() },
      body: JSON.stringify({
        existingSummary: a.resume_summary.summary_text,
        jobTitle: a.job_keywords.job_title,
        matchedSkills: a.score_data.matched_keywords,
        optimizableSkills: a.skill_buckets.optimizable,
        estimatedYears: a.experience_audit.estimatedYears,
        jdContext: state.jdText.slice(0, 500),
      }),
    });
    const data = (await res.json()) as {
      summaries?: string[];
      provider?: string;
      cached?: boolean;
      error?: string;
    };
    if (res.status === 401) {
      openAuthModal("login", data.error || "Sign in or create an account to use AI Summary Tailor.");
      throw new Error(data.error || "Sign in required.");
    }
    if (res.status === 402) {
      void openPricingModal(data.error || "Out of AI credits. Upgrade to continue.");
      throw new Error(data.error || "Out of AI credits.");
    }
    if (!res.ok) throw new Error(data.error || "Summary tailoring failed.");
    await refreshAuth();

    const summaries = data.summaries || [];
    const outEl = $("summaryOutput");
    outEl.innerHTML = `
      <div class="code-box">
        <div class="muted" style="margin-bottom:8px;">Provider: ${escapeHtml(data.provider || "")} ${data.cached ? "(cached)" : ""}</div>
        ${summaries
          .map(
            (s, idx) => `
          <div style="margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--navy-4);">
            <div style="margin-bottom:6px;"><strong>Option ${idx + 1}:</strong> ${escapeHtml(s)}</div>
            <div class="row-gap">
              <button type="button" class="primary-btn apply-summary-btn" data-idx="${idx}" style="padding:6px 12px;font-size:12px;">Apply Summary to Resume</button>
              <button type="button" class="ghost-btn copy-summary-btn" data-idx="${idx}" style="padding:6px 12px;font-size:12px;">Copy</button>
            </div>
          </div>`
          )
          .join("")}
      </div>`;

    outEl.querySelectorAll<HTMLButtonElement>(".apply-summary-btn").forEach((applyBtn) => {
      applyBtn.addEventListener("click", () => {
        const chosen = summaries[Number(applyBtn.dataset.idx)];
        if (!chosen) return;
        state.summaryReplacement = chosen;
        outEl.querySelectorAll<HTMLButtonElement>(".apply-summary-btn").forEach((b) => {
          b.textContent = "Apply Summary to Resume";
        });
        applyBtn.textContent = "Applied ✓";
        $("clearSummaryEditBtn").classList.remove("hidden");
        updateProjectedScore();
      });
    });

    outEl.querySelectorAll<HTMLButtonElement>(".copy-summary-btn").forEach((copyBtn) => {
      copyBtn.addEventListener("click", () => {
        const chosen = summaries[Number(copyBtn.dataset.idx)];
        if (chosen) void copyText(chosen, copyBtn);
      });
    });
  } catch (err) {
    $("summaryOutput").innerHTML = `<div class="alert err">${escapeHtml(
      err instanceof Error ? err.message : "Error"
    )}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "Tailor Summary for JD";
  }
});

$("clearSummaryEditBtn").addEventListener("click", () => {
  state.summaryReplacement = null;
  $("clearSummaryEditBtn").classList.add("hidden");
  document.querySelectorAll<HTMLButtonElement>(".apply-summary-btn").forEach((b) => {
    b.textContent = "Apply Summary to Resume";
  });
  updateProjectedScore();
});

// In-Place Edit & Download Original Format
$("applyEditBtn").addEventListener("click", async () => {
  const box = $("editResultBox");
  if (!state.file || !state.fileBytes) {
    box.innerHTML = `<div class="alert err">Please upload a PDF or DOCX resume first.</div>`;
    return;
  }

  const selected = getSelectedSkills();
  const bulletReplacements = getBulletReplacementsList();
  const summaryReplacement = state.summaryReplacement;

  if (!selected.length && !bulletReplacements.length && !summaryReplacement) {
    box.innerHTML = `<div class="alert warn">Select at least one skill, bullet rewrite, or summary edit first.</div>`;
    return;
  }

  const btn = $<HTMLButtonElement>("applyEditBtn");
  btn.disabled = true;
  btn.textContent = "Applying...";
  try {
    const lower = state.file.name.toLowerCase();
    const editOpts = { skillsToAdd: selected, bulletReplacements, summaryReplacement };
    const res = lower.endsWith(".docx")
      ? await editDocxInPlace(state.fileBytes, editOpts)
      : await editPdfInPlace(state.fileBytes, editOpts);

    state.latestEditedBytes = res.outBytes;
    const inlineStatusEl = document.getElementById("inlineDownloadStatus");
    if (!res.wasChanged) {
      const msg = `<div class="alert warn">${escapeHtml(
        res.reason || "No changes could be applied in-place. Use Clean ATS PDF/DOCX to export all tailored edits."
      )}</div>`;
      box.innerHTML = msg;
      if (inlineStatusEl) inlineStatusEl.innerHTML = msg;
      return;
    }

    const expectedSummaryMissing = Boolean(summaryReplacement && !res.summaryApplied);
    const partialBullets = bulletReplacements.length > 0 && res.bulletsApplied < bulletReplacements.length;
    const partialWarn =
      expectedSummaryMissing || partialBullets
        ? `<div class="alert warn" style="margin-top:8px;">Some sections could not be matched cleanly in-place (Summary ${
            summaryReplacement ? (res.summaryApplied ? "applied" : "skipped") : "n/a"
          }, Bullets ${res.bulletsApplied}/${bulletReplacements.length}). For 100% of tailored edits guaranteed without layout shifts, click <strong>Download Clean ATS PDF</strong>.</div>`
        : "";

    const inPlaceMultiNote =
      isUploadedResumeMultiPage() && state.targetPages === 1
        ? ` <span class="muted">(Kept original ${getEffectiveMultiPageCount()}-page layout in-place — click <strong>Download 1-Page ATS PDF</strong> for a condensed 1-page PDF.)</span>`
        : "";
    const summaryBadge = `<div class="alert good">Applied ${res.addedCount} skill(s), ${res.bulletsApplied}/${bulletReplacements.length} bullet rewrite(s)${
      res.summaryApplied ? ", and 1 tailored summary" : ""
    }.${inPlaceMultiNote}</div>${partialWarn}`;

    box.innerHTML = `
      ${summaryBadge}
      ${
        res.before && res.after
          ? `<div class="muted" style="margin:6px 0 4px;">Skills Before:</div>
             <div class="code-box">${escapeHtml(res.before)}</div>
             <div class="muted" style="margin:8px 0 4px;">Skills After:</div>
             <div class="code-box">${escapeHtml(res.after)}</div>`
          : ""
      }
    `;
    if (inlineStatusEl) {
      inlineStatusEl.innerHTML = summaryBadge;
    }

    const ext = lower.endsWith(".docx") ? ".docx" : ".pdf";
    const mime =
      ext === ".docx"
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : "application/pdf";
    const outName = state.file.name.replace(/\.(pdf|docx)$/i, `_optimized${ext}`);
    state.latestEditedBytes = res.outBytes;
    state.latestEditedName = outName;
    state.latestEditedMime = mime;
    downloadBytes(res.outBytes, outName, mime);
  } catch (err) {
    box.innerHTML = `<div class="alert err">Error updating resume: ${escapeHtml(
      err instanceof Error ? err.message : String(err)
    )}</div>`;
  } finally {
    btn.disabled = false;
    updatePageModeBadge();
  }
});

// Clean ATS-Safe Template Exports (.docx and .pdf)
$("exportCleanDocxBtn").addEventListener("click", async () => {
  if (!state.resumeText) return;
  const bytes = await buildCleanAtsResumeDocx(state.resumeText, {
    skillsToAdd: getSelectedSkills(),
    bulletReplacements: getBulletReplacementsList(),
    summaryReplacement: state.summaryReplacement,
    targetPages: state.targetPages,
  });
  const baseName = state.file ? state.file.name.replace(/\.(pdf|docx)$/i, "") : "resume";
  const suffix = state.targetPages === 1 ? "_ATS_Clean_1Page.docx" : "_ATS_Clean.docx";
  const outName = `${baseName}${suffix}`;
  const mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  state.latestEditedBytes = bytes;
  state.latestEditedName = outName;
  state.latestEditedMime = mime;
  $("editResultBox").innerHTML = `<div class="alert good">Generated <strong>${escapeHtml(outName)}</strong> (${state.targetPages === 1 ? "condensed 1-page ATS DOCX" : "full multi-page ATS DOCX"}).</div>`;
  downloadBytes(bytes, outName, mime);
});

$("exportCleanPdfBtn").addEventListener("click", async () => {
  if (!state.resumeText) return;
  const bytes = await buildCleanAtsResumePdf(state.resumeText, {
    skillsToAdd: getSelectedSkills(),
    bulletReplacements: getBulletReplacementsList(),
    summaryReplacement: state.summaryReplacement,
    targetPages: state.targetPages,
  });
  const baseName = state.file ? state.file.name.replace(/\.(pdf|docx)$/i, "") : "resume";
  const suffix = state.targetPages === 1 ? "_ATS_Clean_1Page.pdf" : "_ATS_Clean.pdf";
  const outName = `${baseName}${suffix}`;
  state.latestEditedBytes = bytes;
  state.latestEditedName = outName;
  state.latestEditedMime = "application/pdf";
  $("editResultBox").innerHTML = `<div class="alert good">Generated <strong>${escapeHtml(outName)}</strong> (${state.targetPages === 1 ? "condensed to strict 1-page ATS layout" : "full multi-page ATS layout"}).</div>`;
  downloadBytes(bytes, outName, "application/pdf");
});

$("downloadReportBtn").addEventListener("click", async () => {
  if (!state.analysis) return;
  const bytes = await buildAtsReportDocx(state.analysis);
  downloadBytes(
    bytes,
    "ATS_Report.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  );
});

// Cover Letter & Recruiter DM
$("genCoverLetterBtn").addEventListener("click", async () => {
  if (!state.analysis) return;
  const btn = $<HTMLButtonElement>("genCoverLetterBtn");
  btn.disabled = true;
  btn.textContent = "Generating...";
  try {
    const res = await fetch("/api/ai/cover-letter", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getByokHeaders() },
      body: JSON.stringify({
        candidateName: guessCandidateName(state.resumeText),
        resumeExcerpt: state.resumeText.slice(0, 1500),
        jobTitle: state.analysis.job_keywords.job_title,
        company: state.analysis.job_keywords.company,
        matchedSkills: state.analysis.score_data.matched_keywords,
        atsScore: state.projectedScore ?? state.analysis.score_data.ats_score,
      }),
    });
    const data = (await res.json()) as {
      coverLetter?: string;
      recruiterDM?: string;
      provider?: string;
      cached?: boolean;
      error?: string;
    };
    if (res.status === 401) {
      openAuthModal("login", data.error || "Sign in or create an account to generate a Cover Letter.");
      throw new Error(data.error || "Sign in required.");
    }
    if (res.status === 402) {
      void openPricingModal(data.error || "Out of AI credits. Upgrade to continue.");
      throw new Error(data.error || "Out of AI credits.");
    }
    if (!res.ok) throw new Error(data.error || "Failed to generate cover letter.");
    await refreshAuth();
    state.latestCoverText = data.coverLetter || "";
    $("downloadCoverDocxBtn").classList.remove("hidden");
    const outEl = $("coverLetterOutput");
    outEl.innerHTML = `
      <div class="muted" style="margin-bottom:6px;">Provider: ${escapeHtml(data.provider || "")} ${data.cached ? "(cached)" : ""}</div>
      <div class="row-gap" style="justify-content:space-between;margin:6px 0 4px;">
        <span class="muted">Cover Letter:</span>
        <button type="button" class="ghost-btn" id="copyCoverBtn" style="padding:4px 10px;font-size:12px;">Copy Letter</button>
      </div>
      <div class="code-box">${escapeHtml(data.coverLetter || "")}</div>
      <div class="row-gap" style="justify-content:space-between;margin:10px 0 4px;">
        <span class="muted">Recruiter Cold DM / LinkedIn Note:</span>
        <button type="button" class="ghost-btn" id="copyDmBtn" style="padding:4px 10px;font-size:12px;">Copy DM</button>
      </div>
      <div class="code-box">${escapeHtml(data.recruiterDM || "")}</div>
    `;
    $("copyCoverBtn").addEventListener("click", (e) => {
      if (data.coverLetter) void copyText(data.coverLetter, e.currentTarget as HTMLButtonElement);
    });
    $("copyDmBtn").addEventListener("click", (e) => {
      if (data.recruiterDM) void copyText(data.recruiterDM, e.currentTarget as HTMLButtonElement);
    });
  } catch (err) {
    $("coverLetterOutput").innerHTML = `<div class="alert err">${escapeHtml(
      err instanceof Error ? err.message : "Error"
    )}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "Generate Cover Letter & DM";
  }
});

$("downloadCoverDocxBtn").addEventListener("click", async () => {
  if (!state.analysis || !state.latestCoverText) return;
  const bytes = await buildCoverLetterDocx({
    candidateName: guessCandidateName(state.resumeText),
    jobTitle: state.analysis.job_keywords.job_title,
    company: state.analysis.job_keywords.company,
    coverLetterText: state.latestCoverText,
  });
  downloadBytes(
    bytes,
    "CoverLetter.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  );
});

// Save to R2 Vault & Log Application
$("saveVariantBtn").addEventListener("click", async () => {
  if (!state.file) return;
  const bytes = state.latestEditedBytes || state.fileBytes;
  if (!bytes) return;
  const label = prompt(
    "Label for this resume variant:",
    `${state.analysis?.role_result.archetype_data.display_name || "Resume"} Variant`
  );
  if (!label) return;

  const form = new FormData();
  form.append(
    "file",
    new File([bytes.slice().buffer], state.latestEditedName || state.file.name, {
      type: state.latestEditedMime || state.file.type || "application/pdf",
    })
  );
  form.append("label", label);
  form.append("role_family", state.analysis?.role_result.archetype_name || "generic");
  form.append("extracted_text", state.resumeText);

  const res = await fetch("/api/vault/resumes", { method: "POST", body: form });
  if (!res.ok) {
    const err = (await res.json()) as { error?: string };
    alert(err.error || "Sign in to save to R2 Vault.");
    return;
  }
  alert("Saved to Cloudflare R2 Vault!");
});

$("trackAppBtn").addEventListener("click", async () => {
  if (!state.analysis) return;
  const res = await fetch("/api/vault/applications", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      company: state.analysis.job_keywords.company,
      job_title: state.analysis.job_keywords.job_title,
      jd_url: $<HTMLInputElement>("jdUrlInput").value.trim(),
      jd_hash: state.analysis.jd_hash,
      role_archetype: state.analysis.role_result.archetype_name,
      score_before: state.analysis.score_data.ats_score,
      score_after: state.projectedScore ?? state.analysis.score_data.ats_score,
      status: "applied",
    }),
  });
  if (!res.ok) {
    const err = (await res.json()) as { error?: string };
    alert(err.error || "Sign in to log applications.");
    return;
  }
  alert("Application logged in D1 Tracker!");
});

async function loadVault() {
  const container = $("vaultList");
  const res = await fetch("/api/vault/resumes");
  if (!res.ok) {
    container.innerHTML = `<div class="muted">Sign in to manage saved resume variants.</div>`;
    return;
  }
  const data = (await res.json()) as {
    resumes: Array<{
      id: string;
      label: string;
      role_family: string;
      file_name: string;
      mime_type: string;
      created_at: string;
    }>;
  };
  if (!data.resumes.length) {
    container.innerHTML = `<div class="muted">No saved resumes yet. Click "Save to R2 Vault" after analyzing a resume.</div>`;
    return;
  }
  container.innerHTML = data.resumes
    .map(
      (r) => `
    <div class="bullet-row">
      <div>
        <strong>${escapeHtml(r.label)}</strong> <span class="chip opt">${escapeHtml(r.role_family)}</span>
        <div class="muted">${escapeHtml(r.file_name)} • ${escapeHtml(r.created_at)}</div>
      </div>
      <div class="row-gap">
        <button class="primary-btn load-vault-btn" data-id="${escapeHtml(r.id)}" data-name="${escapeHtml(r.file_name)}" data-mime="${escapeHtml(r.mime_type)}" style="padding:7px 14px;font-size:12px;">Load in Analyzer</button>
        <a class="ghost-btn" href="/api/vault/resumes/${encodeURIComponent(r.id)}/download">Download</a>
        <button class="ghost-btn del-resume-btn" data-id="${escapeHtml(r.id)}">Delete</button>
      </div>
    </div>`
    )
    .join("");

  document.querySelectorAll<HTMLButtonElement>(".load-vault-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id!;
      const fileName = btn.dataset.name || "resume.pdf";
      const mimeType = btn.dataset.mime || "application/pdf";
      btn.disabled = true;
      btn.textContent = "Loading...";
      try {
        const dlRes = await fetch(`/api/vault/resumes/${encodeURIComponent(id)}/download`);
        if (!dlRes.ok) throw new Error("Failed to download saved resume.");
        const blob = await dlRes.blob();
        const file = new File([blob], fileName, { type: mimeType });
        await handleResumeSelect(file);
        switchView("optimizer");
      } catch (err) {
        alert(err instanceof Error ? err.message : "Could not load resume.");
      } finally {
        btn.disabled = false;
        btn.textContent = "Load in Analyzer";
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>(".del-resume-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await fetch(`/api/vault/resumes/${encodeURIComponent(btn.dataset.id!)}`, { method: "DELETE" });
      void loadVault();
    });
  });
}

async function loadTracker() {
  const container = $("trackerList");
  const res = await fetch("/api/vault/applications");
  if (!res.ok) {
    container.innerHTML = `<div class="muted">Sign in to view your application tracker.</div>`;
    return;
  }
  const data = (await res.json()) as {
    applications: Array<{
      id: string;
      company: string;
      job_title: string;
      score_before: number;
      score_after: number;
      status: string;
      created_at: string;
    }>;
  };
  if (!data.applications.length) {
    container.innerHTML = `<div class="muted">No applications logged yet.</div>`;
    return;
  }
  container.innerHTML = data.applications
    .map(
      (a) => `
    <div class="bullet-row">
      <div>
        <strong>${escapeHtml(a.job_title)}</strong> at <strong>${escapeHtml(a.company)}</strong>
        <div class="muted">ATS: ${a.score_before}% → ${a.score_after}% • ${escapeHtml(a.created_at)}</div>
      </div>
      <div class="row-gap">
        <select class="status-sel" data-id="${escapeHtml(a.id)}" style="width:auto;">
          ${["saved", "applied", "interview", "offer", "rejected"]
            .map((st) => `<option value="${st}" ${a.status === st ? "selected" : ""}>${st}</option>`)
            .join("")}
        </select>
        <button class="ghost-btn del-app-btn" data-id="${escapeHtml(a.id)}">Delete</button>
      </div>
    </div>`
    )
    .join("");

  document.querySelectorAll<HTMLSelectElement>(".status-sel").forEach((sel) => {
    sel.addEventListener("change", async () => {
      await fetch(`/api/vault/applications/${encodeURIComponent(sel.dataset.id!)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: sel.value }),
      });
    });
  });
  document.querySelectorAll<HTMLButtonElement>(".del-app-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await fetch(`/api/vault/applications/${encodeURIComponent(btn.dataset.id!)}`, { method: "DELETE" });
      void loadTracker();
    });
  });
}

// Modals: Test AI, Auth, Account, Pricing & Legal
const testAiModal = $<HTMLDialogElement>("testAiModal");
const authModal = $<HTMLDialogElement>("authModal");
const accountModal = $<HTMLDialogElement>("accountModal");
const pricingModal = $<HTMLDialogElement>("pricingModal");
const legalModal = $<HTMLDialogElement>("legalModal");
const byokModal = $<HTMLDialogElement>("byokModal");

let authMode: "login" | "register" | "forgot" = "login";

function setAuthMode(mode: "login" | "register" | "forgot", customHint?: string) {
  authMode = mode;
  $("modeLoginBtn").classList.toggle("active", mode === "login");
  $("modeRegisterBtn").classList.toggle("active", mode === "register");
  $("modeForgotBtn").classList.toggle("active", mode === "forgot");
  $("authCredFields").classList.toggle("hidden", mode === "forgot");
  $("forgotPane").classList.toggle("hidden", mode !== "forgot");
  $("authSubmitBtn").classList.toggle("hidden", mode === "forgot");
  $("authName").classList.toggle("hidden", mode !== "register");
  $("authModalTitle").textContent =
    mode === "login"
      ? "Sign In to whzy-scanner"
      : mode === "register"
      ? "Create Free Account (3 Free Scans)"
      : "Recover Email ID or Reset Password";
  $("authSubtitle").textContent =
    customHint ||
    (mode === "login"
      ? "Sign in with your registered email and password."
      : mode === "register"
      ? "Enter your name, a valid email (e.g. you@gmail.com), and an 8+ character password."
      : "Reset your password via 6-digit email code or find a paid account email using your Razorpay ID.");
  $("authSubmitBtn").textContent = mode === "login" ? "Sign In" : "Create Free Account";
  $("authError").textContent = "";
}

function openAuthModal(mode: "login" | "register" | "forgot" = "login", hint?: string) {
  setAuthMode(mode, hint);
  authModal.showModal();
}

$("modeLoginBtn").addEventListener("click", () => setAuthMode("login"));
$("modeRegisterBtn").addEventListener("click", () => setAuthMode("register"));
$("modeForgotBtn").addEventListener("click", () => setAuthMode("forgot"));
$("toggleAuthPassBtn").addEventListener("click", () => {
  const inp = $<HTMLInputElement>("authPassword");
  const isPass = inp.type === "password";
  inp.type = isPass ? "text" : "password";
  $("toggleAuthPassBtn").textContent = isPass ? "Hide" : "Show";
});

function setCurrency(cur: "USD" | "INR") {
  state.currency = cur;
  localStorage.setItem("whzy_currency", cur);
  $("curUsdBtn").classList.toggle("active", cur === "USD");
  $("curInrBtn").classList.toggle("active", cur === "INR");
  $("modalUsdBtn").classList.toggle("active", cur === "USD");
  $("modalInrBtn").classList.toggle("active", cur === "INR");
  renderPricingCards("pricingCardsGrid", "pricingStatusBanner");
  if (pricingModal.open) {
    renderPricingCards("pricingModalGrid", "pricingModalStatus");
  }
}

$("curUsdBtn").addEventListener("click", () => setCurrency("USD"));
$("curInrBtn").addEventListener("click", () => setCurrency("INR"));
$("modalUsdBtn").addEventListener("click", () => setCurrency("USD"));
$("modalInrBtn").addEventListener("click", () => setCurrency("INR"));

function formatPlanPrice(plan: PlanSpec): string {
  if (state.currency === "INR") {
    const unit = plan.durationDays === 7 ? "/week" : "/month";
    return `₹${plan.priceInr}<span class="muted" style="font-size:13px;"> ${unit}</span>`;
  }
  const unit = plan.durationDays === 7 ? "/week" : "/month";
  return `$${plan.priceUsd}<span class="muted" style="font-size:13px;"> ${unit}</span>`;
}

declare global {
  interface Window {
    Razorpay?: new (opts: Record<string, unknown>) => { open: () => void };
  }
}

function renderPricingCards(gridId: string, statusBannerId: string) {
  const grid = document.getElementById(gridId);
  if (!grid) return;
  const activePlan = state.user?.plan || "free";
  grid.innerHTML = PAID_PLAN_LIST.map((plan) => {
    const isCurrent = activePlan === plan.id;
    const isFeatured = plan.id === "premium_monthly";
    const btnLabel = isCurrent
      ? "Current Active Plan ✓"
      : state.razorpayEnabled
      ? `Pay & Subscribe — ${state.currency === "INR" ? `₹${plan.priceInr}` : `$${plan.priceUsd}`}`
      : state.demoBilling
      ? `Activate ${plan.name} (Test Mode)`
      : `Subscribe — ${state.currency === "INR" ? `₹${plan.priceInr}` : `$${plan.priceUsd}`}`;
    return `
      <div class="pricing-card ${isFeatured ? "featured" : ""}">
        <div>
          <div class="row-gap" style="justify-content:space-between;margin-bottom:6px;">
            <strong style="font-size:16px;">${escapeHtml(plan.name)}</strong>
            ${plan.badge ? `<span class="chip opt" style="margin:0;font-size:11px;">${escapeHtml(plan.badge)}</span>` : ""}
          </div>
          <div class="price-tag">${formatPlanPrice(plan)}</div>
          <div class="muted" style="margin-bottom:10px;">${escapeHtml(plan.tagline)}</div>
          <ul style="padding-left:18px;margin:0;font-size:12.5px;line-height:1.55;">
            ${plan.features.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}
          </ul>
        </div>
        <button type="button" class="${isFeatured ? "primary-btn" : "ghost-btn"} subscribe-plan-btn" data-plan="${plan.id}" ${
      isCurrent ? "disabled" : ""
    }>${escapeHtml(btnLabel)}</button>
      </div>
    `;
  }).join("");

  grid.querySelectorAll<HTMLButtonElement>(".subscribe-plan-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const planId = btn.dataset.plan!;
      const statusEl = document.getElementById(statusBannerId);
      if (!state.user) {
        if (pricingModal.open) pricingModal.close();
        openAuthModal("register", "Create or sign into your account first to activate a plan.");
        return;
      }

      if (state.razorpayEnabled) {
        btn.disabled = true;
        btn.textContent = "Opening Razorpay...";
        try {
          const orderRes = await fetch("/api/billing/razorpay/order", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ planId, currency: state.currency }),
          });
          const orderData = (await orderRes.json()) as {
            order_id?: string;
            amount?: number;
            currency?: string;
            key_id?: string;
            plan?: PlanSpec;
            customer?: { email: string; name: string };
            error?: string;
          };
          if (!orderRes.ok || !orderData.order_id || !orderData.key_id) {
            throw new Error(orderData.error || "Could not start Razorpay checkout.");
          }
          if (typeof window.Razorpay !== "function") {
            throw new Error("Razorpay Checkout script is still loading. Please try again in a second.");
          }
          const rzp = new window.Razorpay({
            key: orderData.key_id,
            amount: orderData.amount,
            currency: orderData.currency,
            name: "whzy-scanner",
            description: `${orderData.plan?.name || planId} (${orderData.customer?.email || state.user.email})`,
            order_id: orderData.order_id,
            prefill: {
              name: orderData.customer?.name || state.user.name || "",
              email: orderData.customer?.email || state.user.email,
            },
            theme: { color: "#f0a93b" },
            handler: async (response: {
              razorpay_order_id: string;
              razorpay_payment_id: string;
              razorpay_signature: string;
            }) => {
              try {
                const verifyRes = await fetch("/api/billing/razorpay/verify", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ ...response, planId, currency: orderData.currency }),
                });
                const verifyData = (await verifyRes.json()) as {
                  ok?: boolean;
                  plan?: PlanSpec;
                  error?: string;
                };
                if (!verifyRes.ok) throw new Error(verifyData.error || "Verification failed.");
                await refreshAuth();
                if (statusEl) {
                  statusEl.innerHTML = `<div class="alert good">Payment confirmed for <strong>${escapeHtml(
                    state.user?.email || ""
                  )}</strong>! Plan <strong>${escapeHtml(
                    verifyData.plan?.name || planId
                  )}</strong> is active now.</div>`;
                }
                renderPricingCards(gridId, statusBannerId);
              } catch (err) {
                if (statusEl) {
                  statusEl.innerHTML = `<div class="alert err">${escapeHtml(
                    err instanceof Error ? err.message : "Payment verification failed"
                  )}</div>`;
                }
              }
            },
          });
          rzp.open();
        } catch (err) {
          if (statusEl) {
            statusEl.innerHTML = `<div class="alert err">${escapeHtml(
              err instanceof Error ? err.message : "Razorpay checkout failed"
            )}</div>`;
          }
        } finally {
          btn.disabled = false;
          renderPricingCards(gridId, statusBannerId);
        }
        return;
      }

      if (!state.demoBilling) {
        if (statusEl) {
          statusEl.innerHTML = `<div class="alert warn">Razorpay Checkout activates automatically once <code>RAZORPAY_KEY_ID</code> and <code>RAZORPAY_KEY_SECRET</code> are added to Cloudflare Worker secrets.</div>`;
        }
        return;
      }
      btn.disabled = true;
      btn.textContent = "Activating...";
      try {
        const res = await fetch("/api/billing/demo-subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ planId, currency: state.currency }),
        });
        const data = (await res.json()) as { ok?: boolean; error?: string; plan?: PlanSpec };
        if (!res.ok) throw new Error(data.error || "Could not activate plan.");
        await refreshAuth();
        if (statusEl) {
          statusEl.innerHTML = `<div class="alert good">Activated <strong>${escapeHtml(
            data.plan?.name || planId
          )}</strong>! Quota and AI credits updated immediately.</div>`;
        }
        renderPricingCards(gridId, statusBannerId);
      } catch (err) {
        if (statusEl) {
          statusEl.innerHTML = `<div class="alert err">${escapeHtml(
            err instanceof Error ? err.message : "Activation error"
          )}</div>`;
        }
      } finally {
        btn.disabled = false;
      }
    });
  });
}

async function loadAndRenderPricing() {
  try {
    const res = await fetch("/api/billing/plans");
    const data = (await res.json()) as {
      demo_billing?: boolean;
      razorpay_enabled?: boolean;
      currency_hint?: "USD" | "INR";
    };
    state.demoBilling = Boolean(data.demo_billing);
    state.razorpayEnabled = Boolean(data.razorpay_enabled);
    if (data.currency_hint && !localStorage.getItem("whzy_currency")) {
      state.currency = data.currency_hint;
    }
  } catch {
    // fallback to static PAID_PLAN_LIST
  }
  setCurrency(state.currency);
}

async function openPricingModal(reason = "") {
  $("pricingModalReason").textContent =
    reason ||
    `Free trial allows max ${PLANS.free.scansLimit} scans. Upgrade for unlimited/expanded scans & AI Tailoring.`;
  $("pricingModalStatus").innerHTML = "";
  await loadAndRenderPricing();
  pricingModal.showModal();
  renderPricingCards("pricingModalGrid", "pricingModalStatus");
}

$("openPricingBtn").addEventListener("click", () => void openPricingModal());
$("closePricingModalBtn").addEventListener("click", () => pricingModal.close());

const LEGAL_COPY: Record<string, { title: string; body: string }> = {
  terms: {
    title: "Terms of Service",
    body: "whzy-scanner provides automated ATS keyword scoring, resume formatting, and AI-assisted tailoring software. Users remain solely responsible for reviewing and verifying all statements on generated resumes and cover letters prior to submitting job applications. Governed by the laws of India. Support: vimalprakashgnesvns@gmail.com.",
  },
  privacy: {
    title: "Privacy Policy",
    body: "Free resume parsing runs locally in your browser. Resumes you explicitly save in your Vault are stored privately in Cloudflare D1/R2 for your account only and can be deleted anytime. Resume contents and emails are never sold or shared with data brokers. Privacy requests: vimalprakashgnesvns@gmail.com.",
  },
  refund: {
    title: "No-Refund & Cancellation Policy",
    body: "Every user receives 3 free ATS scans and 2 free AI credits after registration to evaluate the product before buying. Because paid scan quotas and AI credits are provisioned immediately upon payment, all sales are final and non-refundable (except verified duplicate charges or proven technical non-delivery reported within 48 hours to vimalprakashgnesvns@gmail.com).",
  },
  contact: {
    title: "Contact & Support",
    body: "For support, duplicate-charge checks, or account/data deletion requests, email vimalprakashgnesvns@gmail.com. Inquiries are answered Monday through Saturday within 24–48 hours.",
  },
};

document.querySelectorAll<HTMLElement>("[data-legal]").forEach((el) => {
  el.addEventListener("click", (e) => {
    e.preventDefault();
    const info = LEGAL_COPY[el.dataset.legal || "terms"];
    if (!info) return;
    $("legalTitle").textContent = info.title;
    $("legalBody").textContent = info.body;
    legalModal.showModal();
  });
});
$("closeLegalBtn").addEventListener("click", () => legalModal.close());

async function runLiveAiTest() {
  const box = $("testAiResults");
  const btn = $<HTMLButtonElement>("runTestAiBtn");
  btn.disabled = true;
  btn.textContent = "Testing...";
  box.innerHTML = `<div class="muted">Pinging Groq, Gemini, Workers AI, and BYOK...</div>`;
  try {
    const res = await fetch("/api/ai/test", {
      method: "POST",
      headers: { ...getByokHeaders() },
    });
    const data = (await res.json()) as {
      ok?: boolean;
      results?: Array<{ provider: string; ok: boolean; status?: number; error?: string; latencyMs?: number }>;
      error?: string;
    };
    if (!res.ok) throw new Error(data.error || "Test failed.");
    box.innerHTML = (data.results || [])
      .map(
        (r) => `
      <div class="alert ${r.ok ? "good" : "err"}" style="margin:6px 0;">
        <strong>${escapeHtml(r.provider)}:</strong> ${
          r.ok
            ? `OK (${r.latencyMs ?? 0}ms)`
            : `Failed${r.status ? ` (HTTP ${r.status})` : ""} — ${escapeHtml(r.error || "Unknown error")}`
        }
      </div>`
      )
      .join("");
  } catch (err) {
    box.innerHTML = `<div class="alert err">${escapeHtml(
      err instanceof Error ? err.message : "Test failed"
    )}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "Run Live Test";
  }
}

$("testAiBtn").addEventListener("click", () => {
  testAiModal.showModal();
  void runLiveAiTest();
});
$("runTestAiBtn").addEventListener("click", () => void runLiveAiTest());
$("closeTestAiBtn").addEventListener("click", () => testAiModal.close());

$("authBtn").addEventListener("click", () => {
  if (state.user) {
    const scansRemaining = Math.max(
      0,
      (state.user.scans_limit ?? 3) - (state.user.scans_used ?? 0)
    );
    $("accountDetails").textContent = [
      `Name: ${state.user.name || "Not provided"}`,
      `Email: ${state.user.email}`,
      `Active Plan: ${state.user.plan}`,
      `Scans: ${state.user.scans_limit && state.user.scans_limit >= 100000 ? "Unlimited" : `${scansRemaining} / ${state.user.scans_limit ?? 3} remaining`}`,
      `AI Credits: ${state.user.credits_remaining}`,
      `Email Lock: Valid strictly for ${state.user.email}`,
      state.user.plan_expires_at ? `Plan Expires: ${state.user.plan_expires_at}` : "Plan Expiry: Free trial",
    ].join("\n");
    accountModal.showModal();
    return;
  }
  openAuthModal("login");
});
$("bannerSignInBtn")?.addEventListener("click", () =>
  openAuthModal("register", "Create your free email account to unlock 3 free ATS scans.")
);
$("closeAuthBtn").addEventListener("click", () => authModal.close());
$("closeAccountBtn").addEventListener("click", () => accountModal.close());
$("accountUpgradeBtn").addEventListener("click", () => {
  accountModal.close();
  void openPricingModal();
});
$("toggleChangePassBtn").addEventListener("click", () => {
  $("changePassBox").classList.toggle("hidden");
  $("changePassStatus").innerHTML = "";
});
$("saveNewPassBtn").addEventListener("click", async () => {
  const currentPassword = $<HTMLInputElement>("curPassInput").value;
  const newPassword = $<HTMLInputElement>("newAccountPassInput").value;
  const statusEl = $("changePassStatus");
  if (!currentPassword || newPassword.length < 8) {
    statusEl.innerHTML = `<div class="alert err">Enter your current password and a new 8+ character password.</div>`;
    return;
  }
  const btn = $<HTMLButtonElement>("saveNewPassBtn");
  btn.disabled = true;
  try {
    const res = await fetch("/api/auth/change-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    const data = (await res.json()) as { message?: string; error?: string };
    if (!res.ok) throw new Error(data.error || "Could not update password.");
    $<HTMLInputElement>("curPassInput").value = "";
    $<HTMLInputElement>("newAccountPassInput").value = "";
    statusEl.innerHTML = `<div class="alert good">${escapeHtml(data.message || "Password updated.")}</div>`;
  } catch (err) {
    statusEl.innerHTML = `<div class="alert err">${escapeHtml(
      err instanceof Error ? err.message : "Error updating password"
    )}</div>`;
  } finally {
    btn.disabled = false;
  }
});

$("haveOtpBtn").addEventListener("click", () => {
  $("otpResetFields").classList.remove("hidden");
});
$("sendResetOtpBtn").addEventListener("click", async () => {
  const email = $<HTMLInputElement>("forgotEmail").value.trim().toLowerCase();
  const statusEl = $("forgotStatus");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    statusEl.innerHTML = `<div class="alert err">Enter your registered email address (e.g. you@gmail.com).</div>`;
    return;
  }
  const btn = $<HTMLButtonElement>("sendResetOtpBtn");
  btn.disabled = true;
  btn.textContent = "Sending...";
  try {
    const res = await fetch("/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      message?: string;
      error?: string;
      emailResetConfigured?: boolean;
      supportEmail?: string;
    };
    if (res.status === 503 && data.emailResetConfigured === false) {
      const mail = data.supportEmail || "vimalprakashgnesvns@gmail.com";
      const mailto = `mailto:${encodeURIComponent(mail)}?subject=${encodeURIComponent(
        "whzy-scanner Password / Account Recovery"
      )}&body=${encodeURIComponent(`Registered Email: ${email}\nRazorpay Payment ID (if paid): \nIssue: `)}`;
      statusEl.innerHTML = `<div class="alert warn">${escapeHtml(
        data.error || "Automated reset email not configured yet."
      )}<div style="margin-top:8px;"><a class="ghost-btn" href="${mailto}" style="display:inline-block;text-decoration:none;">Email Support (${escapeHtml(
        mail
      )})</a></div></div>`;
      return;
    }
    if (!res.ok) throw new Error(data.error || "Could not send reset code.");
    $("otpResetFields").classList.remove("hidden");
    statusEl.innerHTML = `<div class="alert good">${escapeHtml(
      data.message || "Reset code sent. Check your inbox and spam folder."
    )}</div>`;
  } catch (err) {
    statusEl.innerHTML = `<div class="alert err">${escapeHtml(
      err instanceof Error ? err.message : "Reset failed"
    )}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "Send 6-Digit Reset Code";
  }
});

$("confirmResetBtn").addEventListener("click", async () => {
  const email = $<HTMLInputElement>("forgotEmail").value.trim().toLowerCase();
  const otp = $<HTMLInputElement>("resetOtpInput").value.trim();
  const newPassword = $<HTMLInputElement>("resetNewPassInput").value;
  const statusEl = $("forgotStatus");
  const btn = $<HTMLButtonElement>("confirmResetBtn");
  btn.disabled = true;
  try {
    const res = await fetch("/api/auth/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, otp, newPassword }),
    });
    const data = (await res.json()) as { message?: string; error?: string };
    if (!res.ok) throw new Error(data.error || "Reset failed.");
    $<HTMLInputElement>("authEmail").value = email;
    $<HTMLInputElement>("authPassword").value = newPassword;
    setAuthMode("login", data.message || "Password reset! Click Sign In below.");
  } catch (err) {
    statusEl.innerHTML = `<div class="alert err">${escapeHtml(
      err instanceof Error ? err.message : "Reset failed"
    )}</div>`;
  } finally {
    btn.disabled = false;
  }
});

$("lookupPayEmailBtn").addEventListener("click", async () => {
  const paymentId = $<HTMLInputElement>("lookupPayIdInput").value.trim();
  const outEl = $("lookupPayResult");
  const btn = $<HTMLButtonElement>("lookupPayEmailBtn");
  btn.disabled = true;
  try {
    const res = await fetch("/api/auth/recover-by-payment", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paymentId }),
    });
    const data = (await res.json()) as { maskedEmail?: string; planId?: string; error?: string };
    if (!res.ok) throw new Error(data.error || "Lookup failed.");
    outEl.innerHTML = `<div class="alert good">Registered Email Hint: <strong>${escapeHtml(
      data.maskedEmail || ""
    )}</strong> (Plan: ${escapeHtml(data.planId || "paid")})</div>`;
  } catch (err) {
    outEl.innerHTML = `<div class="alert warn">${escapeHtml(
      err instanceof Error ? err.message : "Not found"
    )}</div>`;
  } finally {
    btn.disabled = false;
  }
});
$("logoutBtn").addEventListener("click", async () => {
  await fetch("/api/auth/logout", { method: "POST" });
  accountModal.close();
  await refreshAuth();
  if (!$("view-vault").classList.contains("hidden")) void loadVault();
  if (!$("view-tracker").classList.contains("hidden")) void loadTracker();
});

async function submitAuth() {
  const email = $<HTMLInputElement>("authEmail").value.trim().toLowerCase();
  const password = $<HTMLInputElement>("authPassword").value;
  const name = $<HTMLInputElement>("authName").value.trim();
  $("authError").textContent = "";

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    $("authError").textContent = "Please enter a valid email address (for example: name@gmail.com).";
    return;
  }
  if (authMode === "register" && password.length < 8) {
    $("authError").textContent = "Password must be at least 8 characters long.";
    return;
  }
  if (!password) {
    $("authError").textContent = "Please enter your password.";
    return;
  }

  const endpoint = authMode === "register" ? "/api/auth/register" : "/api/auth/login";
  const btn = $<HTMLButtonElement>("authSubmitBtn");
  btn.disabled = true;
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, name }),
    });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      $("authError").textContent = data.error || "Authentication failed.";
      return;
    }
    authModal.close();
    await refreshAuth();
    if (!$("view-vault").classList.contains("hidden")) void loadVault();
    if (!$("view-tracker").classList.contains("hidden")) void loadTracker();
  } finally {
    btn.disabled = false;
  }
}

$("authSubmitBtn").addEventListener("click", () => void submitAuth());
$("authPassword").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void submitAuth();
  }
});

$("byokBtn").addEventListener("click", () => {
  $<HTMLSelectElement>("byokProvider").value =
    localStorage.getItem("whzy_byok_provider") || "gemini";
  $<HTMLInputElement>("byokKeyInput").value = localStorage.getItem("whzy_byok_key") || "";
  byokModal.showModal();
});
$("closeByokBtn").addEventListener("click", () => byokModal.close());
$("saveByokBtn").addEventListener("click", () => {
  const provider = $<HTMLSelectElement>("byokProvider").value;
  const key = $<HTMLInputElement>("byokKeyInput").value.trim();
  if (key) {
    localStorage.setItem("whzy_byok_provider", provider);
    localStorage.setItem("whzy_byok_key", key);
  }
  byokModal.close();
  void refreshAuth();
});
$("clearByokBtn").addEventListener("click", () => {
  localStorage.removeItem("whzy_byok_provider");
  localStorage.removeItem("whzy_byok_key");
  byokModal.close();
  void refreshAuth();
});

void refreshAuth();
