// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Offline only. Takes two previously signed manifests and an explicit review
// of the newer data format. It neither creates an archive nor invokes a signer.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { verifyRuntimeSignature } from "./runtime-signature.mjs";
import { validateReleaseArtifact } from "./runtime-release-artifact.mjs";
export function draft(active, previous, review, archive) {
  const { sequence, sourceCommit } = review;
  if (
    [active, previous].some(
      (d) =>
        d.schemaVersion !== 1 ||
        d.hostProtocol !== "central-runtime-update/v2" ||
        d.package?.platform !== "darwin" ||
        d.package?.architecture !== "aarch64" ||
        d.version !== d.package.version ||
        !Number.isSafeInteger(d.sequence) ||
        d.sequence < 1,
    ) ||
    previous.sequence >= active.sequence ||
    sequence <= active.sequence ||
    review.from !== active.archiveSha256 ||
    review.to !== previous.archiveSha256 ||
    review.currentSequence !== active.sequence ||
    review.previousSequence !== previous.sequence
  )
    throw Error("ROLLBACK_CHAIN_MISMATCH");
  const releaseTag = "runtime-" + previous.version + "-" + sequence;
  const descriptor = {
    ...previous,
    sequence,
    archiveUrl:
      "https://github.com/LsYuanh/central-codex-platform/releases/download/" + releaseTag + "/runtime.tar.gz",
    rollbackFrom: { sequence: active.sequence, archiveSha256: active.archiveSha256, dataCompatible: true },
  };
  const report = {
    status: "validated",
    sourceCommit,
    latestVersion: previous.version,
    releaseTag,
    archiveSha256: previous.archiveSha256,
    rollbackEvidence: review,
  };
  validateReleaseArtifact(report, descriptor, archive, sourceCommit);
  return { descriptor, report };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [current, prior, proof, tar, ...extra] = process.argv.slice(2);
  if (!tar || extra.length) throw Error("EXPECTED_ACTIVE_PREVIOUS_REVIEW_ARCHIVE");
  const key = JSON.parse(
    readFileSync(new URL("../../harness/runtime-update-channel.json", import.meta.url)),
  ).publicKey;
  function signed(path) {
    const raw = readFileSync(path);
    verifyRuntimeSignature(raw, readFileSync(path + ".sig", "utf8"), key);
    return JSON.parse(raw);
  }
  console.log(
    JSON.stringify(
      draft(signed(current), signed(prior), JSON.parse(readFileSync(proof)), readFileSync(tar)),
      null,
      2,
    ),
  );
}
