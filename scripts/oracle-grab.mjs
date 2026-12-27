#!/usr/bin/env node
// Oracle Always Free VM.Standard.A1.Flex capacity grabber (Batam / home region).
//
// Calls the OCI REST API directly with Node built-ins (fetch + RSA-SHA256 request
// signing) — no OCI CLI / Python dependency, no hidden SDK retries. One run does
// one pass over shape candidates x availability domains x fault domains and exits.
// Designed for GitHub Actions (.github/workflows/oracle-grab.yml), also runnable
// locally: `node scripts/oracle-grab.mjs`.
//
// Required env:
//   OCI_USER_OCID, OCI_FINGERPRINT, OCI_TENANCY_OCID, OCI_REGION,
//   OCI_CLI_PRIVATE_KEY (PEM content) or OCI_PRIVATE_KEY_PATH (default ~/.oci/oci_api_key.pem),
//   OCI_SUBNET_ID, OCI_SSH_PUBLIC_KEY
// Optional env:
//   OCI_COMPARTMENT_ID (default OCI_TENANCY_OCID), OCI_IMAGE_ID (auto-discovered),
//   OCI_SHAPE (default VM.Standard.A1.Flex), OCI_SHAPE_CONFIGS (default "1:6,2:12"),
//   OCI_DISPLAY_PREFIX (default adsterra-a1), OCI_BOOT_VOLUME_GB (default 50),
//   OCI_TRY_FAULT_DOMAINS (default 1), OCI_FAULT_DOMAINS (comma list override),
//   OCI_ATTEMPTS_PER_RUN (default 1; launch attempts per run — keep 1 to avoid tenant 429),
//   OCI_CANDIDATE_START (default GITHUB_RUN_NUMBER / time-based rotation),
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, OCI_API_BASE, OCI_IDENTITY_BASE (tests/mirrors)

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function buildSignedHeaders({
  method,
  url,
  body,
  tenancyId,
  userId,
  fingerprint,
  privateKeyPem,
  now = new Date(),
}) {
  const target = new URL(url);
  const date = now.toUTCString();
  const headers = { date, host: target.host };
  const signingHeaders = ["date", "(request-target)", "host"];
  const lines = [
    `date: ${date}`,
    `(request-target): ${method.toLowerCase()} ${target.pathname}${target.search}`,
    `host: ${target.host}`,
  ];

  let bodyString;
  if (body !== undefined && method !== "GET" && method !== "HEAD") {
    bodyString = typeof body === "string" ? body : JSON.stringify(body);
    const sha = crypto.createHash("sha256").update(bodyString).digest("base64");
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(bodyString));
    headers["x-content-sha256"] = sha;
    signingHeaders.push("content-length", "content-type", "x-content-sha256");
    lines.push(
      `content-length: ${headers["content-length"]}`,
      `content-type: application/json`,
      `x-content-sha256: ${sha}`,
    );
  }

  const signature = crypto
    .createSign("RSA-SHA256")
    .update(lines.join("\n"))
    .sign(privateKeyPem, "base64");
  headers.authorization =
    `Signature version="1",keyId="${tenancyId}/${userId}/${fingerprint}",` +
    `algorithm="rsa-sha256",headers="${signingHeaders.join(" ")}",signature="${signature}"`;
  // `host` is signed but let fetch derive it from the URL (same value).
  return { headers, bodyString };
}

export function classifyOciError(status, body, rawText = "") {
  const code = typeof body?.code === "string" ? body.code : "";
  const message = typeof body?.message === "string" ? body.message : rawText;
  if (/out of host capacity|out of capacity|OutOfHostCapacity/i.test(`${code} ${message}`)) {
    return "capacity";
  }
  if (status === 429 || code === "TooManyRequests") return "ratelimit";
  if (status >= 500 && status !== 501) return "transient";
  if (/InternalError|InternalServerError|ServiceUnavailable|RequestTimeout/i.test(code)) {
    return "transient";
  }
  return "hard";
}

