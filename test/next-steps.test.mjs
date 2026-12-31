import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runConfigShow } from "../src/cli/config-cmd.mjs";
import {
  DEFAULT_EXTERNAL_CHECK_COMMANDS,
  NEXT_STEP_COMMANDS,
  buildNextSteps,
  normalizeFollowupHintsConfig,
} from "../src/core/next-steps.mjs";
import { SENSITIVE_PARAM_PATTERN } from "../src/core/redact-uri.mjs";
import {
  assertNoPasswordLikeKeys,
  loadRuntimeConfig,
  normalizeRuntime,
  validateRuntime,
} from "../src/core/runtime-config.mjs";
import { getCourseUpdates } from "../src/layers/course-updates.mjs";
import { getDueItems } from "../src/layers/due.mjs";

const EXTERNAL_CHECK_MESSAGE = "WebClass・Moodle・Hoppii に載らない教員からの直接メール、休講・補講連絡、課題条件の変更、Google Classroom 通知、メール添付資料の抜け漏れがないか、連携済みの大学メール（Gmail 等）もあわせて確認してください。";
const VALID_IDS = [
  "wc:C1014:0123456789ab",
  "md:501:abcdef012345",
  "site:C1023:aaaaaaaaaaaa",
];

function tempDir(t, prefix = "university-fetch-next-steps-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeEnv(dir) {
  return {
    HOME: path.join(dir, "home"),
    UNIVERSITY_FETCH_CONFIG_DIR: path.join(dir, "config"),
    UNIVERSITY_FETCH_CACHE_DIR: path.join(dir, "cache"),
    UNIVERSITY_FETCH_RUNTIME_CONFIG: path.join(dir, "config", "runtime.json"),
  };
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}

test("exports frozen next step command constants", () => {
  assert.deepEqual(NEXT_STEP_COMMANDS, ["brief", "ledger_check", "get_due_items", "get_course_updates"]);
  assert.deepEqual(DEFAULT_EXTERNAL_CHECK_COMMANDS, ["brief", "get_due_items", "get_course_updates"]);
  assert.ok(Object.isFrozen(NEXT_STEP_COMMANDS));
  assert.ok(Object.isFrozen(DEFAULT_EXTERNAL_CHECK_COMMANDS));
});

test("normalizeFollowupHintsConfig returns null for unset values and applies defaults", () => {
  assert.equal(normalizeFollowupHintsConfig(undefined), null);
  assert.equal(normalizeFollowupHintsConfig(null), null);
  assert.deepEqual(normalizeFollowupHintsConfig({}), {
    mode: "append",
    disable_default_external_checks: false,
    items: [],
  });
  const normalized = normalizeFollowupHintsConfig({
    mode: "append",
    disable_default_external_checks: true,
    items: [
      { title: " 確認 ", message: " 本文 " },
      {
        id: "study_hint",
        kind: "external_check",
        priority: "high",
        channel: "  slack  ",
        commands: ["get-due-items", "BRIEF", "all"],
        title: "課題確認",
        message: "1行目\r\n2行目\t詳細",
        suggested_command: " university-fetch get-due-items ",
      },
      { id: "ledger_only", commands: ["ledger-check"], title: "確認", message: "本文" },
    ],
  });
  assert.equal(normalized.mode, "append");
  assert.equal(normalized.disable_default_external_checks, true);
  assert.deepEqual(normalized.items[0], {
    id: "custom_hint_1",
    kind: "custom_hint",
    priority: "medium",
    commands: ["all"],
    title: "確認",
    message: "本文",
  });
  assert.equal("channel" in normalized.items[0], false);
  assert.equal("suggested_command" in normalized.items[0], false);
  assert.deepEqual(normalized.items[1], {
    id: "study_hint",
    kind: "external_check",
    priority: "high",
    channel: "slack",
    commands: ["get_due_items", "brief", "all"],
    title: "課題確認",
    message: "1行目\r\n2行目\t詳細",
    suggested_command: "university-fetch get-due-items",
  });
  assert.deepEqual(normalized.items[2].commands, ["ledger_check"]);
  const twenty = normalizeFollowupHintsConfig({
    items: Array.from({ length: 20 }, (_, i) => ({ id: `hint_${i + 1}`, title: "確認", message: "本文" })),
  });
  assert.equal(twenty.items.length, 20);
});

