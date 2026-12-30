import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isTemplatePlaceholderValue } from "../src/core/runtime-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const README_PATH = path.join(REPO_ROOT, "README.md");

test("P4R2-F8: placeholder matching is bounded and accepts ordinary selector names", () => {
  for (const ordinary of [
    "replace_metadata",
    "my_replacement_secret",
    "vpn-replace-metadata",
    "student01",
    "ocid1.vaultsecret.oc1.ap-tokyo-1.amaaaaaaexampleexampleexampleexampleexampleexample",
  ]) {
    assert.equal(
      isTemplatePlaceholderValue(ordinary),
      false,
      `ordinary selector should not be treated as placeholder: ${ordinary}`
    );
  }
  for (const placeholder of [
    "<YOUR_SECRET>",
    "YOUR_GROUP",
    "your-student-id",
    "your-service-user-group",
    "replace_with_vpn_secret_name",
    "REPLACE_ME",
    "placeholder",
    "...",
    "ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid",
    "ocid1.vault.oc1..replace_with_vault_ocid",
    "ocid1.vaultsecret.oc1.example.REPLACE_ME_WECLASS",
  ]) {
    assert.equal(
      isTemplatePlaceholderValue(placeholder),
      true,
      `template marker should be treated as placeholder: ${placeholder}`
    );
  }
});

test("P4R2-F6: diff-tasks example uses the synthetic Moodle identifier", () => {
  const readme = fs.readFileSync(README_PATH, "utf8");
  const start = readme.indexOf("## 締切・時間割・タスク差分");
  const end = readme.indexOf("## 取得済み資料の検索");
  assert.ok(start >= 0 && end > start, "task section must exist");
  const section = readme.slice(start, end);
  assert.match(
    section,
    /university-fetch diff-tasks --source moodle --course moodle:1001 --input notion-tasks\.json --pretty/
  );
});