function squash(value, max = 320) {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function createOciClient({
  tenancyId,
  userId,
  fingerprint,
  privateKeyPem,
  region,
  apiBase,
  identityBase,
  fetchImpl = fetch,
  timeoutMs = 30000,
  now = () => new Date(),
}) {
  const api = (apiBase ?? `https://iaas.${region}.oraclecloud.com`).replace(/\/+$/, "");
  const identity = (identityBase ?? `https://identity.${region}.oraclecloud.com`).replace(/\/+$/, "");

  async function request(base, method, pathname, query, body) {
    const url = new URL(base + pathname);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }
    const { headers, bodyString } = buildSignedHeaders({
      method,
      url: url.toString(),
      body,
      tenancyId,
      userId,
      fingerprint,
      privateKeyPem,
      now: now(),
    });
    delete headers.host; // derived from URL by fetch (identical value)
    const res = await fetchImpl(url.toString(), {
      method,
      headers,
      body: bodyString,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, ok: res.ok, headers: res.headers, body: parsed, text };
  }

  async function getArray(base, pathname, query) {
    const res = await request(base, "GET", pathname, query);
    if (!res.ok) {
      const err = new Error(
        `OCI GET ${pathname} failed (HTTP ${res.status}): ${squash(res.body?.code ?? res.text, 200)} ${squash(res.body?.message ?? "", 200)}`,
      );
      err.status = res.status;
      err.body = res.body;
      err.text = res.text;
      throw err;
    }
    return Array.isArray(res.body) ? res.body : Array.isArray(res.body?.data) ? res.body.data : [];
  }

  return {
    async listAvailabilityDomains(compartmentId) {
      const rows = await getArray(identity, "/20160918/availabilityDomains", { compartmentId });
      return rows.map((row) => row.name).filter(Boolean);
    },
    async listFaultDomains(compartmentId, availabilityDomain) {
      const rows = await getArray(identity, "/20160918/faultDomains", {
        compartmentId,
        availabilityDomain,
      });
      return rows.map((row) => row.name).filter(Boolean);
    },
    async listInstances(compartmentId) {
      const instances = [];
      let page = undefined;
      for (let i = 0; i < 20; i += 1) {
        const res = await request(api, "GET", "/20160918/instances", {
          compartmentId,
          limit: 100,
          page,
        });
        if (!res.ok) {
          const err = new Error(
            `OCI list instances failed (HTTP ${res.status}): ${squash(res.body?.message ?? res.text, 200)}`,
          );
          err.status = res.status;
          err.body = res.body;
          throw err;
        }
        const rows = Array.isArray(res.body) ? res.body : Array.isArray(res.body?.data) ? res.body.data : [];
        instances.push(...rows);
        page = res.headers.get("opc-next-page") ?? undefined;
        if (!page) break;
      }
      return instances;
    },
    async listImages(compartmentId, shape) {
      return getArray(api, "/20160918/images", {
        compartmentId,
        operatingSystem: "Canonical Ubuntu",
        shape,
        sortBy: "TIMECREATED",
        sortOrder: "DESC",
        limit: 100,
      });
    },
    async launchInstance(payload) {
      return request(api, "POST", "/20160918/instances", undefined, payload);
    },
  };
}

function loadPrivateKey(env) {
  const inline = env.OCI_CLI_PRIVATE_KEY;
  if (inline && inline.trim() !== "") {
    return inline.replaceAll("\\n", "\n").trim() + "\n";
  }
  const keyPath =
    env.OCI_PRIVATE_KEY_PATH ?? path.join(os.homedir(), ".oci", "oci_api_key.pem");
  return readFileSync(keyPath, "utf8");
}

export async function runGrab(env = process.env, deps = {}) {
  const log = deps.log ?? ((line) => console.log(`${new Date().toISOString()} ${line}`));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  const required = [
    "OCI_USER_OCID",
    "OCI_FINGERPRINT",
    "OCI_TENANCY_OCID",
    "OCI_REGION",
    "OCI_SUBNET_ID",
    "OCI_SSH_PUBLIC_KEY",
  ];
  for (const key of required) {
    if (!env[key] || String(env[key]).trim() === "") {
      log(`ERROR: ${key} wajib diisi`);
      return 2;
    }
  }

  let privateKeyPem;
  try {
    privateKeyPem = loadPrivateKey(env);
  } catch (err) {
    log(`ERROR: gagal membaca private key OCI: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  const tenancyId = env.OCI_TENANCY_OCID;
  const compartmentId = env.OCI_COMPARTMENT_ID?.trim() || tenancyId;
  const shape = env.OCI_SHAPE?.trim() || "VM.Standard.A1.Flex";
  const shapeConfigsRaw = env.OCI_SHAPE_CONFIGS?.trim() || "1:6,2:12";
  const displayPrefix = env.OCI_DISPLAY_PREFIX?.trim() || "adsterra-a1";
  const bootVolumeGb = Number(env.OCI_BOOT_VOLUME_GB || "50");
  const tryFaultDomains = !/^(0|false|no)$/i.test(env.OCI_TRY_FAULT_DOMAINS ?? "1");
  const faultOverride = (env.OCI_FAULT_DOMAINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const telegramToken = env.TELEGRAM_BOT_TOKEN;
  const telegramChatId = env.TELEGRAM_CHAT_ID;

  const configs = shapeConfigsRaw.split(",").map((item) => {
    const [ocpus, mem] = item.split(":").map((part) => Number(part.trim()));
    if (!Number.isFinite(ocpus) || !Number.isFinite(mem) || ocpus <= 0 || mem <= 0) {
      throw new Error(`OCI_SHAPE_CONFIGS tidak valid: ${shapeConfigsRaw}`);
    }
    return { ocpus, mem };
  });
  if (!Number.isInteger(bootVolumeGb) || bootVolumeGb < 50) {
    throw new Error(`OCI_BOOT_VOLUME_GB tidak valid: ${env.OCI_BOOT_VOLUME_GB}`);
  }

  async function notify(text) {
    if (!telegramToken || !telegramChatId) return;
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: telegramChatId,
          text,
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) log("WARN: gagal mengirim notifikasi Telegram");
    } catch {
      log("WARN: gagal mengirim notifikasi Telegram");
    }
  }

  const client = createOciClient({
    tenancyId,
    userId: env.OCI_USER_OCID,
    fingerprint: env.OCI_FINGERPRINT,
    privateKeyPem,
    region: env.OCI_REGION,
    apiBase: env.OCI_API_BASE,
    identityBase: env.OCI_IDENTITY_BASE,
    fetchImpl,
  });

  // 1) Stop if an adsterra-a1* instance is already alive.
  let existing;
  try {
    const instances = await client.listInstances(compartmentId);
    existing = instances.filter((inst) => {
      const name = inst.displayName ?? inst["display-name"] ?? "";
      const state = inst.lifecycleState ?? inst["lifecycle-state"] ?? "";
      return String(name).startsWith(displayPrefix) && !/^(TERMINATED|TERMINATING)$/i.test(state);
    });
  } catch (err) {
    const detail = squash(err instanceof Error ? err.message : String(err));
    log(`HARD ERROR: ${detail}`);
    await notify(`❌ Oracle grabber error: ${detail}`);
    return 2;
  }
  if (existing.length > 0) {
    for (const inst of existing) {
      const id = inst.id ?? "?";
      const name = inst.displayName ?? inst["display-name"] ?? "?";
      const state = inst.lifecycleState ?? inst["lifecycle-state"] ?? "?";
      log(`Instance sudah ada: ${name} (${state}) ${id}; tidak membuat instance baru.`);
    }
    return 0;
  }

  // 2) Availability domains.
  let ads;
  try {
    ads = await client.listAvailabilityDomains(tenancyId);
  } catch (err) {
    const detail = squash(err instanceof Error ? err.message : String(err));
    log(`HARD ERROR: ${detail}`);
    await notify(`❌ Oracle grabber error: ${detail}`);
    return 2;
  }
  if (ads.length === 0) {
    log("HARD ERROR: tidak ada availability domain ditemukan");
    return 2;
  }
  log(`Shape: ${shape} | kandidat: ${configs.map((c) => `${c.ocpus}:${c.mem}`).join(",")} | AD: ${ads.join(", ")}`);

  // 3) Image.
  let imageId = env.OCI_IMAGE_ID?.trim() || "";
  if (!imageId) {
    try {
      let images = await client.listImages(compartmentId, shape);
      if (images.length === 0 && compartmentId !== tenancyId) {
        images = await client.listImages(tenancyId, shape);
      }
      const ubuntu2404 = images.find((img) => {
        const version = String(img.operatingSystemVersion ?? img["operating-system-version"] ?? "");
        const label = String(img.displayName ?? img["display-name"] ?? "");
        return version.startsWith("24.04") || label.includes("24.04");
      });
      const picked = ubuntu2404 ?? images[0];
      imageId = picked?.id ?? "";
    } catch (err) {
      log(`WARN: auto-discover image gagal: ${squash(err instanceof Error ? err.message : String(err))}`);
    }
  }
  if (!imageId) {
    log("HARD ERROR: image Ubuntu 24.04 untuk shape ini tidak ditemukan; set OCI_IMAGE_ID");
    await notify("❌ Oracle grabber error: image Ubuntu 24.04 tidak ditemukan; set OCI_IMAGE_ID");
    return 2;
  }
  log(`Image: ${imageId}`);

  // 4) Build candidates: smallest shape first, across ADs × fault domains (plus optional no-FD).
  const candidates = [];
  for (const { ocpus, mem } of configs) {
    for (const ad of ads) {
      let faultDomains;
      if (faultOverride.length > 0) {
        faultDomains = faultOverride;
      } else if (!tryFaultDomains) {
        faultDomains = [];
      } else {
        try {
          faultDomains = await client.listFaultDomains(tenancyId, ad);
        } catch (err) {
          log(`WARN: gagal membaca fault domain untuk ${ad}: ${squash(err instanceof Error ? err.message : String(err), 160)}`);
          faultDomains = [];
        }
      }
      const fds = faultDomains.length > 0 ? faultDomains : [null];
      for (const fd of fds) candidates.push({ ocpus, mem, ad, fd });
    }
  }

  // 5) Launch a small number of attempts per run, rotating the starting candidate.
  // OCI aggressively rate-limits LaunchInstance (HTTP 429 "Too many requests for the tenant"),
  // so the default is ONE launch attempt per scheduled run; rotation covers all candidates over time.
  const total = candidates.length;
  const attemptsRaw = env.OCI_ATTEMPTS_PER_RUN?.trim() || "1";
  let attemptsPerRun = Number(attemptsRaw);
  if (!Number.isInteger(attemptsPerRun) || attemptsPerRun < 1) {
    throw new Error(`OCI_ATTEMPTS_PER_RUN tidak valid: ${attemptsRaw}`);
  }
  attemptsPerRun = Math.min(attemptsPerRun, total);

  let startRaw;
  if (env.OCI_CANDIDATE_START !== undefined && env.OCI_CANDIDATE_START.trim() !== "") {
    startRaw = Number(env.OCI_CANDIDATE_START);
  } else if (env.GITHUB_RUN_NUMBER) {
    startRaw = Number(env.GITHUB_RUN_NUMBER);
  } else {
    startRaw = Math.floor(Date.now() / 60000);
  }
  const startIndex = Number.isFinite(startRaw) ? ((Math.trunc(startRaw) % total) + total) % total : 0;
  log(
    `Kandidat: ${total} kombinasi | percobaan/run: ${attemptsPerRun} | mulai indeks ${startIndex}`,
  );

  for (let offset = 0; offset < attemptsPerRun; offset += 1) {
    const { ocpus, mem, ad, fd } = candidates[(startIndex + offset) % total];
    const name = `${displayPrefix}-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`;
    log(`Percobaan: ${shape} ${ocpus} OCPU/${mem} GB di ${ad}${fd ? ` / ${fd}` : ""}`);
    const payload = {
      compartmentId,
      availabilityDomain: ad,
      shape,
      shapeConfig: { ocpus, memoryInGBs: mem },
      subnetId: env.OCI_SUBNET_ID,
      imageId,
      displayName: name,
      bootVolumeSizeInGBs: bootVolumeGb,
      metadata: { ssh_authorized_keys: env.OCI_SSH_PUBLIC_KEY },
      ...(fd ? { faultDomain: fd } : {}),
    };

    let res;
    try {
      res = await client.launchInstance(payload);
    } catch (err) {
      log(`  error sementara (network): ${squash(err instanceof Error ? err.message : String(err), 200)}`);
      continue;
    }

    if (res.ok) {
      const instanceId = res.body?.id ?? res.body?.data?.id ?? "";
      log(`SUCCESS: ${name} dibuat (${ocpus} OCPU/${mem} GB, ${ad}${fd ? ` / ${fd}` : ""}) instance=${instanceId}`);
      await notify(
        `✅ Oracle A1 slot didapat! ${name} (${ocpus} OCPU/${mem} GB, ${ad}${fd ? ` / ${fd}` : ""}) instance OCID: ${instanceId || "?"}. Cek OCI Console untuk IP publik lalu jalankan deploy/setup-vps.sh.`,
      );
      return 0;
    }

    const kind = classifyOciError(res.status, res.body, res.text);
    const summary = squash(`${res.body?.code ?? ""} ${res.body?.message ?? res.text}`, 260);
    if (kind === "capacity") {
      log("  penuh (Out of host capacity)");
      continue;
    }
    if (kind === "ratelimit") {
      log(`  terkena rate limit (HTTP ${res.status}): ${summary} — berhenti untuk run ini`);
      return 0;
    }
    if (kind === "transient") {
      log(`  error sementara (HTTP ${res.status}): ${summary}`);
      continue;
    }
    log(`  HARD ERROR (HTTP ${res.status}): ${summary}`);
    await notify(`❌ Oracle grabber error (bukan kapasitas): HTTP ${res.status} ${summary}`);
    return 2;
  }

  log("Belum ada slot pada run ini.");
  return 0;
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runGrab(process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(`${new Date().toISOString()} ERROR: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      process.exitCode = 2;
    },
  );
}
