import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FUNCTIONS_BASE } from "./helpers";

/**
 * Security headers (docs/security.md §Headers) — what an external scan
 * (Google's CASA assessment for the Gmail scope) checks first. The API
 * sets its own (helpers/securityHeaders.ts); the SPA's come from Hosting
 * (firebase/firebase.json), which no emulator here serves, so those are
 * checked as config: the policy and the page it guards must agree.
 */

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

describe("API security headers", () => {
  it("every answer is unframeable, unsniffable and uncached", async () => {
    for (const path of ["/api/health", "/api/me"]) {
      const res = await fetch(`${FUNCTIONS_BASE}${path}`);
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("strict-transport-security")).toContain("max-age=");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("a CORS preflight carries them too", async () => {
    const res = await fetch(`${FUNCTIONS_BASE}/api/health`, {
      method: "OPTIONS",
      headers: { Origin: "https://app.teremu.com", "Access-Control-Request-Method": "GET" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("Hosting security headers (firebase.json)", () => {
  const hosting = JSON.parse(read("../../firebase.json")).hosting as {
    headers: { source: string; headers: { key: string; value: string }[] }[];
  };
  const all = new Map(
    (hosting.headers.find((h) => h.source === "**")?.headers ?? []).map((h) => [h.key.toLowerCase(), h.value]),
  );
  const csp = new Map(
    (all.get("content-security-policy") ?? "")
      .split(";")
      .map((d) => d.trim().split(/\s+/))
      .filter((d) => d[0])
      .map(([name, ...values]) => [name, values]),
  );

  it("sets the baseline on every path", () => {
    for (const key of ["x-frame-options", "x-content-type-options", "referrer-policy", "strict-transport-security", "permissions-policy"]) {
      expect(all.get(key), key).toBeTruthy();
    }
    expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
    expect(csp.get("object-src")).toEqual(["'none'"]);
  });

  it("allows no inline or eval'd script, so index.html may not inline one", () => {
    expect(csp.get("script-src")).not.toContain("'unsafe-inline'");
    expect(csp.get("script-src")).not.toContain("'unsafe-eval'");
    const inline = read("../../../app/index.html").match(/<script(?![^>]*\bsrc=)[^>]*>/g);
    expect(inline).toBeNull();
  });

  it("lets Google Places photos and review avatars load, GA4's pixel fallback, and nothing else remote", () => {
    // photoUri and authorAttributions.photoUri are served from *.googleusercontent.com
    // (docs/restaurant-listing.md: no proxy, the browser loads them directly).
    // GA4 (lib/analytics.ts) may send hits as image requests: Google's
    // documented CSP for it lists these two hosts in img-src.
    expect(csp.get("img-src")).toEqual([
      "'self'",
      "data:",
      "blob:",
      "https://*.googleusercontent.com",
      "https://*.google-analytics.com",
      "https://*.googletagmanager.com",
    ]);
  });

  it("never answers a missing chunk with index.html — at the root or under a route", () => {
    // A stale page (or one built with a relative base) asks for a chunk
    // that no longer exists, or for /triage/assets/… on a nested route:
    // index.html as text/html refuses the module and leaves a white page.
    // Those must 404 (bc9f18b), so the SPA rewrite excludes every assets
    // folder, and the web build is root-absolute (app/vite.config.ts).
    const rewrites = (JSON.parse(read("../../firebase.json")).hosting as { rewrites: { source: string; destination?: string }[] }).rewrites;
    expect(rewrites.filter((r) => r.destination === "/index.html").map((r) => r.source)).toEqual(["!**/assets/**"]);
    const vite = read("../../../app/vite.config.ts");
    expect(vite).toMatch(/base: process\.env\.CAPACITOR_BUILD \? '\.\/' : '\/'/);
    // Public files in index.html are root-absolute (Vite adds the base).
    const html = read("../../../app/index.html");
    expect(html.match(/(?:href|src)="\.\//g)).toBeNull();
  });

  it("lets the app reach its production API", () => {
    const api = read("../../../app/src/lib/api.ts").match(/'(https:\/\/[^'/]+)\/api'/)?.[1];
    expect(api).toBeTruthy();
    expect(csp.get("connect-src")).toContain(api);
  });
});
