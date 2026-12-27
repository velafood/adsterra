// Deterministic fixture generator for fixture mode and tests.
// Run: node scripts/gen-fixtures.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const OUT_DIR = path.resolve("fixtures");
const DATES = [
  "2026-12-20",
  "2026-12-21",
  "2026-12-22",
  "2026-12-23",
  "2026-12-24",
  "2026-12-25",
  "2026-12-26",
];
// Last day drops sharply on purpose so the daily report demo shows an anomaly.
const DAY_FACTORS = [1.0, 1.05, 0.96, 1.08, 1.14, 1.1, 0.55];
const COUNTRY_CPM_MULT = { US: 1.35, GB: 1.15, DE: 0.95, ID: 0.45 };

const DOMAINS = [
  { id: 11104450, title: "example-tech.com" },
  { id: 11561045, title: "example-life.com" },
];

const PLACEMENTS = [
  {
    id: 34895644,
    domain_id: 11104450,
    title: "Popunder_1",
    alias: "Popunder_1",
    direct_url: "https://www.directurl.com/p67vbgm2?key=e2ptum41vg83gkg92r9g",
    baseImp: 4200,
    baseCpm: 1.4,
    ctr: 0,
    countries: [["US", 0.5], ["GB", 0.3], ["DE", 0.2]],
  },
  {
    id: 34845646,
    domain_id: 11104450,
    title: "SocialBar_1",
    alias: "SocialBar_1",
    baseImp: 2600,
    baseCpm: 0.9,
    ctr: 0.012,
    countries: [["US", 0.6], ["GB", 0.4]],
  },
  {
    id: 34854561,
    domain_id: 11104450,
    title: "NativeBanner_1",
    alias: "NativeBanner_1",
    baseImp: 1800,
    baseCpm: 0.7,
    ctr: 0.009,
    countries: [["US", 0.55], ["DE", 0.45]],
  },
  {
    id: 34899999,
    domain_id: 11561045,
    title: "Popunder_2",
    alias: "Popunder_2",
    direct_url: "https://www.directurl.com/x91kfa2c?key=8ab12c3d4e5f6a7b8c9d0e1f2a3b4c5d",
    baseImp: 3100,
    baseCpm: 1.6,
    ctr: 0,
    countries: [["US", 0.5], ["ID", 0.5]],
  },
  {
    id: 34900001,
    domain_id: 11561045,
    title: "Banner_300x250",
    alias: "Banner_300x250",
    baseImp: 2000,
    baseCpm: 0.8,
    ctr: 0.004,
    countries: [["US", 0.7], ["GB", 0.3]],
  },
];

const round3 = (n) => Math.round(n * 1000) / 1000;
const round2 = (n) => Math.round(n * 100) / 100;

function metrics(impressions, clicks, revenue) {
  return {
    impression: impressions,
    clicks,
    ctr: impressions > 0 ? round3((clicks / impressions) * 100) : 0,
    cpm: impressions > 0 ? round3((revenue / impressions) * 1000) : 0,
    revenue: round3(revenue),
  };
}

function buildRawRows() {
  const rows = [];
  DATES.forEach((date, dayIndex) => {
    const dayFactor = DAY_FACTORS[dayIndex];
    for (const p of PLACEMENTS) {
      for (const [country, share] of p.countries) {
        const imp = Math.round(p.baseImp * dayFactor * share);
        const clicks = p.ctr > 0 ? Math.round(imp * p.ctr) : 0;
        const cpm = p.baseCpm * COUNTRY_CPM_MULT[country];
        const revenue = round3((imp * cpm) / 1000);
        rows.push({
          date,
          placement: p.id,
          country,
          ...metrics(imp, clicks, revenue),
        });
      }
    }
  });
  return rows;
}

function aggregate(rows, keyFn, extra) {
  const map = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    const acc = map.get(key) ?? { impressions: 0, clicks: 0, revenue: 0, sample: row };
    acc.impressions += row.impression;
    acc.clicks += row.clicks;
    acc.revenue += row.revenue;
    map.set(key, acc);
  }
  return [...map.values()].map((acc) => ({
    ...extra(acc.sample),
    ...metrics(acc.impressions, acc.clicks, round3(acc.revenue)),
  }));
}

