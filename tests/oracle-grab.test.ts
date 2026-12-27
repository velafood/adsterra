import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve("scripts/oracle-grab.sh");

const MOCK_OCI = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "\${MOCK_LOG}"
# Strip OCI CLI global flags (e.g. --no-retry --connection-timeout 10 --read-timeout 45) before the command.
while [ $# -gt 0 ] && [[ "$1" == --* ]]; do
  case "$1" in
    --connection-timeout|--read-timeout|--max-retries) shift 2 ;;
    *) shift ;;
  esac
done
if [ "$1" = "compute" ] && [ "$2" = "instance" ] && [ "$3" = "list" ]; then
  if [ "\${MOCK_MODE}" = "existing" ]; then
    echo '{"data":[{"id":"ocid1.instance.existing","display-name":"adsterra-a1-20260101000000","lifecycle-state":"RUNNING"}]}'
  else
    echo '{"data":[]}'
  fi
  exit 0
fi
if [ "$1" = "iam" ] && [ "$2" = "availability-domain" ]; then
  echo '["AD-1"]'
  exit 0
fi
if [ "$1" = "iam" ] && [ "$2" = "fault-domain" ]; then
  echo '["FAULT-DOMAIN-1","FAULT-DOMAIN-2","FAULT-DOMAIN-3"]'
  exit 0
fi
if [ "$1" = "compute" ] && [ "$2" = "instance" ] && [ "$3" = "launch" ]; then
  fd=""
  prev=""
  for arg in "$@"; do
    if [ "$prev" = "--fault-domain" ]; then fd="$arg"; fi
    prev="$arg"
  done
  case "\${MOCK_MODE}" in
    success-fd2)
      if [ "$fd" = "FAULT-DOMAIN-2" ]; then
        echo '{"data":{"id":"ocid1.instance.oc1..fake"}}'
        exit 0
      fi
      echo 'ServiceError: Out of host capacity.' >&2
      exit 1
      ;;
    hard-error)
      echo 'ServiceError: NotAuthenticated' >&2
      exit 1
      ;;
    *)
      echo 'ServiceError: Out of host capacity.' >&2
      exit 1
      ;;
  esac
fi
echo "unexpected oci args: $*" >&2
exit 1
`;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runGrab(mode: string, extraEnv: Record<string, string> = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "oracle-grab-test-"));
  tempDirs.push(tmp);
  const ociPath = path.join(tmp, "oci");
  writeFileSync(ociPath, MOCK_OCI, { mode: 0o755 });
  const logFile = path.join(tmp, "oci.log");
  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${tmp}:${process.env.PATH ?? ""}`,
    MOCK_MODE: mode,
    MOCK_LOG: logFile,
    OCI_COMPARTMENT_ID: "ocid1.compartment.test",
    OCI_TENANCY_OCID: "ocid1.tenancy.test",
    OCI_SUBNET_ID: "ocid1.subnet.test",
    OCI_IMAGE_ID: "ocid1.image.test",
    OCI_SSH_PUBLIC_KEY: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeTestKeyOnly adsterra-vps",
    OCI_MAX_ATTEMPTS: "1",
    OCI_SHAPE_CONFIGS: "1:6,2:12",
    OCI_DISPLAY_PREFIX: "adsterra-a1",
    ...extraEnv,
  };
  delete env.TELEGRAM_BOT_TOKEN;
  delete env.TELEGRAM_CHAT_ID;
  const res = spawnSync("bash", [SCRIPT], { env, encoding: "utf8", timeout: 30_000 });
  const calls = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n") : [];
  return {
    status: res.status,
    stdout: `${res.stdout ?? ""}${res.stderr ?? ""}`,
    calls,
    launches: calls.filter((line) => line.includes("compute instance launch")),
  };
}

describe("scripts/oracle-grab.sh", () => {
  it("iterates fault domains and stops on the first successful launch", () => {
    const run = runGrab("success-fd2");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("ocid1.instance.oc1..fake");
    expect(run.stdout).toContain("SUCCESS");
    expect(run.launches).toHaveLength(2);
    expect(run.launches[0]).toContain("--fault-domain FAULT-DOMAIN-1");
    expect(run.launches[0]).toContain('"ocpus":1');
    expect(run.launches[1]).toContain("--fault-domain FAULT-DOMAIN-2");
    expect(run.launches[1]).toContain('"ocpus":1');
    expect(run.calls.some((line) => line.startsWith("iam fault-domain list"))).toBe(true);
  });

  it("tries every shape x fault domain combination (smallest shape first) when all are full", () => {
    const run = runGrab("all-full");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Belum ada slot pada run ini.");
    expect(run.launches).toHaveLength(6);
    expect(run.launches.slice(0, 3).every((line) => line.includes('"ocpus":1'))).toBe(true);
    expect(run.launches.slice(3).every((line) => line.includes('"ocpus":2'))).toBe(true);
    expect(run.launches[0]).toContain("--fault-domain FAULT-DOMAIN-1");
    expect(run.launches[1]).toContain("--fault-domain FAULT-DOMAIN-2");
    expect(run.launches[2]).toContain("--fault-domain FAULT-DOMAIN-3");
    expect(run.stdout).toContain("AD-1 / FAULT-DOMAIN-1");
    expect(run.stdout.match(/penuh \(Out of host capacity\)/g)).toHaveLength(6);
  });

  it("skips launching when an adsterra-a1* instance already exists", () => {
    const run = runGrab("existing");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("sudah ada");
    expect(run.stdout).toContain("ocid1.instance.existing");
    expect(run.launches).toHaveLength(0);
    expect(run.calls.some((line) => line.startsWith("compute instance list"))).toBe(true);
  });

  it("exits with code 2 on non-capacity errors", () => {
    const run = runGrab("hard-error");
    expect(run.status).toBe(2);
    expect(run.stdout).toContain("HARD ERROR");
    expect(run.stdout).toContain("NotAuthenticated");
    expect(run.launches).toHaveLength(1);
  });

  it("supports an explicit OCI_FAULT_DOMAINS override without discovery", () => {
    const run = runGrab("all-full", { OCI_FAULT_DOMAINS: "FAULT-DOMAIN-9" });
    expect(run.status).toBe(0);
    expect(run.launches).toHaveLength(2);
    expect(run.launches.every((line) => line.includes("--fault-domain FAULT-DOMAIN-9"))).toBe(true);
    expect(run.calls.some((line) => line.startsWith("iam fault-domain list"))).toBe(false);
  });

  it("can disable fault domain attempts with OCI_TRY_FAULT_DOMAINS=0", () => {
    const run = runGrab("all-full", { OCI_TRY_FAULT_DOMAINS: "0" });
    expect(run.status).toBe(0);
    expect(run.launches).toHaveLength(2);
    expect(run.launches.every((line) => !line.includes("--fault-domain"))).toBe(true);
    expect(run.calls.some((line) => line.startsWith("iam fault-domain list"))).toBe(false);
  });
});
