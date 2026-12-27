import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = path.resolve("scripts/oracle-grab.mjs");
const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_KEY_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown> | null;
}

async function withMockServer<T>(
  mode: string,
  fn: (baseUrl: string, requests: RecordedRequest[]) => Promise<T>,
): Promise<T> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      let body: Record<string, unknown> | null = null;
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
      const url = req.url ?? "/";
      const method = req.method ?? "GET";
      requests.push({ method, url, headers: req.headers, body });
      const json = (status: number, payload: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (method === "GET" && url.startsWith("/20160918/availabilityDomains")) {
        json(200, [{ name: "AD-1" }]);
        return;
      }
      if (method === "GET" && url.startsWith("/20160918/faultDomains")) {
        json(200, [{ name: "FAULT-DOMAIN-1" }, { name: "FAULT-DOMAIN-2" }, { name: "FAULT-DOMAIN-3" }]);
        return;
      }
      if (method === "GET" && url.startsWith("/20160918/images")) {
        json(200, [
          {
            id: "ocid1.image.oc1.ap-batam-1.test",
            displayName: "Canonical-Ubuntu-24.04-aarch64-2026",
            operatingSystemVersion: "24.04",
          },
        ]);
        return;
      }
      if (method === "GET" && url.startsWith("/20160918/instances")) {
        if (mode === "existing") {
          json(200, [
            {
              id: "ocid1.instance.oc1.ap-batam-1.existing",
              displayName: "adsterra-a1-20260101000000",
              lifecycleState: "RUNNING",
            },
          ]);
        } else {
          json(200, []);
        }
        return;
      }
      if (method === "POST" && url.startsWith("/20160918/instances")) {
        if (mode === "ratelimit") {
          json(429, { code: "TooManyRequests", message: "Too many requests for the tenant" });
          return;
        }
        if (mode === "hard-error") {
          json(401, { code: "NotAuthenticated", message: "The required information to complete authentication was not provided" });
          return;
        }
        if (mode === "success-fd2" && body?.faultDomain === "FAULT-DOMAIN-2") {
          json(200, { id: "ocid1.instance.oc1.ap-batam-1.fake", lifecycleState: "PROVISIONING" });
          return;
        }
        json(500, { code: "InternalError", message: "Out of host capacity." });
        return;
      }
      json(404, { code: "NotAuthorizedOrNotFound", message: `unexpected ${method} ${url}` });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn(`http://127.0.0.1:${port}`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function runNodeScript(
  baseUrl: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: {
        ...process.env,
        OCI_USER_OCID: "ocid1.user.oc1..testuser",
        OCI_FINGERPRINT: "aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99",
        OCI_TENANCY_OCID: "ocid1.tenancy.oc1..testtenancy",
        OCI_REGION: "ap-batam-1",
        OCI_CLI_PRIVATE_KEY: PRIVATE_KEY_PEM,
        OCI_COMPARTMENT_ID: "",
        OCI_SUBNET_ID: "ocid1.subnet.oc1.ap-batam-1.test",
        OCI_IMAGE_ID: "",
        OCI_SSH_PUBLIC_KEY: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeTestKeyOnly adsterra-vps",
        OCI_API_BASE: baseUrl,
        OCI_IDENTITY_BASE: baseUrl,
        OCI_SHAPE_CONFIGS: "1:6,2:12",
        OCI_DISPLAY_PREFIX: "adsterra-a1",
        OCI_BOOT_VOLUME_GB: "50",
        OCI_ATTEMPTS_PER_RUN: "6",
        OCI_CANDIDATE_START: "0",
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_CHAT_ID: "",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += String(chunk);
    });
    child.on("close", (code) => resolve({ code, output }));
  });
}

