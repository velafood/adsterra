import type { SiteValidationIssue } from "./config.js";

export class SiteConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SiteConfigError";
  }
}

export class SiteValidationError extends Error {
  readonly issues: SiteValidationIssue[];
  constructor(message: string, issues: SiteValidationIssue[]) {
    super(message);
    this.name = "SiteValidationError";
    this.issues = issues;
  }
}

export class SiteBuildError extends Error {
  readonly issues: SiteValidationIssue[];
  constructor(message: string, issues: SiteValidationIssue[]) {
    super(message);
    this.name = "SiteBuildError";
    this.issues = issues;
  }
}

export class SiteVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SiteVerificationError";
  }
}
