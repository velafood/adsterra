import { describe, expect, it } from "vitest";
import {
  rewriteDashboardLinks,
  stripDashboardForms,
} from "../scripts/export-dashboard-pages.js";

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
      '<a href="/readiness">readiness</a>',
      '<a href="/deployments">deployments</a>',
      '<a href="/alerts">alerts</a>',
      '<a href="/changes">changes</a>',
      '<a href="/status">status</a>',
      '<a href="/api-log">api log</a>',
      '<a href="/api-log?errors=1">api errors</a>',
      '<a href="/placements/34895644">placement</a>',
      '<a href="/placements/34895644?days=7">placement 7</a>',
      '<a href="https://example.com/ext">external</a>',
    ].join("\n");
    const out = rewriteDashboardLinks(html, "/adsterra/");
    expect(out).toContain('href="/adsterra/"');
    expect(out).toContain('href="/adsterra/sites/"');
    expect(out).toContain('href="/adsterra/readiness/"');
    expect(out).toContain('href="/adsterra/deployments/"');
    expect(out).toContain('href="/adsterra/alerts/"');
    expect(out).toContain('href="/adsterra/changes/"');
    expect(out).toContain('href="/adsterra/status/"');
    expect(out).toContain('href="/adsterra/api-log/"');
    expect(out).toContain('href="/adsterra/api-log/errors/"');
    expect(out).toContain('href="/adsterra/sites/example-tech.com/"');
    expect(out).toContain('href="/adsterra/placements/34895644/"');
    expect(out).toContain('href="/adsterra/placements/34895644/days/7/"');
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

  it("strips GET range forms and CSV export controls from static snapshots", () => {
    const html =
      '<div>before</div><form class="range-form" method="get" action="/sites"><input name="start"></form><div class="small csv-export">Export CSV: <a href="/export.csv?dataset=daily">Harian</a></div><div class="small table-controls">Urut: <a href="/?sort=cpm">CPM</a></div><div>after</div>';
    const out = stripDashboardForms(html);
    expect(out).toContain("before");
    expect(out).toContain("after");
    expect(out).not.toContain("<form");
    expect(out).not.toContain("csv-export");
    expect(out).not.toContain("table-controls");
  });
});
