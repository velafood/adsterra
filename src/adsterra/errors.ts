export class AdsterraConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdsterraConfigError";
  }
}

export class AdsterraApiError extends Error {
  readonly status: number;
  readonly code?: number;
  readonly details?: unknown;
  readonly url?: string;

  constructor(
    message: string,
    opts: { status: number; code?: number; details?: unknown; url?: string },
  ) {
    super(message);
    this.name = "AdsterraApiError";
    this.status = opts.status;
    this.code = opts.code;
    this.details = opts.details;
    this.url = opts.url;
  }
}

export class AdsterraResponseError extends Error {
  readonly url?: string;
  readonly details?: unknown;

  constructor(message: string, opts: { url?: string; details?: unknown } = {}) {
    super(message);
    this.name = "AdsterraResponseError";
    this.url = opts.url;
    this.details = opts.details;
  }
}