const validHintItem = { title: "確認", message: "本文" };
const invalidHintCases = [
  ["non-object value", "nope"],
  ["array value", []],
  ["unknown top-level key", { mode: "append", extra: true }],
  ["invalid mode", { mode: "merge" }],
  ["non-string mode", { mode: 1 }],
  ["non-boolean disable flag", { disable_default_external_checks: "yes" }],
  ["non-array items", { items: {} }],
  ["more than 20 items", {
    items: Array.from({ length: 21 }, (_, i) => ({ id: `hint_${i + 1}`, ...validHintItem })),
  }],
  ["non-object item", { items: ["x"] }],
  ["unknown item key", { items: [{ ...validHintItem, extra: 1 }] }],
  ["sensitive item key", { items: [{ ...validHintItem, token: "raw" }] }],
  ["sensitive top-level key", { token: "raw" }],
  ["missing title", { items: [{ message: "本文" }] }],
  ["whitespace title", { items: [{ ...validHintItem, title: "   " }] }],
  ["overlong title", { items: [{ ...validHintItem, title: "あ".repeat(201) }] }],
  ["control character in title", { items: [{ ...validHintItem, title: "改行\nあり" }] }],
  ["missing message", { items: [{ title: "確認" }] }],
  ["whitespace message", { items: [{ ...validHintItem, message: "  " }] }],
  ["overlong message", { items: [{ ...validHintItem, message: "あ".repeat(1001) }] }],
  ["NUL in message", { items: [{ ...validHintItem, message: "本文\0evil" }] }],
  ["BEL in message", { items: [{ ...validHintItem, message: "本文\u0007evil" }] }],
  ["ESC in message", { items: [{ ...validHintItem, message: "本文\u001bevil" }] }],
  ["uppercase id", { items: [{ ...validHintItem, id: "Bad" }] }],
  ["leading dash id", { items: [{ ...validHintItem, id: "-bad" }] }],
  ["overlong id", { items: [{ ...validHintItem, id: "a".repeat(65) }] }],
  ["duplicate explicit ids", { items: [{ ...validHintItem, id: "same" }, { ...validHintItem, id: "same" }] }],
  ["generated id collision", { items: [validHintItem, { ...validHintItem, id: "custom_hint_1" }] }],
  ["reserved refetch id", { items: [{ ...validHintItem, id: "refetch_ledger_issues" }] }],
  ["reserved updates id", { items: [{ ...validHintItem, id: "fetch_unfetched_updates" }] }],
  ["invalid kind", { items: [{ ...validHintItem, kind: "other" }] }],
  ["fetch_suggestion kind", { items: [{ ...validHintItem, kind: "fetch_suggestion" }] }],
  ["invalid priority", { items: [{ ...validHintItem, priority: "urgent" }] }],
  ["whitespace channel", { items: [{ ...validHintItem, channel: "   " }] }],
  ["overlong channel", { items: [{ ...validHintItem, channel: "c".repeat(65) }] }],
  ["control character in channel", { items: [{ ...validHintItem, channel: "bad\tchannel" }] }],
  ["empty commands", { items: [{ ...validHintItem, commands: [] }] }],
  ["non-array commands", { items: [{ ...validHintItem, commands: "brief" }] }],
  ["non-string command", { items: [{ ...validHintItem, commands: [1] }] }],
  ["unknown command", { items: [{ ...validHintItem, commands: ["brief", "unknown_cmd"] }] }],
  ["whitespace suggested_command", { items: [{ ...validHintItem, suggested_command: " " }] }],
  ["overlong suggested_command", { items: [{ ...validHintItem, suggested_command: "x".repeat(501) }] }],
  ["control character in suggested_command", { items: [{ ...validHintItem, suggested_command: "echo\u0007x" }] }],
];
for (const [name, raw] of invalidHintCases) {
  test(`normalizeFollowupHintsConfig rejects ${name}`, () => {
    assert.throws(() => normalizeFollowupHintsConfig(raw), { code: "RUNTIME_CONFIG_INVALID" });
  });
}

