function isBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower === "0.0.0.0" ||
    lower === "::1" ||
    lower === "[::1]"
  ) {
    return true;
  }
  // Block private IPv4 literals
  const ipv4 = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

export function extractReadableTextFromHtml(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim()) : "";

  // Prefer <main> or <article> when available
  const mainMatch =
    html.match(/<main[^>]*>([\s\S]*?)<\/main>/i) ||
    html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
  const bodySource = mainMatch ? mainMatch[1] : html;

  const cleaned = bodySource
    .replace(/<(script|style|noscript|svg|nav|footer|header)[^>]*>[\s\S]*?<\/\1>/gi, "\n")
    .replace(/<\/?(p|div|li|br|h1|h2|h3|h4|tr|section)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const lines = decodeHtmlEntities(cleaned)
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0);

  const text = lines.join("\n").slice(0, 18_000);
  return { title, text };
}

export async function fetchJobDescriptionFromUrl(
  rawUrl: string,
  jdCache?: KVNamespace
): Promise<{ url: string; title: string; text: string; cached: boolean }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid job URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Only https:// job URLs are supported.");
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error("Target host is not allowed.");
  }

  const cacheKey = `jdurl:${parsed.toString()}`;
  if (jdCache) {
    const cachedVal = await jdCache.get(cacheKey, "json");
    if (cachedVal && typeof cachedVal === "object") {
      const hit = cachedVal as { url: string; title: string; text: string };
      return { ...hit, cached: true };
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(parsed.toString(), {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; whzy-scanner/2.0)",
        Accept: "text/html,application/xhtml+xml,text/plain",
      },
      redirect: "follow",
    });

    if (!res.ok) {
      throw new Error(`Could not fetch URL (HTTP ${res.status}). Try pasting the JD text directly.`);
    }
    const contentType = res.headers.get("content-type") || "";
    const body = await res.text();
    const extracted = contentType.includes("text/plain")
      ? { title: "", text: body.slice(0, 18_000) }
      : extractReadableTextFromHtml(body);

    if (extracted.text.length < 80) {
      throw new Error(
        "This job board blocks automated fetches or renders via client-side JavaScript. Please paste the job description text directly."
      );
    }

    const payload = {
      url: parsed.toString(),
      title: extracted.title,
      text: extracted.title && !extracted.text.startsWith(extracted.title)
        ? `${extracted.title}\n\n${extracted.text}`
        : extracted.text,
    };

    if (jdCache) {
      await jdCache.put(cacheKey, JSON.stringify(payload), { expirationTtl: 60 * 60 * 24 * 7 });
    }
    return { ...payload, cached: false };
  } finally {
    clearTimeout(timeout);
  }
}