describe("scripts/oracle-grab.mjs (OCI REST API direct + request signing)", () => {
  it("signs requests and stops on the first successful fault domain", async () => {
    await withMockServer("success-fd2", async (baseUrl, requests) => {
      const run = await runNodeScript(baseUrl);
      expect(run.code).toBe(0);
      expect(run.output).toContain("SUCCESS");
      expect(run.output).toContain("ocid1.instance.oc1.ap-batam-1.fake");
      expect(run.output).toContain("AD-1 / FAULT-DOMAIN-2");

      const posts = requests.filter((r) => r.method === "POST");
      expect(posts).toHaveLength(2);
      expect(posts[0]!.body).toMatchObject({
        compartmentId: "ocid1.tenancy.oc1..testtenancy",
        availabilityDomain: "AD-1",
        faultDomain: "FAULT-DOMAIN-1",
        shape: "VM.Standard.A1.Flex",
        shapeConfig: { ocpus: 1, memoryInGBs: 6 },
        subnetId: "ocid1.subnet.oc1.ap-batam-1.test",
        imageId: "ocid1.image.oc1.ap-batam-1.test",
        bootVolumeSizeInGBs: 50,
      });
      expect(posts[1]!.body).toMatchObject({ faultDomain: "FAULT-DOMAIN-2" });

      const auth = String(posts[0]!.headers.authorization ?? "");
      expect(auth).toMatch(/^Signature version="1",keyId="ocid1\.tenancy\.oc1\.\.testtenancy\/ocid1\.user\.oc1\.\.testuser\/aa:bb:/);
      expect(auth).toContain('algorithm="rsa-sha256"');
      expect(auth).toContain('headers="date (request-target) host content-length content-type x-content-sha256"');
      expect(posts[0]!.headers["x-content-sha256"]).toBeTruthy();
      expect(posts[0]!.headers["content-type"]).toBe("application/json");
      // GET calls are signed too.
      const get = requests.find((r) => r.method === "GET" && r.url.startsWith("/20160918/availabilityDomains"));
      expect(String(get!.headers.authorization ?? "")).toContain('headers="date (request-target) host"');
    });
  });

  it("tries all shape x fault domain combinations when every slot is full", async () => {
    await withMockServer("all-full", async (baseUrl, requests) => {
      const run = await runNodeScript(baseUrl);
      expect(run.code).toBe(0);
      expect(run.output).toContain("Belum ada slot pada run ini.");
      expect(run.output.match(/penuh \(Out of host capacity\)/g)).toHaveLength(6);
      const posts = requests.filter((r) => r.method === "POST");
      expect(posts).toHaveLength(6);
      expect(posts.slice(0, 3).map((p) => p.body?.faultDomain)).toEqual([
        "FAULT-DOMAIN-1",
        "FAULT-DOMAIN-2",
        "FAULT-DOMAIN-3",
      ]);
      expect(posts.slice(0, 3).every((p) => (p.body?.shapeConfig as { ocpus: number }).ocpus === 1)).toBe(true);
      expect(posts.slice(3).every((p) => (p.body?.shapeConfig as { ocpus: number; memoryInGBs: number }).memoryInGBs === 12)).toBe(true);
    });
  });

  it("skips launching when an adsterra-a1* instance already exists", async () => {
    await withMockServer("existing", async (baseUrl, requests) => {
      const run = await runNodeScript(baseUrl);
      expect(run.code).toBe(0);
      expect(run.output).toContain("sudah ada");
      expect(run.output).toContain("ocid1.instance.oc1.ap-batam-1.existing");
      expect(requests.filter((r) => r.method === "POST")).toHaveLength(0);
    });
  });

  it("exits with code 2 on non-capacity errors", async () => {
    await withMockServer("hard-error", async (baseUrl) => {
      const run = await runNodeScript(baseUrl);
      expect(run.code).toBe(2);
      expect(run.output).toContain("HARD ERROR");
      expect(run.output).toContain("NotAuthenticated");
    });
  });

  it("supports OCI_FAULT_DOMAINS override, disabling fault domains, and explicit image id", async () => {
    await withMockServer("all-full", async (baseUrl, requests) => {
      const override = await runNodeScript(baseUrl, { OCI_FAULT_DOMAINS: "FAULT-DOMAIN-9" });
      expect(override.code).toBe(0);
      const overridePosts = requests.filter((r) => r.method === "POST");
      expect(overridePosts).toHaveLength(2);
      expect(overridePosts.every((p) => p.body?.faultDomain === "FAULT-DOMAIN-9")).toBe(true);
      requests.length = 0;

      const disabled = await runNodeScript(baseUrl, {
        OCI_TRY_FAULT_DOMAINS: "0",
        OCI_IMAGE_ID: "ocid1.image.oc1.ap-batam-1.explicit",
      });
      expect(disabled.code).toBe(0);
      const disabledPosts = requests.filter((r) => r.method === "POST");
      expect(disabledPosts).toHaveLength(2);
      expect(disabledPosts.every((p) => p.body?.faultDomain === undefined)).toBe(true);
      expect(disabledPosts.every((p) => p.body?.imageId === "ocid1.image.oc1.ap-batam-1.explicit")).toBe(true);
      expect(requests.some((r) => r.method === "GET" && r.url.startsWith("/20160918/images"))).toBe(false);
    });
  });

  it("defaults to one launch attempt per run and rotates the candidate by start index", async () => {
    await withMockServer("all-full", async (baseUrl, requests) => {
      const run = await runNodeScript(baseUrl, {
        OCI_ATTEMPTS_PER_RUN: "1",
        OCI_CANDIDATE_START: "1",
        GITHUB_RUN_NUMBER: "",
      });
      expect(run.code).toBe(0);
      expect(run.output).toContain("Belum ada slot pada run ini.");
      const posts = requests.filter((r) => r.method === "POST");
      expect(posts).toHaveLength(1);
      // Candidate index 1 = 1 OCPU/6 GB at FAULT-DOMAIN-2.
      expect(posts[0]!.body).toMatchObject({
        faultDomain: "FAULT-DOMAIN-2",
        shapeConfig: { ocpus: 1, memoryInGBs: 6 },
      });
      requests.length = 0;

      const rotated = await runNodeScript(baseUrl, {
        OCI_ATTEMPTS_PER_RUN: "1",
        OCI_CANDIDATE_START: "4",
        GITHUB_RUN_NUMBER: "",
      });
      expect(rotated.code).toBe(0);
      const rotatedPosts = requests.filter((r) => r.method === "POST");
      expect(rotatedPosts).toHaveLength(1);
      // Candidate index 4 = 2 OCPU/12 GB at FAULT-DOMAIN-2.
      expect(rotatedPosts[0]!.body).toMatchObject({
        faultDomain: "FAULT-DOMAIN-2",
        shapeConfig: { ocpus: 2, memoryInGBs: 12 },
      });
    });
  });

  it("stops the run immediately on HTTP 429 rate limit instead of hammering OCI", async () => {
    await withMockServer("ratelimit", async (baseUrl, requests) => {
      const run = await runNodeScript(baseUrl); // attempts=6, start=0
      expect(run.code).toBe(0);
      expect(run.output).toContain("terkena rate limit (HTTP 429)");
      expect(run.output).toContain("berhenti untuk run ini");
      expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
    });
  });

  it("classifies OCI error bodies correctly", async () => {
    const mod = (await import(new URL("../scripts/oracle-grab.mjs", import.meta.url).href)) as {
      classifyOciError: (status: number, body: unknown, raw?: string) => string;
    };
    expect(mod.classifyOciError(500, { code: "InternalError", message: "Out of host capacity." })).toBe("capacity");
    expect(mod.classifyOciError(500, { code: "InternalError", message: "out of capacity" })).toBe("capacity");
    expect(mod.classifyOciError(429, { code: "TooManyRequests", message: "slow down" })).toBe("ratelimit");
    expect(mod.classifyOciError(503, { code: "ServiceUnavailable", message: "try later" })).toBe("transient");
    expect(mod.classifyOciError(401, { code: "NotAuthenticated", message: "bad key" })).toBe("hard");
    expect(mod.classifyOciError(400, { code: "LimitExceeded", message: "limit" })).toBe("hard");
    expect(mod.classifyOciError(404, { code: "NotAuthorizedOrNotFound", message: "missing" })).toBe("hard");
  });
});
