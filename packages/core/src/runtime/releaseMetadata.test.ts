import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const script = path.join(root, "scripts/verify-release-metadata.mjs");
const helper = path.join(root, "scripts/fomo-deploy-helper");
const privileges = path.join(root, "docs/completion/deploy-helper-privileges.txt");

function run(args: string[]): { status: number; stderr: string; stdout: string } {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return { status: result.status ?? 1, stderr: result.stderr, stdout: result.stdout };
}

function write(dir: string, name: string, value: unknown): string {
  const file = path.join(dir, name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

describe("release metadata", () => {
  it("accepts one artifact with its own registry and rejects mixed releases", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rel009-"));
    const registry009 = write(dir, "registry-009.json", [
      "035_market_evidence",
      "036_startup_halt",
    ]);
    const registry007 = write(dir, "registry-007.json", [
      "031_run_identity",
      "035_market_evidence",
    ]);
    const digest009 = write(dir, "digest-009.json", {
      commit: "a".repeat(40),
      registryDigest: `sha256:${"ab".repeat(32)}`,
      schemaThrough: "036_startup_halt",
    });
    const digest008 = write(dir, "digest-008.json", {
      commit: "b".repeat(40),
      registryDigest: `sha256:${"cd".repeat(32)}`,
      schemaThrough: "036_startup_halt",
    });
    const digest007 = write(dir, "digest-007.json", {
      commit: "c".repeat(40),
      registryDigest: `sha256:${"ef".repeat(32)}`,
      schemaThrough: "031_run_identity",
    });
    const handoff = write(dir, "handoff.json", {
      sourceCommit: "a".repeat(40),
      registryDigest: `sha256:${"ab".repeat(32)}`,
      runId: "46318291889",
      runAttempt: "1",
      ociArchiveSha256: "d".repeat(64),
      artifactId: "run:46318291889:attempt:1:archive:" + "d".repeat(64),
      provenance: "run:46318291889:attempt:1:archive:" + "d".repeat(64),
    });
    const mixedHandoff = write(dir, "mixed-handoff.json", {
      sourceCommit: "b".repeat(40),
      registryDigest: `sha256:${"cd".repeat(32)}`,
      runId: "1",
      runAttempt: "1",
      ociArchiveSha256: "e".repeat(64),
      artifactId: "pending-upload",
      provenance: "run:1:attempt:1:archive:" + "e".repeat(64),
    });

    const accepted = run(["--digest", digest009, "--registry", registry009, "--handoff", handoff]);
    expect(accepted.status).toBe(0);
    expect(accepted.stdout).toContain("036_startup_halt");

    expect(run(["--digest", digest007, "--registry", registry009]).status).not.toBe(0);
    expect(run(["--digest", digest008, "--registry", registry007]).status).not.toBe(0);
    expect(
      run(["--digest", digest009, "--registry", registry009, "--handoff", mixedHandoff]).status,
    ).not.toBe(0);
    expect(run(["--preserve-rel007"]).status).toBe(0);
    expect(run(["--preserve-rel007"]).stdout).toContain("REL-007 historical records preserved");
  });

  it("keeps the deploy helper privilege list identical to the helper", () => {
    const helperText = readFileSync(helper, "utf8");
    const list = readFileSync(privileges, "utf8");
    for (const command of [
      "rehearse",
      "backup",
      "promote",
      "install-rollback",
      "preflight",
      "report",
      "diagnostic-status",
      "diagnostic-start",
      "diagnostic-stop",
      "migrate",
    ]) {
      expect(helperText).toContain(command);
      expect(list).toContain(command);
    }
    expect(helperText).toContain("exactly one fixed command is accepted");
    expect(list).toContain(
      "fomo-deploy ALL=(root) NOPASSWD: /usr/local/lib/fomo/fomo-deploy-helper",
    );
    expect(list).toContain("fomo-export-helper health");
    expect(helperText).not.toContain("fomo-export-helper");
  });
});
