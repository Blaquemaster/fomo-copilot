import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const fail = (message) => {
  process.stderr.write(`sequence stopped: ${message}\n`);
  process.exit(1);
};

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

if (process.argv.includes("--preserve-rel007")) {
  const corrected = readJson(path.join(root, "docs/completion/rel-007-v2.json"));
  const superseded = readJson(path.join(root, "docs/completion/rel-007-v1.json"));
  if (corrected.schemaThrough !== "035_market_evidence")
    fail("REL-007 corrected record was overwritten");
  if (corrected.status !== "artifact retained; release acceptance incomplete") {
    fail("REL-007 acceptance record was overwritten");
  }
  if (superseded.schemaFieldInDigest !== "031_run_identity")
    fail("REL-007 superseded record was rewritten");
  if (corrected.registryDigest !== superseded.registryDigest)
    fail("REL-007 records name different images");
  process.stdout.write("REL-007 historical records preserved\n");
}

const digestPath = arg("--digest");
const registryPath = arg("--registry");
const handoffPath = arg("--handoff");
if (!digestPath && !process.argv.includes("--preserve-rel007")) {
  fail("digest and registry, or --preserve-rel007, are required");
}
if (digestPath && !registryPath)
  fail("the packaged migration registry is required with the digest");
if (!digestPath) process.exit(0);

const digest = readJson(digestPath);
const registry = readJson(registryPath);
if (!Array.isArray(registry) || registry.length === 0) fail("packaged registry is empty");
const last = registry.at(-1);
if (typeof digest.schemaThrough !== "string" || digest.schemaThrough !== last) {
  fail(`artifact schema ${digest.schemaThrough ?? "missing"} is not the packaged registry ${last}`);
}
if (!/^sha256:[0-9a-f]{64}$/.test(digest.registryDigest ?? ""))
  fail("artifact registry digest is missing");
if (!/^[0-9a-f]{40}$/.test(digest.commit ?? "")) fail("artifact commit is missing");
if (handoffPath) {
  const handoff = readJson(handoffPath);
  if (handoff.sourceCommit !== digest.commit) fail("handoff commit does not match the artifact");
  if (handoff.registryDigest !== digest.registryDigest)
    fail("handoff digest does not match the artifact");
  if (handoff.artifactId === "pending-upload") fail("handoff artifact id is a placeholder");
  const provenance = `run:${handoff.runId}:attempt:${handoff.runAttempt}:archive:${handoff.ociArchiveSha256}`;
  if (handoff.provenance !== provenance) fail("handoff provenance does not match its fields");
}
process.stdout.write(`artifact schema ${last} matches its packaged registry\n`);
