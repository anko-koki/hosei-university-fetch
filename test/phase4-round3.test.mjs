import assert from "node:assert/strict";
import test from "node:test";

import { isTemplatePlaceholderValue } from "../src/core/runtime-config.mjs";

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
