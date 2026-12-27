import type { PortfolioReport, SubIdPerformance } from "./portfolio.js";

export type RecommendationPriority = "high" | "medium" | "low";
export type RecommendationCategory =
  | "country"
  | "placement"
  | "subid"
  | "site"
  | "tracking"
  | "traffic";

export interface Recommendation {
  /** Stable key, e.g. "low_cpm_country:ID". */
  id: string;
  priority: RecommendationPriority;
  category: RecommendationCategory;
  title: string;
  detail: string;
  entity?: string;
  metric?: number;
}

export interface RecommendationOptions {
  /** Country CPM below ratio × portfolio CPM triggers a low-CPM recommendation. Default 0.65. */
  cpmGapRatio?: number;
  /** Country CPM at or above ratio × portfolio CPM triggers a prioritization hint. Default 1.25. */
  highCpmRatio?: number;
  /** Minimum country impressions share (%) to be considered. Default 5. */
  minCountrySharePct?: number;
  /** Placement CPM below ratio × portfolio CPM triggers a recommendation. Default 0.75. */
  placementLowCpmRatio?: number;
  /** Minimum placement impressions share (%) to be considered. Default 5. */
  minPlacementSharePct?: number;
  /** Decline (%) vs previous period that triggers a decline recommendation. Default 30. */
  declinePct?: number;
  /** Placement CTR at or above ratio × portfolio CTR triggers a review hint. Default 3. */
  ctrSpikeRatio?: number;
  /** Minimum impressions before CTR is reviewed. Default 1000. */
  ctrMinImpressions?: number;
  /** Best sub-id CPM must be at least ratio × worst sub-id CPM. Default 1.3. */
  subIdShiftRatio?: number;
}

const DEFAULTS: Required<RecommendationOptions> = {
  cpmGapRatio: 0.65,
  highCpmRatio: 1.25,
  minCountrySharePct: 5,
  placementLowCpmRatio: 0.75,
  minPlacementSharePct: 5,
  declinePct: 30,
  ctrSpikeRatio: 3,
  ctrMinImpressions: 1000,
  subIdShiftRatio: 1.3,
};

/**
 * Rule-based optimization recommendations derived from a PortfolioReport:
 * country CPM gaps, low-CPM placements, site/placement declines, abnormal CTR,
 * sub-id traffic allocation, and missing sub-id tracking (SmartLink).
 */
