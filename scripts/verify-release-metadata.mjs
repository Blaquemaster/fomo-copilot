import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const registry = spawnSync(process.execPath, [path.join(root, "scripts/migration-registry.mjs")], {
  encoding: "utf8",
});
if (registry.status !== 0) {
  process.stderr.write(registry.stderr);
  process.exit(registry.status ?? 1);
}
const ids = JSON.parse(registry.stdout);
const last = ids.at(-1);

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const digestPath = arg("--digest");
const correctedPath = arg("--corrected");
const supersededPath = arg("--superseded");
if (!digestPath || !correctedPath || !supersededPath) {
  process.stderr.write(
    "sequence stopped: digest, corrected record, and superseded record are required\n",
  );
  process.exit(1);
}
const digest = JSON.parse(readFileSync(digestPath, "utf8"));
const corrected = JSON.parse(readFileSync(correctedPath, "utf8"));
const superseded = JSON.parse(readFileSync(supersededPath, "utf8"));
const fail = (message) => {
  process.stderr.write(`sequence stopped: ${message}\n`);
  process.exit(1);
};
if (digest.schemaThrough === last) fail("digest metadata was expected to be the superseded value");
if (digest.schemaThrough !== "031_run_identity") fail("superseded digest metadata changed");
if (corrected.schemaThrough !== "035_market_evidence")
  fail("REL-007 corrected record was overwritten");
if (last !== "036_startup_halt") fail("registry does not end at the startup halt migration");
if (corrected.registryDigest !== digest.registryDigest)
  fail("corrected record names a different image");
if (corrected.ociArchiveSha256 === undefined)
  fail("archive checksum is missing from the corrected record");
if (corrected.status !== "artifact retained; release acceptance incomplete") {
  fail("release acceptance is not recorded as incomplete");
}
if (corrected.metadataVersion !== 2) fail("metadata version is not distinct from the image digest");
if (superseded.schemaFieldInDigest !== "031_run_identity") fail("superseded record was rewritten");
if (superseded.registryDigest !== digest.registryDigest)
  fail("superseded record names a different image");
process.stdout.write(
  `release metadata ${corrected.metadataVersion} matches ${last} for ${digest.registryDigest}\n`,
);
