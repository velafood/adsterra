import { describe, expect, it } from "vitest";
import { rewriteDashboardLinks } from "../scripts/export-dashboard-pages.js";

describe("scripts/export-dashboard-pages.ts link rewriting", () => {
  it("rewrites root-relative dashboard links for a GitHub Pages project base path", () => {
    const html = [
      '<a href="/">brand</a>',
      '<a href="/sites">sites</a>',
      '<a href="/deployments">deployments</a>',
      '<a href="/sites/example-tech.com">detail</a>',
      '<a href="/?days=7">7</a>',
      '<a href="/?days=14">14</a>',
      '<a href="/sites?days=30">sites 30</a>',
      '<a href="/sites/example-tech.com?days=90">detail 90</a>',
      '<a href="https://example.com/ext">external</a>',
    ].join("\n");
    const out = rewriteDashboardLinks(html, "/adsterra/");
    expect(out).toContain('href="/adsterra/"');
    expect(out).toContain('href="/adsterra/sites/"');
    expect(out).toContain('href="/adsterra/deployments/"');
    expect(out).toContain('href="/adsterra/sites/example-tech.com/"');
    expect(out).toContain('href="/adsterra/days/7/"');
    expect(out).toContain('href="/adsterra/sites/days/30/"');
    expect(out).toContain('href="/adsterra/sites/example-tech.com/days/90/"');
    // days=14 maps to the canonical page path without /days/14/.
    expect(out).not.toContain("/days/14/");
    expect(out).toContain('href="https://example.com/ext"');
  });

  it("supports an empty/root base path for local static hosting", () => {
    const html = '<a href="/">x</a><a href="/sites">y</a><a href="/?days=7">z</a>';
    const out = rewriteDashboardLinks(html, "/");
    expect(out).toContain('href="/"');
    expect(out).toContain('href="/sites/"');
    expect(out).toContain('href="/days/7/"');
  });
});
