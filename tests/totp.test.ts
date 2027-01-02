import { describe, expect, it } from "vitest";
import {
  buildTotpUri,
  decodeBase32,
  generateTotpCode,
  generateTotpSecret,
  isValidTotpSecret,
  normalizeTotpSecret,
  verifyTotpCode,
} from "../src/auth/totp.js";

describe("TOTP Google Authenticator helpers", () => {
  it("matches the RFC 6238 SHA1 6-digit vector at T=59s", () => {
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    expect(generateTotpCode(secret, 59_000)).toBe("287082");
    expect(verifyTotpCode(secret, "287082", 59_000)).toBe(true);
    expect(verifyTotpCode(secret, "287082", 59_000 + 30_000)).toBe(true); // window -1
    expect(verifyTotpCode(secret, "287082", 59_000 + 120_000)).toBe(false);
    expect(verifyTotpCode(secret, "abc123", 59_000)).toBe(false);
  });

  it("generates and validates Base32 secrets and normalizes formatting", () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]+$/);
    expect(isValidTotpSecret(secret)).toBe(true);
    expect(normalizeTotpSecret(` ${secret.slice(0, 4).toLowerCase()} - ${secret.slice(4)} `)).toBe(
      secret,
    );
    expect(decodeBase32(secret).length).toBeGreaterThanOrEqual(20);
    expect(isValidTotpSecret("not-base32!")).toBe(false);
    expect(isValidTotpSecret("ABC")).toBe(false);
  });

  it("builds an otpauth URI compatible with Google Authenticator", () => {
    const uri = buildTotpUri({
      secret: "JBSWY3DPEHPK3PXP",
      username: "owner",
      issuer: "Adsterra Dashboard",
    });
    expect(uri).toContain("otpauth://totp/Adsterra%20Dashboard:owner?");
    expect(uri).toContain("secret=JBSWY3DPEHPK3PXP");
    expect(uri).toContain("issuer=Adsterra+Dashboard");
    expect(uri).toContain("algorithm=SHA1");
    expect(uri).toContain("digits=6");
    expect(uri).toContain("period=30");
  });
});
