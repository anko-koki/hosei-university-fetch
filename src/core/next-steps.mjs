import {
  DEFAULT_EXTERNAL_CHECK_COMMANDS,
  NEXT_STEP_COMMANDS,
  RESERVED_FETCH_SUGGESTION_IDS,
  loadRuntimeConfig,
  normalizeFollowupHintsConfig,
} from "./runtime-config.mjs";
import { publicResult, redactText } from "./redact.mjs";
import { UniversityFetchError } from "./schema.mjs";

export { DEFAULT_EXTERNAL_CHECK_COMMANDS, NEXT_STEP_COMMANDS, normalizeFollowupHintsConfig };

const FETCH_ITEM_ID_RE = /^(wc|md|site):[^:/?#\s]+:[a-f0-9]{12}$/;
const MAX_PREVIEW_ITEM_IDS = 20;

function normalizeNextStepCommand(command) {
  if (typeof command !== "string") {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Unknown next_steps command. Allowed commands: ${NEXT_STEP_COMMANDS.join(", ")}.`
    );
  }
  const normalized = command.trim().toLowerCase().replace(/-/g, "_");
  if (!NEXT_STEP_COMMANDS.includes(normalized)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Unknown next_steps command. Allowed commands: ${NEXT_STEP_COMMANDS.join(", ")}.`
    );
  }
  return normalized;
}

function previewItemIds(fetchItemIds) {
  const seen = new Set();
  const allIds = [];
  if (!Array.isArray(fetchItemIds)) return allIds;
  for (const id of fetchItemIds) {
    if (typeof id !== "string" || !FETCH_ITEM_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    allIds.push(id);
  }
  return allIds;
}

function fetchSuggestionStep({ command, allIds, fetchReason, forceFetch }) {
  const itemIds = allIds.slice(0, MAX_PREVIEW_ITEM_IDS);
  const truncation = allIds.length > MAX_PREVIEW_ITEM_IDS
    ? { total_item_ids: allIds.length, truncated: true }
    : {};
  const reason = fetchReason ?? (command === "ledger_check" ? "refetch" : "fetch_updates");
  if (reason === "refetch") {
    const useForce = forceFetch !== undefined ? Boolean(forceFetch) : true;
    return {
      id: "refetch_ledger_issues",
      kind: "fetch_suggestion",
      priority: "high",
      channel: "university_fetch",
      title: "不整合・欠損ファイルの再取得確認",
      message: "不整合・欠損ファイルは自動取得されません。まず --dry-run で取得計画を確認し、内容に問題がなければ承認後に fetch-items で再取得してください。",
      source: "builtin",
      suggested_mcp_tool: "fetch_items",
      suggested_args: {
        item_ids: itemIds,
        ...(useForce ? { force: true } : {}),
        dry_run: true,
      },
      suggested_command: `university-fetch fetch-items --items ${itemIds.join(",")}${useForce ? " --force" : ""} --dry-run`,
      item_ids: itemIds,
      ...truncation,
    };
  }
  return {
    id: "fetch_unfetched_updates",
    kind: "fetch_suggestion",
    priority: "medium",
    channel: "university_fetch",
    title: "未取得の新着・更新資料の取得確認",
    message: "未取得の新着・更新候補から必要な項目を選び、まず --dry-run で取得計画を確認したうえで、fetch-items による取得を検討してください。",
    source: "builtin",
    suggested_mcp_tool: "fetch_items",
    suggested_args: {
      item_ids: itemIds,
      dry_run: true,
    },
    suggested_command: `university-fetch fetch-items --items ${itemIds.join(",")} --dry-run`,
    item_ids: itemIds,
    ...truncation,
  };
}

function customHintStep(item) {
  return {
    id: item.id,
    kind: item.kind,
    priority: item.priority,
    ...(item.channel !== undefined ? { channel: redactText(item.channel) } : {}),
    title: redactText(item.title),
    message: redactText(item.message),
    ...(item.suggested_command !== undefined ? { suggested_command: redactText(item.suggested_command) } : {}),
    source: "runtime_config",
  };
}

export function buildNextSteps({
  command,
  fetchItemIds = [],
  fetchReason,
  forceFetch,
  runtimeConfig,
  env = process.env,
} = {}) {
  const normalizedCommand = normalizeNextStepCommand(command);
  const cfg = runtimeConfig ?? loadRuntimeConfig({ env }).data;
  const hints = normalizeFollowupHintsConfig(cfg?.followup_hints);
  const steps = [];

  const allIds = previewItemIds(fetchItemIds);
  if (allIds.length > 0) {
    steps.push(fetchSuggestionStep({ command: normalizedCommand, allIds, fetchReason, forceFetch }));
  }

  const suppressDefaultExternalCheck =
    hints?.mode === "replace" || hints?.disable_default_external_checks === true;
  if (DEFAULT_EXTERNAL_CHECK_COMMANDS.includes(normalizedCommand) && !suppressDefaultExternalCheck) {
    steps.push({
      id: "check_university_email",
      kind: "external_check",
      priority: "medium",
      channel: "gmail",
      title: "大学メール（Gmail 等）のあわせ確認",
      message: "WebClass・Moodle・Hoppii に載らない教員からの直接メール、休講・補講連絡、課題条件の変更、Google Classroom 通知、メール添付資料の抜け漏れがないか、連携済みの大学メール（Gmail 等）もあわせて確認してください。",
      source: "builtin",
    });
  }

  const reservedFetchIds = new Set(RESERVED_FETCH_SUGGESTION_IDS);
  for (const item of hints?.items ?? []) {
    if (!item.commands.includes("all") && !item.commands.includes(normalizedCommand)) continue;
    const step = customHintStep(item);
    // User hints must never inject or override built-in fetch suggestions.
    if (step.kind === "fetch_suggestion" || reservedFetchIds.has(step.id)) continue;
    const existingIndex = steps.findIndex((existing) => existing.id === step.id);
    if (existingIndex >= 0) {
      if (steps[existingIndex].kind === "fetch_suggestion" && steps[existingIndex].source === "builtin") continue;
      steps[existingIndex] = step;
    } else {
      steps.push(step);
    }
  }

  return publicResult(steps);
}
