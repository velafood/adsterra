import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const DEFAULT_STEP_SECONDS = 30;
const DEFAULT_DIGITS = 6;

function encodeBase32(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function normalizeTotpSecret(secret: string): string {
  return secret.toUpperCase().replace(/[\s=-]+/g, "");
}

export function decodeBase32(secret: string): Buffer {
  const normalized = normalizeTotpSecret(secret);
  if (!/^[A-Z2-7]+$/.test(normalized)) {
    throw new Error("Secret TOTP bukan Base32 yang valid");
  }
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error("Secret TOTP bukan Base32 yang valid");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function isValidTotpSecret(secret: string): boolean {
  try {
    return decodeBase32(secret).length >= 10;
  } catch {
    return false;
  }
}

export function generateTotpSecret(bytes = 20): string {
  return encodeBase32(randomBytes(bytes));
}

export function generateTotpCode(
  secret: string,
  nowMs: number = Date.now(),
  opts: { stepSeconds?: number; digits?: number } = {},
): string {
  const stepSeconds = opts.stepSeconds ?? DEFAULT_STEP_SECONDS;
  const digits = opts.digits ?? DEFAULT_DIGITS;
  const counter = Math.floor(nowMs / 1000 / stepSeconds);
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", decodeBase32(secret)).update(counterBuffer).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  const code = binary % 10 ** digits;
  return String(code).padStart(digits, "0");
}

export function verifyTotpCode(
  secret: string,
  code: string,
  nowMs: number = Date.now(),
  opts: { stepSeconds?: number; window?: number } = {},
): boolean {
  const cleaned = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(cleaned)) return false;
  const stepSeconds = opts.stepSeconds ?? DEFAULT_STEP_SECONDS;
  const window = opts.window ?? 1;
  for (let offset = -window; offset <= window; offset += 1) {
    const candidate = generateTotpCode(secret, nowMs + offset * stepSeconds * 1000, {
      stepSeconds,
      digits: 6,
    });
    const left = Buffer.from(candidate);
    const right = Buffer.from(cleaned);
    if (left.length === right.length && timingSafeEqual(left, right)) return true;
  }
  return false;
}

export function buildTotpUri(opts: {
  secret: string;
  username: string;
  issuer?: string;
}): string {
  const issuer = opts.issuer ?? "Adsterra Dashboard";
  const normalized = normalizeTotpSecret(opts.secret);
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(opts.username)}`;
  const params = new URLSearchParams({
    secret: normalized,
    issuer,
    algorithm: "SHA1",
    digits: String(DEFAULT_DIGITS),
    period: String(DEFAULT_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
