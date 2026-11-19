import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("pictures bucket uses a random suffix and task ListBucket permission is on the bucket itself", () => {
  const s3 = readFileSync(new URL("../infra/terraform/s3.tf", import.meta.url), "utf8");
  const pictures = s3.slice(s3.indexOf('resource "random_id" "pictures"'));
  assert.match(pictures, /byte_length = 8/);
  assert.match(pictures, /bucket = "\$\{var.name\}-pictures-\$\{random_id.pictures.hex\}"/);
  assert.doesNotMatch(pictures, /var.account_id/);
  assert.match(pictures, /Sid\s*= "ListPictures"\s+Effect\s*= "Allow"\s+Action\s*= "s3:ListBucket"\s+Resource\s*= aws_s3_bucket.pictures.arn\s*\}/);
  assert.match(pictures, /Resource\s*= "\$\{aws_s3_bucket.pictures.arn\}\/\*"/);
  const versions = readFileSync(new URL("../infra/terraform/versions.tf", import.meta.url), "utf8");
  assert.match(versions, /source\s*= "hashicorp\/random"/);
  const ecs = readFileSync(new URL("../infra/terraform/ecs.tf", import.meta.url), "utf8");
  assert.match(ecs, /concat\(local.snapshot_statements, local.picture_statements/);
});
