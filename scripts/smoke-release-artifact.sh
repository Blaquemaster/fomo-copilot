#!/usr/bin/env bash
# Check a retained OCI archive. Does not push, publish, or deploy.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
archive=""
handoff=""
digest=""
run_id=""
artifact_id=""
artifact_json=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --archive) archive=$2; shift 2 ;;
    --handoff) handoff=$2; shift 2 ;;
    --digest) digest=$2; shift 2 ;;
    --run-id) run_id=$2; shift 2 ;;
    --artifact-id) artifact_id=$2; shift 2 ;;
    --artifact-json) artifact_json=$2; shift 2 ;;
    *)
      echo "sequence stopped: unknown argument" >&2
      exit 1
      ;;
  esac
done

if [[ -z "$archive" || -z "$handoff" || -z "$digest" || -z "$run_id" || -z "$artifact_id" ]]; then
  echo "sequence stopped: archive, handoff, digest, run id, and artifact id are required" >&2
  exit 1
fi

bash "$root/scripts/verify-release-handoff.sh" \
  --archive "$archive" \
  --handoff "$handoff" \
  --run-id "$run_id" \
  --artifact-id "$artifact_id" \
  ${artifact_json:+--artifact-json "$artifact_json"}

node --input-type=module - "$digest" "$handoff" "$archive" <<'JS'
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [digestFile, handoffFile, archive] = process.argv.slice(2);
const fail = (message) => {
  process.stderr.write(`sequence stopped: ${message}\n`);
  process.exit(1);
};
const digest = JSON.parse(readFileSync(digestFile, "utf8"));
const handoff = JSON.parse(readFileSync(handoffFile, "utf8"));
if (digest.pushed !== false) fail("digest says the image was pushed");
if (digest.commit !== handoff.sourceCommit) fail("digest commit does not match the handoff");
if (digest.registryDigest !== handoff.registryDigest) fail("registry digest does not match");
const index = JSON.parse(
  execFileSync("tar", ["-xOf", archive, "index.json"], { encoding: "utf8" }),
);
const manifest = index.manifests?.[0];
if (manifest?.platform?.os !== "linux" || manifest?.platform?.architecture !== "amd64") {
  fail("packaged platform is not linux/amd64");
}
const manifestDigest = String(manifest.digest ?? "").replace(/^sha256:/, "");
const manifestJson = JSON.parse(
  execFileSync("tar", ["-xOf", archive, `blobs/sha256/${manifestDigest}`], { encoding: "utf8" }),
);
const configDigest = String(manifestJson.config?.digest ?? "").replace(/^sha256:/, "");
const config = JSON.parse(
  execFileSync("tar", ["-xOf", archive, `blobs/sha256/${configDigest}`], { encoding: "utf8" }),
);
const cmd = config.config?.Cmd ?? [];
if (cmd.join(" ") !== "node apps/ingestor/dist/main.js") {
  fail("packaged command is not the ingestor entrypoint");
}
process.stdout.write(`artifact smoke matches ${handoff.registryDigest}\n`);
JS
