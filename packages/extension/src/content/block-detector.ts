import type { BlockDetectionInfo } from "@meadow-cobrowsing/protocol";

export interface HttpHeaderPair {
  name: string;
  value?: string;
}

function isLoopbackUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

/**
 * Passively inspects HTTP status codes & challenge headers on main_frame responses
 * inside the Meadow container. Never modifies requests or attempts to bypass gates.
 * Ignores HTTP 429 on local dev servers (`localhost` / `127.0.0.1`) so rate-limit testing
 * during web development does not falsely lock the tab.
 */
export function detectHttpBlockSignal(
  statusCode: number,
  headers?: HttpHeaderPair[],
  url?: string
): BlockDetectionInfo | null {
  const headerMap = new Map<string, string>();
  for (const h of headers ?? []) {
    headerMap.set(h.name.toLowerCase(), (h.value ?? "").toLowerCase());
  }

  if (headerMap.get("cf-mitigated")?.includes("challenge")) {
    return {
      detected: true,
      category: "bot_check",
      provider: "Cloudflare",
      reason: `Cloudflare challenge page (HTTP ${statusCode})`,
      statusCode
    };
  }

  if (headerMap.has("x-datadome-cid") && (statusCode === 403 || statusCode === 429)) {
    return {
      detected: true,
      category: "bot_check",
      provider: "DataDome",
      reason: `DataDome verification challenge (HTTP ${statusCode})`,
      statusCode
    };
  }

  if (statusCode === 429 && !isLoopbackUrl(url)) {
    return {
      detected: true,
      category: "bot_check",
      reason: "HTTP 429 rate-limit or automated-access block",
      statusCode
    };
  }

  return null;
}

/**
 * Passively inspects DOM structure for active CAPTCHA / anti-bot interstitials.
 * Distinguishes full-page / blocking challenge gates from invisible background v3 badges
 * on long content articles so normal reading isn't falsely interrupted.
 */
export function detectDomBlockSignal(doc: Document): BlockDetectionInfo | null {
  const title = (doc.title ?? "").trim();
  const titleLower = title.toLowerCase();
  const bodyText = (doc.body?.textContent ?? "").replace(/\s+/g, " ").trim();
  const bodyLower = bodyText.toLowerCase();
  const isShortInterstitial = bodyText.length < 2200;

  // 1. Cloudflare Turnstile / Challenge interstitial
  const hasCfFrame = Boolean(
    doc.querySelector(
      'iframe[src*="challenges.cloudflare.com"], #challenge-running, #cf-challenge-running, #challenge-form'
    )
  );
  if (
    hasCfFrame &&
    (isShortInterstitial ||
      titleLower.includes("just a moment") ||
      titleLower.includes("attention required"))
  ) {
    return {
      detected: true,
      category: "captcha",
      provider: "Cloudflare Turnstile",
      reason: "Cloudflare human verification challenge detected"
    };
  }

  // 2. DataDome / PerimeterX / Arkose blocking gates
  if (doc.querySelector('iframe[src*="captcha-delivery.com"]')) {
    return {
      detected: true,
      category: "captcha",
      provider: "DataDome",
      reason: "DataDome CAPTCHA challenge detected"
    };
  }
  if (doc.querySelector("#px-captcha")) {
    return {
      detected: true,
      category: "bot_check",
      provider: "PerimeterX",
      reason: "PerimeterX human verification challenge detected"
    };
  }
  if (
    doc.querySelector('iframe[src*="arkoselabs.com"], iframe[src*="funcaptcha.com"]') &&
    isShortInterstitial
  ) {
    return {
      detected: true,
      category: "captcha",
      provider: "Arkose Labs",
      reason: "Arkose FunCaptcha verification detected"
    };
  }

  // 3. hCaptcha & Google reCAPTCHA (ignore invisible v3 footer badges on full articles)
  const hcaptchaFrame = doc.querySelector('iframe[src*="hcaptcha.com"]');
  if (hcaptchaFrame && isShortInterstitial) {
    return {
      detected: true,
      category: "captcha",
      provider: "hCaptcha",
      reason: "hCaptcha verification prompt detected"
    };
  }

  const recaptchaFrames = Array.from(
    doc.querySelectorAll('iframe[src*="google.com/recaptcha"], iframe[src*="recaptcha.net/recaptcha"]')
  );
  const hasVisibleRecaptcha = recaptchaFrames.some((frame) => {
    const src = frame.getAttribute("src") ?? "";
    return !src.includes("size=invisible");
  });
  if (
    hasVisibleRecaptcha &&
    (isShortInterstitial ||
      titleLower.includes("unusual traffic") ||
      bodyLower.includes("unusual traffic from your computer"))
  ) {
    return {
      detected: true,
      category: "captcha",
      provider: "reCAPTCHA",
      reason: "reCAPTCHA human verification gate detected"
    };
  }

  // 4. Generic human-verification interstitial titles/headings
  if (isShortInterstitial) {
    const h1Text = (doc.querySelector("h1")?.textContent ?? "").toLowerCase();
    const combinedHeading = `${titleLower} | ${h1Text}`;
    if (
      combinedHeading.includes("verify you are human") ||
      combinedHeading.includes("verify you're human") ||
      combinedHeading.includes("are you a robot") ||
      combinedHeading.includes("bot verification") ||
      combinedHeading.includes("pardon our interruption")
    ) {
      return {
        detected: true,
        category: "bot_check",
        reason: "Human verification interstitial detected"
      };
    }
  }

  return null;
}
