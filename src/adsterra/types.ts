import { z } from "zod";

export const FORMATS = ["json", "xml", "csv"] as const;
export type ResponseFormat = (typeof FORMATS)[number];

export const GROUP_BY_VALUES = [
  "date",
  "domain",
  "placement",
  "country",
  "placement_sub_id",
] as const;
export type GroupBy = (typeof GROUP_BY_VALUES)[number];

/** One of json, xml, csv. Typed client methods use JSON. */
export const domainSchema = z.object({
  id: z.number().int(),
  title: z.string(),
});

export const domainsResponseSchema = z.object({
  items: z.array(domainSchema),
  itemCount: z.number().int().optional(),
});

const placementBase = {
  id: z.number().int(),
  title: z.string(),
  alias: z.string().nullish(),
  direct_url: z.string().nullish(),
};

/** Placement as returned by GET /domain/{domain_id}/placements.json (no domain_id field). */
export const domainPlacementSchema = z.looseObject(placementBase);

/** Placement as returned by GET /placements.json. */
export const placementSchema = z.looseObject({
  ...placementBase,
  domain_id: z.number().int(),
});

export const domainPlacementsResponseSchema = z.object({
  items: z.array(domainPlacementSchema),
  itemCount: z.number().int().optional(),
});

export const placementsResponseSchema = z.object({
  items: z.array(placementSchema),
  itemCount: z.number().int().optional(),
});

export const smartLinkSchema = z.looseObject({
  id: z.number().int(),
  title: z.string(),
  alias: z.string().nullish(),
  url: z.string(),
  traffic_type: z.string().nullish(),
  status: z.string().nullish(),
});

/**
 * The SmartLinks endpoint wraps items in `data.items` (unlike every other endpoint),
 * so it is normalized to a plain array in the client.
 */
export const smartLinksResponseSchema = z.object({
  data: z.object({
    items: z.array(smartLinkSchema),
  }),
});

export const statsItemSchema = z.looseObject({
  date: z.string().optional(),
  domain: z.union([z.number(), z.string()]).optional(),
  placement: z.union([z.number(), z.string()]).optional(),
  country: z.string().optional(),
  placement_sub_id: z.string().optional(),
  impression: z.number(),
  clicks: z.number(),
  ctr: z.number(),
  cpm: z.number(),
  revenue: z.number(),
});

export const statsResponseSchema = z.object({
  items: z.array(statsItemSchema),
  itemCount: z.number().int().optional(),
  dbLastUpdateTime: z.string().optional(),
  dbDateTime: z.string().optional(),
});

export const apiErrorBodySchema = z.object({
  code: z.number().optional(),
  message: z.string().optional(),
  data: z.unknown().optional(),
});

export type Domain = z.infer<typeof domainSchema>;
export type DomainPlacement = z.infer<typeof domainPlacementSchema>;
export type Placement = z.infer<typeof placementSchema>;
export type SmartLink = z.infer<typeof smartLinkSchema>;
export type StatsItem = z.infer<typeof statsItemSchema>;
export type StatsResponse = z.infer<typeof statsResponseSchema>;

export interface StatsParams {
  /** YYYY-MM-DD, inclusive, must be >= 2016-12-17. */
  startDate: string;
  /** YYYY-MM-DD, inclusive, start <= finish, range <= 366 days. */
  finishDate: string;
  /** 1-3 unique dimensions. */
  groupBy: GroupBy[];
  /** Domain id filter. */
  domain?: number;
  /** Up to 499 placement ids. `placement` and `placementIds` cannot be combined. */
  placementIds?: number[];
  /** Two-letter ISO country code. */
  country?: string;
  /** Deprecated by Adsterra; use placementIds instead. */
  placement?: number;
}

export interface SmartLinksParams {
  /** 3 = Active, 4 = Inactive */
  status?: 3 | 4;
  /** 1 = Mainstream, 2 = Adult */
  trafficType?: 1 | 2;
}