function buildStatsFixtures() {
  const raw = buildRawRows();
  const meta = {
    dbLastUpdateTime: "2026-12-27 05:00:00",
    dbDateTime: "2026-12-27 05:00:05",
  };

  const byDate = aggregate(
    raw,
    (r) => r.date,
    (r) => ({ date: r.date }),
  ).sort((a, b) => a.date.localeCompare(b.date));

  const byDatePlacement = aggregate(
    raw,
    (r) => `${r.date}|${r.placement}`,
    (r) => ({ date: r.date, placement: r.placement }),
  ).sort((a, b) => a.date.localeCompare(b.date) || a.placement - b.placement);

  const byDatePlacementCountry = [...raw].sort(
    (a, b) =>
      a.date.localeCompare(b.date) || a.placement - b.placement || a.country.localeCompare(b.country),
  );

  // Split every row across two placement_sub_id values (article 65% / sidebar 35%).
  const subRows = [];
  for (const row of raw) {
    for (const [subId, share] of [["article", 0.65], ["sidebar", 0.35]]) {
      const imp = Math.round(row.impression * share);
      const clicks = Math.round(row.clicks * share);
      const revenue = round3(row.revenue * share);
      subRows.push({
        date: row.date,
        placement: row.placement,
        placement_sub_id: subId,
        ...metrics(imp, clicks, revenue),
      });
    }
  }
  const bySubId = aggregate(
    subRows,
    (r) => `${r.date}|${r.placement}|${r.placement_sub_id}`,
    (r) => ({ date: r.date, placement: r.placement, placement_sub_id: r.placement_sub_id }),
  ).sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.placement - b.placement ||
      a.placement_sub_id.localeCompare(b.placement_sub_id),
  );

  const withMeta = (items) => ({
    items,
    itemCount: items.length,
    ...meta,
  });
  return {
    "stats-date.json": withMeta(byDate),
    "stats-date-placement.json": withMeta(byDatePlacement),
    "stats-date-placement-country.json": withMeta(byDatePlacementCountry),
    "stats-subid.json": withMeta(bySubId),
  };
}

function writeJson(name, data) {
  writeFileSync(path.join(OUT_DIR, name), `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

mkdirSync(OUT_DIR, { recursive: true });

writeJson("domains.json", { items: DOMAINS, itemCount: DOMAINS.length });
writeJson("placements.json", {
  items: PLACEMENTS.map((p) => ({
    id: p.id,
    domain_id: p.domain_id,
    title: p.title,
    alias: p.alias,
    ...(p.direct_url ? { direct_url: p.direct_url } : {}),
  })),
  itemCount: PLACEMENTS.length,
});
for (const domain of DOMAINS) {
  const items = PLACEMENTS.filter((p) => p.domain_id === domain.id).map((p) => ({
    id: p.id,
    title: p.title,
    alias: p.alias,
    ...(p.direct_url ? { direct_url: p.direct_url } : {}),
  }));
  writeJson(`domain-${domain.id}-placements.json`, { items, itemCount: items.length });
}
writeJson("smart-links.json", {
  data: {
    items: [
      {
        id: 16440365,
        title: "SmartLink_1",
        alias: "SmartLink_1",
        url: "https://supersedeaccolade.com/kjy47cw85c?key=7be36078e646f6ba3f3be61054973b46",
        traffic_type: "Mainstream",
        status: "Active",
      },
      {
        id: 16440366,
        title: "SmartLink_2",
        alias: "SmartLink_2",
        url: "https://illustriousmarketing.net/x1y2z3a4b5?key=1f2e3d4c5b6a798897a6b5c4d3e2f1a0",
        traffic_type: "Adult",
        status: "Inactive",
      },
    ],
  },
});
for (const [name, data] of Object.entries(buildStatsFixtures())) writeJson(name, data);

console.log(`Fixtures written to ${OUT_DIR}`);