test("normalizeFollowupHintsConfig allows newline, carriage return, and tab in message but rejects other controls", () => {
  const normalized = normalizeFollowupHintsConfig({
    items: [{ title: "確認", message: "行1\r\n行2\t詳細" }],
  });
  assert.equal(normalized.items[0].message, "行1\r\n行2\t詳細");
  for (const bad of ["a\u0000b", "a\u0007b", "a\u001bb", "a\u000bb", "a\u000cb", "a\u007fb"]) {
    assert.throws(
      () => normalizeFollowupHintsConfig({ items: [{ title: "確認", message: bad }] }),
      { code: "RUNTIME_CONFIG_INVALID" }
    );
  }
});

test("followup_hints normalization integrates with runtime validation and password-like key checks", () => {
  const normalized = normalizeFollowupHintsConfig({
    mode: "replace",
    items: [{
      id: "safe_hint",
      kind: "custom_hint",
      priority: "low",
      channel: "email",
      commands: ["brief"],
      title: "確認",
      message: "本文",
      suggested_command: "echo ok",
    }],
  });
  assert.doesNotThrow(() => assertNoPasswordLikeKeys({ followup_hints: normalized }));
  assert.throws(
    () => assertNoPasswordLikeKeys({ followup_hints: { items: [{ title: "x", message: "y", token: "raw" }] } }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
  assert.doesNotThrow(() => validateRuntime({ followup_hints: normalized }));
  assert.doesNotThrow(() => normalizeRuntime({ followup_hints: normalized }));
  assert.throws(() => validateRuntime({ followup_hints: { mode: "bad" } }), { code: "RUNTIME_CONFIG_INVALID" });
  assert.throws(
    () => normalizeRuntime({ followup_hints: { items: [{ title: "x", message: "y", extra: 1 }] } }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
});

test("buildNextSteps rejects fetch_suggestion user hints and reserved IDs while preserving builtin fetch steps", () => {
  for (const config of [
    { items: [{ id: "refetch_ledger_issues", title: "上書き", message: "本文" }] },
    { items: [{ id: "fetch_unfetched_updates", title: "上書き", message: "本文" }] },
    { items: [{ id: "spoof_fetch", kind: "fetch_suggestion", title: "偽", message: "本文" }] },
  ]) {
    assert.throws(
      () => buildNextSteps({
        command: "ledger_check",
        fetchItemIds: [VALID_IDS[0]],
        runtimeConfig: { followup_hints: config },
      }),
      { code: "RUNTIME_CONFIG_INVALID" }
    );
  }
  const steps = buildNextSteps({
    command: "brief",
    fetchItemIds: [VALID_IDS[0]],
    runtimeConfig: {
      followup_hints: {
        mode: "append",
        items: [{ id: "safe_hint", kind: "custom_hint", title: "確認", message: "本文" }],
      },
    },
  });
  assert.equal(steps[0].id, "fetch_unfetched_updates");
  assert.equal(steps[0].kind, "fetch_suggestion");
  assert.equal(steps[0].source, "builtin");
  assert.deepEqual(steps.map((step) => step.id), ["fetch_unfetched_updates", "check_university_email", "safe_hint"]);
});

test("buildNextSteps adds the default external check only for default-check commands", () => {
  for (const command of ["brief", "get_due_items", "get_course_updates", "get-due-items"]) {
    const steps = buildNextSteps({ command, runtimeConfig: {} });
    assert.equal(steps.length, 1);
    assert.deepEqual(steps[0], {
      id: "check_university_email",
      kind: "external_check",
      priority: "medium",
      channel: "gmail",
      title: "大学メール（Gmail 等）のあわせ確認",
      message: EXTERNAL_CHECK_MESSAGE,
      source: "builtin",
    });
  }
  assert.deepEqual(buildNextSteps({ command: "ledger_check", runtimeConfig: {} }), []);
  assert.deepEqual(buildNextSteps({ command: "ledger-check", runtimeConfig: {} }), []);
  assert.throws(() => buildNextSteps({ command: "unknown", runtimeConfig: {} }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => buildNextSteps({ runtimeConfig: {} }), { code: "INVALID_ARGUMENT" });
});

test("buildNextSteps builds a fetch_updates suggestion with filtered, deduplicated IDs", () => {
  const steps = buildNextSteps({
    command: "get_course_updates",
    runtimeConfig: {},
    fetchItemIds: [
      ...VALID_IDS,
      VALID_IDS[0],
      "bad",
      "wc:C1014:ABCDEF012345",
      "wc:C1014:short",
      "wc:C1014:0123456789ab/extra",
      "md:501:0123456789ab?x=1",
      "xx:C1014:0123456789ab",
      123,
      null,
    ],
  });
  assert.equal(steps.length, 2);
  const [fetchStep, externalStep] = steps;
  assert.equal(fetchStep.id, "fetch_unfetched_updates");
  assert.equal(fetchStep.kind, "fetch_suggestion");
  assert.equal(fetchStep.priority, "medium");
  assert.equal(fetchStep.channel, "university_fetch");
  assert.equal(fetchStep.source, "builtin");
  assert.equal(fetchStep.title, "未取得の新着・更新資料の取得確認");
  assert.ok(fetchStep.message.length > 0);
  assert.equal(fetchStep.suggested_mcp_tool, "fetch_items");
  assert.deepEqual(fetchStep.suggested_args, { item_ids: VALID_IDS, dry_run: true });
  assert.equal(fetchStep.suggested_command, `university-fetch fetch-items --items ${VALID_IDS.join(",")} --dry-run`);
  assert.deepEqual(fetchStep.item_ids, VALID_IDS);
  assert.equal("force" in fetchStep.suggested_args, false);
  assert.equal("total_item_ids" in fetchStep, false);
  assert.equal("truncated" in fetchStep, false);
  assert.equal(externalStep.id, "check_university_email");
});

test("buildNextSteps truncates fetch preview IDs at 20 and reports totals only when truncated", () => {
  const ids = Array.from({ length: 21 }, (_, i) => `site:C${i + 1}:${i.toString(16).padStart(12, "0")}`);
  const [step] = buildNextSteps({ command: "brief", runtimeConfig: {}, fetchItemIds: ids });
  assert.equal(step.item_ids.length, 20);
  assert.deepEqual(step.item_ids, ids.slice(0, 20));
  assert.equal(step.total_item_ids, 21);
  assert.equal(step.truncated, true);
  assert.equal(step.suggested_args.item_ids.length, 20);
  const [exact] = buildNextSteps({ command: "brief", runtimeConfig: {}, fetchItemIds: ids.slice(0, 20) });
  assert.equal(exact.item_ids.length, 20);
  assert.equal("total_item_ids" in exact, false);
  assert.equal("truncated" in exact, false);
});

test("buildNextSteps builds refetch suggestions for ledger_check with force handling", () => {
  const ids = VALID_IDS.slice(0, 2);
  const [defaultStep] = buildNextSteps({ command: "ledger_check", runtimeConfig: {}, fetchItemIds: ids });
  assert.equal(defaultStep.id, "refetch_ledger_issues");
  assert.equal(defaultStep.kind, "fetch_suggestion");
  assert.equal(defaultStep.priority, "high");
  assert.equal(defaultStep.channel, "university_fetch");
  assert.equal(defaultStep.source, "builtin");
  assert.equal(defaultStep.title, "不整合・欠損ファイルの再取得確認");
  assert.ok(defaultStep.message.includes("--dry-run"));
  assert.equal(defaultStep.suggested_mcp_tool, "fetch_items");
  assert.deepEqual(defaultStep.suggested_args, { item_ids: ids, force: true, dry_run: true });
  assert.equal(defaultStep.suggested_command, `university-fetch fetch-items --items ${ids.join(",")} --force --dry-run`);
  assert.deepEqual(defaultStep.item_ids, ids);

  const [noForce] = buildNextSteps({
    command: "brief",
    fetchReason: "refetch",
    forceFetch: false,
    runtimeConfig: {},
    fetchItemIds: ids,
  });
  assert.deepEqual(noForce.suggested_args, { item_ids: ids, dry_run: true });
  assert.equal(noForce.suggested_command, `university-fetch fetch-items --items ${ids.join(",")} --dry-run`);

  const [explicitForce] = buildNextSteps({
    command: "brief",
    fetchReason: "refetch",
    forceFetch: true,
    runtimeConfig: {},
    fetchItemIds: ids,
  });
  assert.equal(explicitForce.suggested_args.force, true);
  assert.match(explicitForce.suggested_command, / --force --dry-run$/);

  const [updates] = buildNextSteps({
    command: "ledger_check",
    fetchReason: "fetch_updates",
    runtimeConfig: {},
    fetchItemIds: ids,
  });
  assert.equal(updates.id, "fetch_unfetched_updates");
  assert.equal("force" in updates.suggested_args, false);

  assert.deepEqual(buildNextSteps({ command: "ledger_check", runtimeConfig: {}, fetchItemIds: ["bad", 1] }), []);
});

test("buildNextSteps applies runtime followup_hints per command and overrides matching IDs in place", () => {
  const runtimeConfig = {
    followup_hints: {
      mode: "append",
      items: [
        {
          id: "custom_brief",
          priority: "high",
          commands: ["brief"],
          channel: "slack",
          title: "独自確認",
          message: "独自メッセージ",
          suggested_command: "university-fetch doctor",
        },
        {
          id: "custom_all",
          kind: "external_check",
          commands: ["all"],
          title: "全コマンド共通",
          message: "共通メッセージ",
        },
        {
          id: "check_university_email",
          commands: ["brief"],
          title: "差し替え外部確認",
          message: "差し替えメッセージ",
        },
      ],
    },
  };
  const briefSteps = buildNextSteps({ command: "brief", runtimeConfig });
  assert.deepEqual(briefSteps.map((step) => step.id), ["check_university_email", "custom_brief", "custom_all"]);
  assert.equal(briefSteps[0].source, "runtime_config");
  assert.equal(briefSteps[0].title, "差し替え外部確認");
  assert.deepEqual(briefSteps[1], {
    id: "custom_brief",
    kind: "custom_hint",
    priority: "high",
    channel: "slack",
    title: "独自確認",
    message: "独自メッセージ",
    suggested_command: "university-fetch doctor",
    source: "runtime_config",
  });
  assert.equal(briefSteps[2].kind, "external_check");
  assert.equal(briefSteps[2].priority, "medium");
  assert.equal(briefSteps[2].source, "runtime_config");

  const dueSteps = buildNextSteps({ command: "get_due_items", runtimeConfig });
  assert.deepEqual(dueSteps.map((step) => step.id), ["check_university_email", "custom_all"]);
  assert.equal(dueSteps[0].source, "builtin");

  const ledgerSteps = buildNextSteps({ command: "ledger_check", runtimeConfig });
  assert.deepEqual(ledgerSteps.map((step) => step.id), ["custom_all"]);
});

test("buildNextSteps supports replace mode and disable_default_external_checks", () => {
  const fetchIds = [VALID_IDS[0]];
  const replaceConfig = {
    followup_hints: {
      mode: "replace",
      items: [{ id: "replace_hint", commands: ["brief"], title: "置換確認", message: "置換本文" }],
    },
  };
  const withFetch = buildNextSteps({ command: "brief", runtimeConfig: replaceConfig, fetchItemIds: fetchIds });
  assert.deepEqual(withFetch.map((step) => step.id), ["fetch_unfetched_updates", "replace_hint"]);
  assert.equal(withFetch[0].source, "builtin");
  assert.equal(withFetch[1].source, "runtime_config");
  const withoutFetch = buildNextSteps({ command: "brief", runtimeConfig: replaceConfig });
  assert.deepEqual(withoutFetch.map((step) => step.id), ["replace_hint"]);

  const disabledConfig = {
    followup_hints: {
      disable_default_external_checks: true,
      items: [{ id: "only_hint", commands: ["all"], title: "個別確認", message: "個別本文" }],
    },
  };
  const disabled = buildNextSteps({ command: "get_course_updates", runtimeConfig: disabledConfig });
  assert.deepEqual(disabled.map((step) => step.id), ["only_hint"]);
});

test("buildNextSteps redacts sensitive runtime hint strings and exposes no sensitive keys", () => {
  const runtimeConfig = {
    followup_hints: {
      items: [{
        id: "secret_hint",
        channel: "email token=CANARY_CHANNEL",
        title: "確認 token=CANARY_TITLE",
        message: "Authorization: Bearer CANARY",
        suggested_command: "echo password=CANARY_CMD",
      }],
    },
  };
  const steps = buildNextSteps({ command: "brief", runtimeConfig });
  const hint = steps.find((step) => step.id === "secret_hint");
  const serialized = JSON.stringify(steps);
  for (const canary of ["CANARY_CHANNEL", "CANARY_TITLE", "CANARY_CMD"]) {
    assert.ok(!serialized.includes(canary), `canary leaked: ${canary}`);
  }
  assert.equal(hint.message, "Authorization: Bearer [REDACTED]");
  assert.equal(hint.message.includes("CANARY"), false);
  assert.match(hint.title, /\[REDACTED\]/);
  assert.match(hint.message, /\[REDACTED\]/);
  assert.match(hint.channel, /\[REDACTED\]/);
  assert.match(hint.suggested_command, /\[REDACTED\]/);
  for (const step of steps) {
    for (const key of Object.keys(step)) {
      assert.equal(SENSITIVE_PARAM_PATTERN.test(key), false, `sensitive key: ${key}`);
    }
    for (const field of ["id", "kind", "priority", "title", "message", "source"]) {
      assert.equal(typeof step[field], "string", `missing ${field}`);
    }
  }
  assert.doesNotThrow(() => assertNoPasswordLikeKeys({ steps }));
});

test("buildNextSteps loads followup_hints from runtime.json when runtimeConfig is omitted", (t) => {
  const dir = tempDir(t);
  const env = makeEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, {
    followup_hints: {
      items: [{ id: "from_file", commands: ["brief"], title: "ファイル設定", message: "ファイル本文" }],
    },
  });
  const loaded = loadRuntimeConfig({ env });
  assert.equal(loaded.data.followup_hints.items[0].id, "from_file");
  const steps = buildNextSteps({ command: "brief", env });
  assert.deepEqual(steps.map((step) => step.id), ["check_university_email", "from_file"]);
  const overridden = buildNextSteps({
    command: "brief",
    env,
    runtimeConfig: { followup_hints: { disable_default_external_checks: true } },
  });
  assert.deepEqual(overridden, []);
});

test("runtime config loading rejects invalid followup_hints", (t) => {
  const dir = tempDir(t);
  const env = makeEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, {
    followup_hints: { items: [{ title: "x", message: "y", extra: true }] },
  });
  assert.throws(() => loadRuntimeConfig({ env }), { code: "RUNTIME_CONFIG_INVALID" });
  assert.throws(() => buildNextSteps({ command: "brief", env }), { code: "RUNTIME_CONFIG_INVALID" });
});

test("config show omits followup_hints when unset and sanitizes it when configured", (t) => {
  const dir = tempDir(t);
  const env = makeEnv(dir);
  const runtimePath = writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, { base_dir: path.join(dir, "materials") });
  const unset = runConfigShow({ env, platform: "linux" });
  assert.equal("followup_hints" in unset.effective, false);
  assert.equal("followup_hints" in unset.user_overrides, false);

  writeJson(runtimePath, {
    followup_hints: {
      mode: "replace",
      items: [{
        id: "config_show_hint",
        commands: ["brief"],
        channel: "email",
        title: "確認 token=CANARY_SHOW_TITLE",
        message: "Authorization: Bearer CANARY",
        suggested_command: "echo password=CANARY_SHOW_CMD",
      }],
    },
  });
  const shown = runConfigShow({ env, platform: "linux" });
  const serialized = JSON.stringify(shown);
  for (const canary of ["CANARY_SHOW_TITLE", "CANARY_SHOW_CMD"]) {
    assert.ok(!serialized.includes(canary), `config show leaked ${canary}`);
  }
  for (const section of [shown.effective.followup_hints, shown.user_overrides.followup_hints]) {
    assert.equal(section.mode, "replace");
    assert.equal(section.disable_default_external_checks, false);
    assert.equal(section.items.length, 1);
    assert.equal(section.items[0].id, "config_show_hint");
    assert.equal(section.items[0].kind, "custom_hint");
    assert.equal(section.items[0].priority, "medium");
    assert.deepEqual(section.items[0].commands, ["brief"]);
    assert.equal(section.items[0].message, "Authorization: Bearer [REDACTED]");
    assert.equal(section.items[0].message.includes("CANARY"), false);
    assert.match(section.items[0].title, /\[REDACTED\]/);
    assert.match(section.items[0].message, /\[REDACTED\]/);
    assert.match(section.items[0].suggested_command, /\[REDACTED\]/);
  }
  writeJson(runtimePath, {});
  const cleared = runConfigShow({ env, platform: "linux" });
  assert.equal("followup_hints" in cleared.effective, false);
});

test("getCourseUpdates includes next_steps for unfetched additions without altering existing fields", async (t) => {
  const dir = tempDir(t, "university-fetch-next-updates-");
  const env = makeEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, {});
  const courseMapPath = writeJson(path.join(dir, "course-folders.json"), {
    version: 1,
    base_dir: path.join(dir, "materials"),
    courses: [{ folder: "模擬講義", keys: ["site:C1023"], names: ["模擬講義"] }],
  });
  const site = {
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    course_url: "https://materials.example.test/logic/",
  };
  const itemA = "site:C1023:aaaaaaaaaaaa";
  const itemB = "site:C1023:bbbbbbbbbbbb";
  let listed = [{
    item_id: itemA,
    title: "旧教材",
    url: "https://materials.example.test/a.pdf",
    kind_hint: "file",
  }];
  const readers = {
    site: {
      roster: () => ({ courses: [site], warnings: [] }),
      list: () => ({ items: listed, warnings: [] }),
    },
  };
  const options = {
    source: "site",
    snapshotDir: path.join(dir, "snapshots"),
    manifestPath: path.join(dir, "manifest.json"),
    courseMapPath,
    env,
  };
  const run = (at) => getCourseUpdates(options, { readers, now: () => new Date(at) });
  const baseline = await run("2026-12-01T00:00:00.000Z");
  assert.deepEqual(baseline.candidates, []);
  assert.equal(baseline.coverage[0].status, "baseline_created");
  assert.ok(Array.isArray(baseline.next_steps));
  assert.deepEqual(baseline.next_steps.map((step) => step.id), ["check_university_email"]);

  listed = [{
    item_id: itemB,
    title: "新教材",
    url: "https://materials.example.test/b.pdf",
    kind_hint: "file",
  }];
  const updated = await run("2026-12-02T00:00:00.000Z");
  assert.deepEqual(updated.candidates.map((row) => [row.kind, row.item_id]).sort(), [
    ["added", itemB],
    ["removed", itemA],
  ]);
  assert.equal(updated.ok, true);
  assert.equal(updated.committed, undefined);
  assert.ok(updated.timings_ms.total_ms >= 0);
  assert.deepEqual(updated.next_steps.map((step) => step.id), ["fetch_unfetched_updates", "check_university_email"]);
  assert.deepEqual(updated.next_steps[0].item_ids, [itemB]);

  listed = [
    { item_id: itemB, title: "新教材", url: "https://materials.example.test/b.pdf", kind_hint: "file" },
    { item_id: "site:C1023:cccccccccccc", title: "限定公開教材", url: "", kind_hint: "file" },
    { item_id: "site:C1023:dddddddddddd", title: "ラベル", url: "", kind_hint: "label" },
  ];
  const unfetchable = await run("2026-12-03T00:00:00.000Z");
  assert.deepEqual(
    unfetchable.candidates.map((row) => [row.kind, row.item_id, row.available]).sort(),
    [
      ["added", "site:C1023:cccccccccccc", false],
      ["added", "site:C1023:dddddddddddd", null],
    ].sort()
  );
  assert.deepEqual(unfetchable.next_steps.map((step) => step.id), ["check_university_email"]);
});

test("getDueItems includes next_steps using runtimeConfig and env", async (t) => {
  const dir = tempDir(t, "university-fetch-next-due-");
  const env = makeEnv(dir);
  const courseSitesPath = writeJson(path.join(dir, "course-sites.json"), {
    courses: [{
      course_code: "C1023",
      course_name: "模擬講義入門",
      course_url: "https://materials.example.test/sample-course/",
      parser: "logic-schedule",
    }],
  });
  const courseMapPath = writeJson(path.join(dir, "course-folders.json"), {
    version: 1,
    base_dir: path.join(dir, "materials"),
    courses: [],
  });
  const manifestPath = path.join(dir, "manifest.json");
  t.mock.method(globalThis, "fetch", async () => new Response(
    "<table><tr><th>回</th><th>テーマ</th><th>内容</th><th>提出期限</th><th>スライド</th></tr>" +
    '<tr><td>2 (2026/12/04)</td><td>レポート</td><td>説明</td><td>2026/12/07</td>' +
    '<td><a href="./2.pdf">PDF</a></td></tr></table>'
  ));
  const baseArgs = {
    source: "site",
    course: "C1023",
    courseSitesPath,
    courseMapPath,
    manifestPath,
    env,
    include_body: false,
  };
  const withDefault = await getDueItems(baseArgs);
  assert.equal(withDefault.ok, true);
  assert.equal(withDefault.by_course.C1023[0].due_at, "2026-12-07");
  assert.ok(Array.isArray(withDefault.next_steps));
  assert.deepEqual(withDefault.next_steps.map((step) => step.id), ["check_university_email"]);
  assert.equal(withDefault.confirmed, undefined);

  const withHints = await getDueItems({
    ...baseArgs,
    runtimeConfig: {
      followup_hints: {
        mode: "replace",
        items: [{ id: "due_hint", commands: ["get_due_items"], title: "期限確認", message: "期限を見てください" }],
      },
    },
  });
  assert.deepEqual(withHints.next_steps.map((step) => step.id), ["due_hint"]);
  assert.equal(withHints.next_steps[0].source, "runtime_config");
});
