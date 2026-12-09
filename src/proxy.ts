import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

/**
 * Application-layer security proxy (Next.js 16).
 *
 * Defends against:
 * 1. Cache-busting recursive query floods (%3F / oversized query strings).
 * 2. Automated vulnerability scanners (.env, .git, wp-login, .php, etc.).
 * 3. Traffic from high-abuse non-target countries (BR, BD, PK, TR, AR, etc.).
 * 4. Per-IP request flooding (rate limiting).
 *
 * Essential webhooks (/api/webhooks/*), cron, MCP, feeds, and verified
 * search/social crawlers are preserved so payments and SEO are never impacted.
 */

const DEFAULT_BLOCKED_COUNTRIES = new Set([
  "BR", // Brazil
  "BD", // Bangladesh
  "PK", // Pakistan
  "TR", // Turkey
  "AR", // Argentina
  "RU", // Russia
  "CN", // China
  "NG", // Nigeria
  "VN", // Vietnam
  "ID", // Indonesia
]);

const EXEMPT_PREFIXES = [
  "/api/webhooks/",
  "/api/cron/",
  "/api/mcp/",
  "/api/feeds/",
  "/robots.txt",
  "/sitemap.xml",
];

const VERIFIED_BOT_UA =
  /googlebot|bingbot|applebot|facebookexternalhit|meta-externalagent|twitterbot|whatsapp/i;

const SCANNER_PATH_RE =
  /(\.env|\.git|wp-login|wp-admin|wp-content|xmlrpc\.php|phpmyadmin|cgi-bin|\.php$|\.aspx?$|\.sql$|\.bak$)/i;

const RATE_WINDOW_MS = 60_000;
const PAGE_LIMIT_PER_MIN = 120;
const API_LIMIT_PER_MIN = 60;

const ipBuckets = new Map<string, { count: number; resetAt: number }>();

function getClientIp(request: NextRequest): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return request.headers.get("x-real-ip")?.trim() || "unknown";
}

function getCountryCode(request: NextRequest): string | null {
  const raw =
    request.headers.get("cf-ipcountry") ||
    request.headers.get("x-vercel-ip-country") ||
    request.headers.get("x-country-code") ||
    request.headers.get("cloudfront-viewer-country") ||
    request.headers.get("fly-client-ip-country");
  const code = raw?.trim().toUpperCase();
  return code && code !== "XX" && code !== "T1" ? code : null;
}

function getBlockedCountries(): Set<string> {
  const custom = process.env.BLOCKED_COUNTRIES;
  if (!custom) return DEFAULT_BLOCKED_COUNTRIES;
  return new Set(
    custom
      .split(",")
      .map((c) => c.trim().toUpperCase())
      .filter(Boolean),
  );
}

function isRateLimited(ip: string, isApi: boolean): boolean {
  if (ip === "unknown") return false;
  const now = Date.now();

  if (ipBuckets.size > 2000) {
    for (const [key, entry] of ipBuckets.entries()) {
      if (entry.resetAt <= now) ipBuckets.delete(key);
    }
  }

  const bucketKey = `${isApi ? "api" : "page"}:${ip}`;
  const limit = isApi ? API_LIMIT_PER_MIN : PAGE_LIMIT_PER_MIN;
  const current = ipBuckets.get(bucketKey);

  if (!current || current.resetAt <= now) {
    ipBuckets.set(bucketKey, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }

  current.count += 1;
  return current.count > limit;
}

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // 1. Always allow critical webhooks, cron, MCP, feeds, and sitemaps
  if (EXEMPT_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return NextResponse.next();
  }

  // 2. Block malformed / recursive cache-busting query strings (e.g. %3F chains)
  if (
    search.length > 512 ||
    search.toLowerCase().includes("%3f") ||
    request.nextUrl.searchParams.size > 10
  ) {
    return new NextResponse("Forbidden", { status: 403 });
  }

  // 3. Block common vulnerability scanner probes immediately
  if (SCANNER_PATH_RE.test(pathname)) {
    return new NextResponse("Forbidden", { status: 403 });
  }

  const ua = request.headers.get("user-agent") || "";
  const isVerifiedBot = VERIFIED_BOT_UA.test(ua);

  // 4. Geo-blocking (skip for verified search/social crawlers)
  if (!isVerifiedBot) {
    const country = getCountryCode(request);
    if (country) {
      if (process.env.GEO_ALLOW_INDIA_ONLY === "true" && country !== "IN") {
        return new NextResponse("Access restricted to India.", { status: 403 });
      }
      if (getBlockedCountries().has(country)) {
        return new NextResponse("Access restricted.", { status: 403 });
      }
    }
  }

  // 5. Per-IP rate limiting
  if (!isVerifiedBot) {
    const ip = getClientIp(request);
    const isApi = pathname.startsWith("/api/");
    if (isRateLimited(ip, isApi)) {
      return new NextResponse("Too Many Requests", {
        status: 429,
        headers: { "Retry-After": "60" },
      });
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|avif|ico|woff2?|css|js|map)$).*)",
  ],
};
