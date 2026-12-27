import type { PortfolioReport } from "./portfolio.js";

export type ExportDataset = "sites" | "placements" | "countries" | "subids" | "daily";

export const EXPORT_DATASETS: readonly ExportDataset[] = [
  "sites",
  "placements",
  "countries",
  "subids",
  "daily",
];

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  const text = String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

/** RFC 4180-style CSV serialization with a header row and trailing newline. */
export function toCsv(rows: Array<Record<string, unknown>>, columns: string[]): string {
  const lines = [
    columns.join(","),
    ...rows.map((row) => columns.map((column) => escapeCsvCell(row[column])).join(",")),
  ];
  return `${lines.join("\n")}\n`;
}

export function portfolioDataset(
  report: PortfolioReport,
  dataset: ExportDataset,
): { columns: string[]; rows: Array<Record<string, unknown>> } {
  switch (dataset) {
    case "sites":
      return {
        columns: [
          "domainId",
          "domain",
          "siteStatus",
          "impressions",
          "clicks",
          "ctr",
          "cpm",
          "revenue",
          "revenueChangePct",
          "impressionsChangePct",
        ],
        rows: report.sites.map((site) => ({ ...site })),
      };
    case "placements":
      return {
        columns: [
          "placementId",
          "placementTitle",
          "domain",
          "slot",
          "impressions",
          "clicks",
          "ctr",
          "cpm",
          "revenue",
          "revenueChangePct",
        ],
        rows: report.placements.map((placement) => ({
          placementId: placement.placementId,
          placementTitle: placement.placementTitle,
          domain: placement.domain,
          slot: placement.slot ?? "",
          impressions: placement.impressions,
          clicks: placement.clicks,
          ctr: placement.ctr,
          cpm: placement.cpm,
          revenue: placement.revenue,
          revenueChangePct: placement.revenueChangePct,
        })),
      };
    case "countries":
      return {
        columns: [
          "country",
          "impressions",
          "clicks",
          "ctr",
          "cpm",
          "revenue",
          "impressionsSharePct",
          "revenueSharePct",
        ],
        rows: report.countries.map((country) => ({ ...country })),
      };
    case "subids":
      return {
        columns: [
          "subId",
          "placementId",
          "placementTitle",
          "domain",
          "impressions",
          "clicks",
          "ctr",
          "cpm",
          "revenue",
        ],
        rows: report.subIds.map((subId) => ({
          subId: subId.subId,
          placementId: subId.placementId,
          placementTitle: subId.placementTitle,
          domain: subId.domain,
          impressions: subId.impressions,
          clicks: subId.clicks,
          ctr: subId.ctr,
          cpm: subId.cpm,
          revenue: subId.revenue,
        })),
      };
    case "daily":
      return {
        columns: ["date", "impressions", "clicks", "ctr", "cpm", "revenue"],
        rows: report.daily.map((point) => ({ ...point })),
      };
  }
}

export function exportPortfolioCsv(report: PortfolioReport, dataset: ExportDataset): string {
  const { columns, rows } = portfolioDataset(report, dataset);
  return toCsv(rows, columns);
}