export function buildRecommendations(
  report: PortfolioReport,
  options: RecommendationOptions = {},
): Recommendation[] {
  const cfg = { ...DEFAULTS, ...options };
  const recs: Recommendation[] = [];
  const { totals } = report;
  if (!report.hasData) return recs;

  const portfolioCpm = totals.cpm;
  const portfolioCtr = totals.ctr;

  // --- 1. Country CPM gaps --------------------------------------------------
  if (portfolioCpm > 0) {
    for (const country of report.countries) {
      if (country.impressions === 0 || country.impressionsSharePct < cfg.minCountrySharePct) continue;
      if (country.cpm < portfolioCpm * cfg.cpmGapRatio) {
        recs.push({
          id: `low_cpm_country:${country.country}`,
          priority: "medium",
          category: "country",
          entity: country.country,
          metric: country.cpm,
          title: `CPM ${country.country} rendah (${fmtUsd(country.cpm)} vs rata-rata ${fmtUsd(portfolioCpm)})`,
          detail: `GEO ${country.country} menyumbang ${country.impressionsSharePct.toFixed(1)}% impressions dengan CPM ${((country.cpm / portfolioCpm) * 100).toFixed(0)}% dari rata-rata portfolio. Pertimbangkan fokus konten untuk GEO ber-CPM lebih tinggi, atau uji format/SmartLink yang cocok; hindari menambah slot berlebihan di GEO ini.`,
        });
      } else if (country.cpm >= portfolioCpm * cfg.highCpmRatio) {
        recs.push({
          id: `high_cpm_country:${country.country}`,
          priority: "medium",
          category: "country",
          entity: country.country,
          metric: country.cpm,
          title: `Prioritaskan konten untuk ${country.country} (CPM ${fmtUsd(country.cpm)})`,
          detail: `CPM ${country.country} ${(country.cpm / portfolioCpm).toFixed(2)}× rata-rata portfolio dengan ${country.impressionsSharePct.toFixed(1)}% impressions. Lokalisasi/terjemahkan artikel relevan dan riset kata kunci untuk pembaca ${country.country}.`,
        });
      }
    }
  }

  // --- 2. Placements with low CPM ------------------------------------------
  if (portfolioCpm > 0 && report.placements.length >= 2 && totals.impressions > 0) {
    for (const placement of report.placements) {
      const sharePct = (placement.impressions / totals.impressions) * 100;
      if (placement.impressions === 0 || sharePct < cfg.minPlacementSharePct) continue;
      if (placement.cpm < portfolioCpm * cfg.placementLowCpmRatio) {
        const slot = placement.slot ? `, slot ${placement.slot}` : "";
        recs.push({
          id: `placement_low_cpm:${placement.placementId}`,
          priority: "medium",
          category: "placement",
          entity: String(placement.placementId),
          metric: placement.cpm,
          title: `CPM placement ${placement.placementTitle} di bawah rata-rata (${fmtUsd(placement.cpm)})`,
          detail: `Placement ${placement.placementTitle} (${placement.domain}${slot}) menerima ${sharePct.toFixed(1)}% impressions dengan CPM ${fmtUsd(placement.cpm)} vs portfolio ${fmtUsd(portfolioCpm)}. Evaluasi format/posisi slot atau bandingkan dengan placement ber-CPM lebih tinggi di domain yang sama.`,
        });
      }
    }
  }

  // --- 3. Declines vs previous period --------------------------------------
  for (const site of report.sites) {
    if (site.revenueChangePct !== null && site.revenueChangePct <= -cfg.declinePct) {
      recs.push({
        id: `site_decline:${site.domain}`,
        priority: "high",
        category: "site",
        entity: site.domain,
        metric: site.revenueChangePct,
        title: `Revenue ${site.domain} turun ${Math.abs(site.revenueChangePct).toFixed(1)}%`,
        detail: `Dibanding periode sebelumnya (${report.previousPeriod.startDate}..${report.previousPeriod.endDate}), revenue ${site.domain} turun ke ${fmtUsd(site.revenue)}. Cek impressions, placement tanpa traffic, hasil deployment (site verify), atau faktor musiman.`,
      });
    }
  }
  for (const placement of report.placements) {
    if (placement.revenueChangePct !== null && placement.revenueChangePct <= -cfg.declinePct) {
      recs.push({
        id: `placement_decline:${placement.placementId}`,
        priority: "medium",
        category: "placement",
        entity: String(placement.placementId),
        metric: placement.revenueChangePct,
        title: `Revenue placement ${placement.placementTitle} turun ${Math.abs(placement.revenueChangePct).toFixed(1)}%`,
        detail: `Placement ${placement.placementTitle} (${placement.domain}) turun dibanding periode sebelumnya. Periksa apakah snippet masih terpasang (site verify), posisi slot, atau perubahan traffic.`,
      });
    }
  }

  // --- 4. Abnormal CTR review ----------------------------------------------
  if (portfolioCtr > 0) {
    for (const placement of report.placements) {
      if (placement.impressions < cfg.ctrMinImpressions) continue;
      if (placement.ctr >= portfolioCtr * cfg.ctrSpikeRatio) {
        recs.push({
          id: `ctr_review:${placement.placementId}`,
          priority: "high",
          category: "traffic",
          entity: String(placement.placementId),
          metric: placement.ctr,
          title: `CTR ${placement.placementTitle} tidak wajar (${placement.ctr.toFixed(2)}%)`,
          detail: `CTR placement ${placement.placementTitle} (${placement.domain}) ${(placement.ctr / portfolioCtr).toFixed(1)}× rata-rata portfolio ${portfolioCtr.toFixed(2)}%. Periksa penempatan iklan (jangan menutupi konten/memakai iframe) dan kualitas traffic untuk menghindari flag invalid traffic.`,
        });
      }
    }
  }

  // --- 5. Sub-id traffic allocation ----------------------------------------
  const byPlacement = new Map<number, SubIdPerformance[]>();
  for (const sub of report.subIds) {
    const list = byPlacement.get(sub.placementId) ?? [];
    list.push(sub);
    byPlacement.set(sub.placementId, list);
  }
  for (const [placementId, items] of byPlacement) {
    if (items.length < 2) continue;
    const eligible = items.filter((item) => item.impressions >= 100 && item.cpm > 0);
    if (eligible.length < 2) continue;
    const best = [...eligible].sort((a, b) => b.cpm - a.cpm || a.subId.localeCompare(b.subId))[0]!;
    const worst = [...eligible].sort((a, b) => a.cpm - b.cpm || a.subId.localeCompare(b.subId))[0]!;
    if (best.subId === worst.subId) continue;
    if (best.cpm >= worst.cpm * cfg.subIdShiftRatio) {
      recs.push({
        id: `subid_optimize:${placementId}`,
        priority: "medium",
        category: "subid",
        entity: String(placementId),
        metric: best.cpm,
        title: `Arahkan traffic ke placement_sub_id "${best.subId}" (${best.placementTitle})`,
        detail: `Pada placement ${best.placementTitle} (${best.domain}), sub-id "${best.subId}" CPM ${fmtUsd(best.cpm)} vs "${worst.subId}" ${fmtUsd(worst.cpm)} (${(best.cpm / worst.cpm).toFixed(2)}×). Pindahkan sebagian traffic ke sub-id terbaik atau jadikan acuan strategi konten/SmartLink.`,
      });
    }
  }

  // --- 6. Tracking / SmartLink opportunity ---------------------------------
  if (report.subIds.length === 0 && report.placements.length > 0) {
    recs.push({
      id: "tracking_subid_missing",
      priority: "low",
      category: "tracking",
      title: "Belum ada data placement_sub_id",
      detail: "Tambahkan parameter placement_sub_id pada URL SmartLink/traffic source dan jalankan `sync subids` agar performa per sub-id (artikel, sidebar, kampanye) bisa dianalisis dan dibandingkan dengan direct placement.",
    });
  }

  const order: Record<RecommendationPriority, number> = { high: 0, medium: 1, low: 2 };
  return recs.sort((a, b) => order[a.priority] - order[b.priority] || a.id.localeCompare(b.id));
}

function fmtUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}
