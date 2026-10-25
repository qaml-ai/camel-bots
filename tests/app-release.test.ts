import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseSha } from "../src/app/release.ts";

const digest = "a123456789abcdef".repeat(4);
test("release prefers GIT_SHA and image tags, including registry ports", () => {
  assert.equal(releaseSha("commit", { Image: "repo:tag" }), "commit");
  assert.equal(releaseSha(undefined, { Image: "registry:5000/repo:tag" }), "tag");
  assert.equal(releaseSha(undefined, { Image: `repo:tag@sha256:${digest}` }), "tag");
  assert.equal(releaseSha(undefined, { Image: "registry:5000/repo" }), null);
  assert.equal(releaseSha(), null);
});
test("digest images use ImageID tags or revision labels, else a marked short digest", () => {
  const Image = `repo@sha256:${digest}`;
  assert.equal(releaseSha(undefined, { Image, ImageID: "repo:commit" }), "commit");
  assert.equal(releaseSha(undefined, { Image, ImageID: `sha256:${digest}`, Labels: { "org.opencontainers.image.revision": "label-commit" } }), "label-commit");
  assert.equal(releaseSha(undefined, { Image, Labels: { "org.label-schema.vcs-ref": "legacy-commit" } }), "legacy-commit");
  assert.equal(releaseSha(undefined, { Image }), "sha256:a123456789ab");
  assert.equal(releaseSha(undefined, { ImageID: `sha256:${digest}` }), "sha256:a123456789ab");
});
