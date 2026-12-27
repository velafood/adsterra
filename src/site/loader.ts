/** Loader abstraction used by deployment verification (Playwright in production, fake in tests). */

export interface LoadedSlot {
  slot: string;
  placementId: number;
}

export interface LoadedPage {
  url: string;
  finalUrl: string;
  status: number | null;
  slots: LoadedSlot[];
  consoleErrors: string[];
  failedRequests: string[];
}

export interface PageLoader {
  load(url: string): Promise<LoadedPage>;
  close(): Promise<void>;
}
