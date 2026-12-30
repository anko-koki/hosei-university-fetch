import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isTemplatePlaceholderValue } from "../src/core/runtime-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const HELPER_ENV_EXAMPLE_PATH = path.join(REPO_ROOT, "vpn-helper-linux", "systemd", "env.example");

test("P4R3-F8: bounded placeholder keywords accept custom selector names", () => {
  for (const ordinary of [
    "example-secretariat",
    "example-userdata",
    "your-userdata",
    "placeholdered",
    "replace_metadata",
  ]) {
    assert.equal(
      isTemplatePlaceholderValue(ordinary),
      false,
      `custom selector name must not be treated as placeholder: ${ordinary}`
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
    "placeholder_value",
    "replace_me",
    "example-secret",
    "example_user_name",
    "...",
    "ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid",
    "ocid1.vault.oc1..replace_with_vault_ocid",
    "ocid1.vaultsecret.oc1.example.REPLACE_ME_WECLASS",
  ]) {
    assert.equal(
      isTemplatePlaceholderValue(placeholder),
      true,
      `template marker must still be treated as placeholder: ${placeholder}`
    );
  }
});

test("P4R3-F8: shipped template placeholders remain detected", () => {
  if (fs.existsSync(HELPER_ENV_EXAMPLE_PATH)) {
    const lines = fs.readFileSync(HELPER_ENV_EXAMPLE_PATH, "utf8").split(/\r?\n/);
    const placeholders = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("#") || !trimmed.includes("=")) continue;
      const candidate = trimmed.replace(/^#\s*/, "");
      const [key, ...rest] = candidate.split("=");
      if (!/^[A-Z0-9_]+$/.test(key)) continue;
      const value = rest.join("=").trim();
      if (value && (key === "VPN_HELPER_USERNAME" ||
        key === "VPN_HELPER_SOCKET_GROUP" ||
        key.startsWith("OCI_"))) {
        placeholders.push([key, value]);
      }
    }
    assert.ok(placeholders.length >= 5, "env.example template placeholders must be found");
    for (const [key, value] of placeholders) {
      assert.equal(
        isTemplatePlaceholderValue(value),
        true,
        `env.example placeholder must be detected for ${key}`
      );
    }
  }
});
