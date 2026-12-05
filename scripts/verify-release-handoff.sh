#!/usr/bin/env bash
# Check one downloaded OCI archive against its handoff record.
# Checksums are computed here. A registry download warning is not this check.
set -euo pipefail

archive=""
handoff=""
run_id=""
artifact_id=""
artifact_json=""
repository="Blaquemaster/fomo-copilot"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --archive)
      archive=$2
      shift 2
      ;;
    --handoff)
      handoff=$2
      shift 2
      ;;
    --run-id)
      run_id=$2
      shift 2
      ;;
    --artifact-id)
      artifact_id=$2
      shift 2
      ;;
    --artifact-json)
      artifact_json=$2
      shift 2
      ;;
    --repository)
      repository=$2
      shift 2
      ;;
    *)
      echo "sequence stopped: unknown argument" >&2
      exit 1
      ;;
  esac
done

if [[ -z "$archive" || -z "$handoff" || -z "$run_id" || -z "$artifact_id" ]]; then
  echo "sequence stopped: archive, handoff, run id, and artifact id are required" >&2
  exit 1
fi
if [[ ! -f "$archive" || ! -f "$handoff" ]]; then
  echo "sequence stopped: artifact is missing or expired" >&2
  exit 1
fi

root=$(cd "$(dirname "$0")/.." && pwd)
actual=$(sha256sum "$archive" | awk '{print $1}')
expected_sum=$(node --input-type=module -e "import {readFileSync} from 'node:fs'; process.stdout.write(JSON.parse(readFileSync(process.argv[1],'utf8')).ociArchiveSha256)" "$handoff")
if [[ "$actual" != "$expected_sum" ]]; then
  echo "sequence stopped: OCI archive checksum does not match" >&2
  exit 1
fi
index_digest=$(node "$root/scripts/registry-digest.mjs" "$archive")
if [[ -n "$artifact_json" && ! -f "$artifact_json" ]]; then
  echo "sequence stopped: artifact record is missing" >&2
  exit 1
fi
node --input-type=module - "$handoff" "$actual" "$index_digest" "$run_id" "$artifact_id" "$repository" "$artifact_json" <<'JS'
import { readFileSync } from "node:fs";

const [file, checksum, indexDigest, runId, artifactId, repository, artifactJson] =
  process.argv.slice(2);
const doc = JSON.parse(readFileSync(file, "utf8"));
const fail = (message) => {
  process.stderr.write(`sequence stopped: ${message}\n`);
  process.exit(1);
};
if (doc.repository !== repository) fail("artifact is for a different repository");
if (String(doc.runId) !== runId) fail("artifact is from a different run");
if (doc.artifactId === "pending-upload") fail("artifact id is a placeholder");
const provenance = `run:${doc.runId}:attempt:${doc.runAttempt}:archive:${doc.ociArchiveSha256}`;
if (doc.provenance !== provenance) fail("artifact provenance does not match the handoff fields");
// The numeric artifact id is assigned after upload, so the handoff can only carry the
// provenance string. A different id is accepted only when GitHub's own artifact record
// binds it to this run, this commit, and the release-oci name.
if (String(doc.artifactId) !== artifactId) {
  if (doc.artifactId !== provenance) fail("artifact id does not match");
  if (!artifactJson) fail("artifact id is not bound to the handoff; pass --artifact-json");
  const record = JSON.parse(readFileSync(artifactJson, "utf8"));
  if (String(record.id) !== artifactId) fail("artifact id does not match");
  if (record.name !== "release-oci") fail("artifact is not release-oci");
  if (String(record.workflow_run?.id) !== runId) fail("artifact is from a different run");
  if (record.workflow_run?.head_sha !== doc.sourceCommit) {
    fail("artifact run commit does not match the handoff");
  }
  if (record.expired) fail("artifact is expired");
}
if (doc.ociArchiveSha256 !== checksum) fail("OCI archive checksum does not match");
if (doc.registryDigest !== indexDigest) fail("OCI index digest does not match");
if (doc.platform !== "linux/amd64") fail("artifact is not the tested linux/amd64 image");
if (!/^sha256:[0-9a-f]{64}$/.test(doc.localImageId ?? "")) fail("tested image id is missing");
if (!/^[0-9a-f]{40}$/.test(doc.sourceCommit ?? "")) fail("source commit is missing");
process.stdout.write(
  `handoff matches run ${runId} artifact ${artifactId} digest ${indexDigest}\n`,
);
JS
