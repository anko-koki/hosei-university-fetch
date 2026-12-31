import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MCP_TOOLS, createMcpHandler } from "../src/mcp/server.mjs";
import { UniversityFetchError, getSyllabusInfo } from "../src/index.mjs";
import { sanitizeHoppiiValue } from "../src/sources/hoppii.mjs";
import {
  MCP_CLI_TOOL_MAP,
  CLI_TO_MCP_TOOL_MAP,
  KNOWN_MCP_COMMANDS,
  CLI_COMMAND_FLAGS,
  CLI_ONLY_COMMAND_SPECS,
  CLI_ONLY_COMMANDS,
  listCliSchemaCommands,
  describeCliSchemaCommand,
  resolveMcpCommand,
  validateMcpToolArgs,
  parseArgsFileText,
  extractToolArgsFromFlags,
  mcpPropertyFlagNames,
  parseBooleanFlag,
  parseIntegerFlag,
  parseConcurrencyFlag,
  stripPendingPath,
  formatCliErrorPayload,
  dispatchMcpParityCommand,
  computeMcpCliExitCode,
} from "../src/cli/mcp-parity.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "bin/university-fetch.mjs");

const HANDLER_KEY = {
  auth_status: "getAuthStatus",
  list_courses: "listCourses",
  list_items: "listItems",
  resolve_items: "resolveItems",
  fetch_items: "fetchItems",
  get_due_items: "getDueItems",
  sweep_due_text: "sweepDueText",
  get_timetable: "getTimetable",
  get_syllabus_info: "getSyllabusInfo",
  search_syllabus: "searchSyllabus",
  search_opac: "searchOpac",
  get_opac_item: "getOpacItem",
  list_faculty_news: "listFacultyNews",
  get_faculty_news_item: "getFacultyNewsItem",
  diff_tasks: "diffTasks",
  search_materials: "searchMaterials",
  get_course_updates: "getCourseUpdates",
  list_hoppii_items: "listHoppiiItems",
  get_hoppii_item: "getHoppiiItem",
  ledger_check: "ledgerCheck",
  brief: "getBrief",
};

function toolByName(name) {
  const tool = MCP_TOOLS.find((candidate) => candidate.name === name);
  assert.ok(tool, `missing MCP tool: ${name}`);
  return tool;
}

function firstEnumValue(toolName, property) {
  const schema = toolByName(toolName).inputSchema.properties[property];
  assert.ok(Array.isArray(schema.enum) && schema.enum.length > 0, `${toolName}.${property} enum`);
  return schema.enum[0];
}

function makeTmp(t, prefix = "uf-parity-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args, { input, env } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    input,
    env: { ...process.env, ...(env || {}) },
  });
}

function runCliAsync(args, { input, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...(env || {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

async function runCliBatches(argLists, batchSize = 4) {
  const results = [];
  for (let i = 0; i < argLists.length; i += batchSize) {
    const batch = argLists.slice(i, i + batchSize);
    const settled = await Promise.all(
      batch.map((args) => runCliAsync(args, { input: "" }))
    );
    results.push(...settled);
  }
  return results;
}

// ---------------------------------------------------------------------------
// 1. Strict 21-tool 1:1 drift-prevention lock
// ---------------------------------------------------------------------------
test("parity drift lock: exact 21-tool bijection between MCP_TOOLS and CLI command map", () => {
  const toolNames = MCP_TOOLS.map((tool) => tool.name);
  assert.equal(toolNames.length, 21);
  assert.deepEqual(Object.keys(MCP_CLI_TOOL_MAP), toolNames);
  assert.equal(Object.keys(MCP_CLI_TOOL_MAP).length, 21);
  assert.equal(Object.keys(CLI_TO_MCP_TOOL_MAP).length, 21);

  for (const [tool, command] of Object.entries(MCP_CLI_TOOL_MAP)) {
    assert.equal(command, tool.replaceAll("_", "-"), `${tool} canonical CLI command`);
    assert.equal(CLI_TO_MCP_TOOL_MAP[command], tool);
    assert.ok(KNOWN_MCP_COMMANDS.has(command), `missing kebab alias ${command}`);
    assert.ok(KNOWN_MCP_COMMANDS.has(tool), `missing snake alias ${tool}`);

    const kebab = resolveMcpCommand(command);
    assert.equal(kebab.tool, tool);
    assert.equal(kebab.canonicalCommand, command);
    assert.equal(kebab.alias, "kebab-case");
    const snake = resolveMcpCommand(tool);
    assert.equal(snake.tool, tool);
    assert.equal(snake.canonicalCommand, command);
    assert.equal(snake.alias, tool === command ? "kebab-case" : "snake_case");
  }
  assert.equal(KNOWN_MCP_COMMANDS.size, 41);
  assert.equal(resolveMcpCommand("not-a-tool"), null);
});

test("parity drift lock: every MCP inputSchema property maps to a CLI flag and --args-file key", () => {
  for (const tool of MCP_TOOLS) {
    const properties = Object.keys(tool.inputSchema.properties ?? {});
    for (const property of properties) {
      const schema = tool.inputSchema.properties[property];
      const sample =
        Array.isArray(schema.enum)
          ? schema.enum[0]
          : schema.type === "boolean"
            ? false
            : schema.type === "integer"
              ? (schema.default ?? schema.minimum ?? 1)
              : schema.type === "array"
                ? ["sample"]
                : schema.type === "object"
                  ? {}
                  : "sample";

      // Accepted via --args-file JSON object with exact schema key.
      const parsed = parseArgsFileText(JSON.stringify({ [property]: sample }), tool.name);
      assert.deepEqual(parsed, { [property]: sample });

      const flagNames = mcpPropertyFlagNames(property);
      assert.ok(flagNames.length > 0, `${tool.name}.${property} has no flag alias`);
      if (property === "resolved_items" || property === "notion_tasks") {
        assert.deepEqual(
          flagNames,
          ["input"],
          `${tool.name}.${property} must map to the existing --input CLI flag`
        );
      } else {
        assert.ok(
          flagNames.includes(property.replaceAll("_", "-")),
          `${tool.name}.${property} must include kebab-case flag`
        );
      }

      // resolved_items / notion_tasks are supplied through --input / --args-file
      // rather than scalar CLI flags; both are covered by subprocess tests below.
      if (property === "resolved_items" || property === "notion_tasks") continue;

      const flagName = flagNames[0];
      let flagArg;
      let expected;
      if (schema.type === "boolean") {
        flagArg = true;
        expected = true;
      } else if (schema.type === "integer") {
        flagArg = String(sample);
        expected = Number(sample);
      } else if (schema.type === "array") {
        flagArg = "a,b";
        expected = ["a", "b"];
      } else {
        flagArg = String(sample);
        expected = String(sample);
      }
      const extracted = extractToolArgsFromFlags(tool.name, { [flagName]: flagArg });
      assert.deepEqual(
        extracted,
        { [property]: expected },
        `${tool.name}.${property} via --${flagName}`
      );
    }
  }
});

test("schema registry bijection: all 21 MCP commands + 10 CLI-only commands match MCP_TOOLS and CLI_COMMAND_FLAGS", () => {
  // Mirrors bin/university-fetch.mjs KNOWN_COMMANDS = CLI_ONLY_COMMANDS + KNOWN_MCP_COMMANDS.
  const expectedKnownCommands = new Set([...CLI_ONLY_COMMANDS, ...KNOWN_MCP_COMMANDS]);
  const expectedCanonicalCommands = new Set([
    ...CLI_ONLY_COMMANDS,
    ...Object.values(MCP_CLI_TOOL_MAP),
  ]);
  assert.equal(expectedKnownCommands.size, 51);
  assert.equal(expectedCanonicalCommands.size, 31);
  assert.equal(CLI_ONLY_COMMANDS.size, 10);
  assert.deepEqual(
    new Set(CLI_ONLY_COMMANDS),
    new Set([
      "schema", "help", "init", "doctor", "config", "courses",
      "login", "browser-stop", "auth-set", "auth-clear",
    ])
  );
  assert.deepEqual(new Set(Object.keys(CLI_ONLY_COMMAND_SPECS)), new Set(CLI_ONLY_COMMANDS));
  assert.deepEqual(new Set(Object.keys(CLI_COMMAND_FLAGS)), expectedCanonicalCommands);
  assert.deepEqual(
    new Set(Object.values(MCP_CLI_TOOL_MAP)),
    new Set(MCP_TOOLS.map((tool) => tool.name.replaceAll("_", "-")))
  );

  const summaries = listCliSchemaCommands();
  assert.equal(summaries.length, 31);
  assert.equal(new Set(summaries.map((entry) => entry.command)).size, 31);
  assert.deepEqual(new Set(summaries.map((entry) => entry.command)), expectedCanonicalCommands);
  assert.equal(summaries.filter((entry) => entry.mcp_tool !== null).length, 21);
  assert.equal(summaries.filter((entry) => entry.mcp_tool === null).length, 10);
  // Every KNOWN_MCP_COMMANDS alias (kebab and snake) resolves to the same detail.
  for (const alias of KNOWN_MCP_COMMANDS) {
    const resolved = resolveMcpCommand(alias);
    assert.deepEqual(
      describeCliSchemaCommand(alias),
      describeCliSchemaCommand(resolved.canonicalCommand),
      alias
    );
  }

  for (const summary of summaries) {
    assert.deepEqual(Object.keys(summary), [
      "command", "aliases", "mcp_tool", "category", "description",
      "read_only", "side_effects", "supports_args_file", "subcommands",
    ]);
    assert.equal(typeof summary.category, "string");
    assert.ok(summary.category.length > 0);
    assert.equal(typeof summary.description, "string");
    assert.ok(summary.description.length > 0);
    assert.equal(typeof summary.read_only, "boolean");
    assert.equal(typeof summary.supports_args_file, "boolean");
    assert.ok(Array.isArray(summary.aliases));
    assert.ok(Array.isArray(summary.subcommands));
    assert.equal(summary.side_effects === null, summary.read_only);

    const detail = describeCliSchemaCommand(summary.command);
    assert.deepEqual(Object.keys(detail), [
      "command", "aliases", "mcp_tool", "category", "description", "read_only",
      "side_effects", "supports_args_file", "args_file_schema",
      ...(summary.command === "fetch-items" ? ["cli_defaults"] : []),
      "cli_flags", "property_to_flags", "input_schema",
      ...(CLI_ONLY_COMMAND_SPECS[summary.command]?.subcommand_schemas
        ? ["subcommand_schemas"]
        : []),
      "subcommands",
    ]);
    assert.equal(detail.command, summary.command);
    assert.equal(detail.mcp_tool, summary.mcp_tool);
    assert.deepEqual(detail.aliases, summary.aliases);
    assert.equal(detail.read_only, summary.read_only);
    assert.equal(detail.side_effects, summary.side_effects);
    assert.deepEqual(detail.subcommands, summary.subcommands);
    assert.equal(detail.input_schema.type, "object");
    const expectedFlags = [
      ...new Set([...(CLI_COMMAND_FLAGS[summary.command] ?? []), "pretty", "help"]),
    ];
    assert.deepEqual(detail.cli_flags, expectedFlags);
    assert.equal(new Set(detail.cli_flags).size, detail.cli_flags.length);

    if (summary.mcp_tool !== null) {
      const tool = toolByName(summary.mcp_tool);
      assert.equal(summary.command, MCP_CLI_TOOL_MAP[summary.mcp_tool]);
      assert.deepEqual(summary.aliases, [summary.mcp_tool]);
      assert.equal(summary.supports_args_file, true);
      assert.equal(summary.read_only, tool.annotations.readOnlyHint === true);
      assert.equal(summary.description, tool.description);
      assert.deepEqual(summary.subcommands, []);
      assert.equal(detail.supports_args_file, true);
      assert.equal(detail.args_file_schema, tool.inputSchema);
      assert.equal(detail.input_schema, tool.inputSchema);
      assert.deepEqual(Object.keys(detail.property_to_flags), Object.keys(tool.inputSchema.properties ?? {}));
      for (const property of Object.keys(tool.inputSchema.properties ?? {})) {
        assert.deepEqual(detail.property_to_flags[property], mcpPropertyFlagNames(property));
        for (const flag of detail.property_to_flags[property]) {
          assert.ok(
            detail.cli_flags.includes(flag),
            `${summary.command}.${property} flag ${flag} missing from cli_flags`
          );
          assert.notEqual(flag, "resolved-items", `${summary.command} must not advertise --resolved-items`);
          assert.notEqual(flag, "notion-tasks", `${summary.command} must not advertise --notion-tasks`);
        }
      }
    } else {
      assert.equal(summary.supports_args_file, false);
      assert.deepEqual(summary.aliases, []);
      assert.ok(CLI_ONLY_COMMANDS.has(summary.command));
      assert.equal(detail.supports_args_file, false);
      assert.equal(detail.args_file_schema, null);
      assert.deepEqual(detail.property_to_flags, {});
      assert.equal(detail.input_schema.additionalProperties, false);
      assert.equal(detail.input_schema.properties.flags.type, "object");
      assert.equal(detail.input_schema.properties.flags.additionalProperties, false);
      assert.deepEqual(
        Object.keys(detail.input_schema.properties.flags.properties),
        expectedFlags
      );
    }
  }

  assert.deepEqual(describeCliSchemaCommand("config").subcommands, ["path", "show", "set", "unset"]);
  assert.deepEqual(describeCliSchemaCommand("courses").subcommands, ["init", "add"]);
  assert.deepEqual(describeCliSchemaCommand("schema").subcommands, []);
  assert.deepEqual(listCliSchemaCommands().find((entry) => entry.command === "schema").subcommands, []);
  assert.throws(
    () => describeCliSchemaCommand("unknown-cmd"),
    (err) => err.code === "UNKNOWN_COMMAND" && /unknown-cmd/.test(err.message)
  );
});

test("CLI-only schemas encode required flags, enums, stdin note, and per-subcommand constraints", () => {
  const authSet = describeCliSchemaCommand("auth-set");
  const authSetSchema = authSet.input_schema;
  assert.deepEqual(authSetSchema.required, ["flags"]);
  assert.deepEqual(authSetSchema.properties.flags.required, ["source", "username"]);
  assert.equal(authSetSchema.properties.flags.properties.source.type, "string");
  assert.deepEqual(
    authSetSchema.properties.flags.properties.source.enum,
    ["webclass", "moodle"]
  );
  assert.equal(authSetSchema.properties.flags.properties.username.type, "string");
  assert.equal(authSetSchema.properties.flags.properties.username.minLength, 1);
  assert.deepEqual(
    authSetSchema.properties.flags.properties.backend.enum,
    ["keychain", "secret_service"]
  );
  assert.equal(authSetSchema.properties.flags.required.includes("backend"), false);
  assert.match(authSetSchema.description, /password/i);
  assert.match(authSetSchema.description, /stdin/i);
  assert.match(authSetSchema.stdin, /password/i);
  assert.match(authSetSchema.stdin, /stdin/i);

  const authClear = describeCliSchemaCommand("auth-clear");
  const authClearSchema = authClear.input_schema;
  assert.deepEqual(authClearSchema.required, ["flags"]);
  assert.deepEqual(authClearSchema.properties.flags.required, ["source"]);
  assert.deepEqual(
    authClearSchema.properties.flags.properties.source.enum,
    ["webclass", "moodle", "all"]
  );
  assert.deepEqual(
    authClearSchema.properties.flags.properties.backend.enum,
    ["keychain", "secret_service"]
  );
  assert.equal("username" in authClearSchema.properties.flags.properties, false);

  const config = describeCliSchemaCommand("config");
  assert.deepEqual(
    Object.keys(config.input_schema.subcommand_schemas),
    ["path", "show", "set", "unset"]
  );
  assert.deepEqual(config.subcommand_schemas, config.input_schema.subcommand_schemas);
  const configSubs = config.input_schema.subcommand_schemas;
  for (const sub of ["path", "show"]) {
    assert.equal(configSubs[sub].properties.positional.minItems, 0);
    assert.equal(configSubs[sub].properties.positional.maxItems, 0);
    assert.deepEqual(configSubs[sub].allowed_flags, []);
    assert.deepEqual(configSubs[sub].required_flags, []);
    assert.deepEqual(Object.keys(configSubs[sub].properties.flags.properties), []);
  }
  assert.equal(configSubs.set.properties.positional.minItems, 2);
  assert.equal(configSubs.set.properties.positional.maxItems, 2);
  assert.deepEqual(configSubs.set.properties.positional.item_names, ["key", "value"]);
  assert.deepEqual(configSubs.set.required, ["positional"]);
  assert.equal(configSubs.unset.properties.positional.minItems, 1);
  assert.equal(configSubs.unset.properties.positional.maxItems, 1);
  assert.deepEqual(configSubs.unset.properties.positional.item_names, ["key"]);
  assert.deepEqual(configSubs.unset.required, ["positional"]);

  const courses = describeCliSchemaCommand("courses");
  const coursesSubs = courses.input_schema.subcommand_schemas;
  assert.deepEqual(courses.subcommand_schemas, coursesSubs);
  assert.deepEqual(Object.keys(coursesSubs), ["init", "add"]);
  const initSub = coursesSubs.init;
  assert.deepEqual(initSub.allowed_flags, [
    "source",
    "base-dir",
    "course-map",
    "profile-dir",
    "browser-port",
    "headed",
    "vpn-mode",
  ]);
  assert.deepEqual(
    Object.keys(initSub.properties.flags.properties),
    initSub.allowed_flags
  );
  assert.deepEqual(initSub.required_flags, []);
  assert.equal(initSub.properties.flags.properties.source.enum.includes("all"), true);
  assert.equal(initSub.properties.flags.properties.headed.type, "boolean");
  for (const forbidden of ["code", "folder", "moodle-id", "webclass-code", "alias"]) {
    assert.equal(initSub.allowed_flags.includes(forbidden), false, forbidden);
    assert.equal(forbidden in initSub.properties.flags.properties, false, forbidden);
  }

  const addSub = coursesSubs.add;
  assert.deepEqual(addSub.allowed_flags, [
    "code",
    "folder",
    "moodle-id",
    "webclass-code",
    "alias",
    "base-dir",
    "course-map",
  ]);
  assert.deepEqual(
    Object.keys(addSub.properties.flags.properties),
    addSub.allowed_flags
  );
  assert.deepEqual(addSub.required_flags, ["code", "folder"]);
  assert.deepEqual(addSub.properties.flags.required, ["code", "folder"]);
  assert.deepEqual(courses.subcommand_schemas.add.required, ["flags"]);
  assert.deepEqual(
    courses.subcommand_schemas.add.properties.flags.required,
    ["code", "folder"]
  );
  for (const forbidden of [
    "source",
    "headed",
    "vpn-mode",
    "profile-dir",
    "browser-port",
  ]) {
    assert.equal(addSub.allowed_flags.includes(forbidden), false, forbidden);
    assert.equal(forbidden in addSub.properties.flags.properties, false, forbidden);
  }

  const schemaDetail = describeCliSchemaCommand("schema");
  assert.equal(schemaDetail.input_schema.properties.positional.minItems, 0);
  assert.equal(schemaDetail.input_schema.properties.positional.maxItems, 1);
  assert.equal(schemaDetail.input_schema.properties.positional.items.type, "string");
});

test("schema exposes --input mapping, CLI fetch-items actor default, and init side effects", () => {
  const fetchDetail = describeCliSchemaCommand("fetch-items");
  assert.deepEqual(fetchDetail.property_to_flags.resolved_items, ["input"]);
  assert.equal(fetchDetail.cli_flags.includes("resolved-items"), false);
  assert.equal(fetchDetail.cli_flags.includes("input"), true);
  assert.deepEqual(fetchDetail.cli_defaults, {
    actor: "cli",
    env: "UNIVERSITY_FETCH_ACTOR",
  });
  assert.equal(fetchDetail.args_file_schema.properties.actor.default, "mcp");

  const diffDetail = describeCliSchemaCommand("diff-tasks");
  assert.deepEqual(diffDetail.property_to_flags.notion_tasks, ["input"]);
  assert.equal(diffDetail.cli_flags.includes("notion-tasks"), false);
  assert.equal(diffDetail.cli_flags.includes("input"), true);

  const initDetail = describeCliSchemaCommand("init");
  assert.match(initDetail.side_effects, /runtime\.json/);
  assert.match(initDetail.side_effects, /course-folders\.json/);
  assert.match(initDetail.side_effects, /base_dir/);
});

test("schema search-materials exposes exact MCP inputSchema, snake alias, and all new CLI flags", () => {
  const tool = toolByName("search_materials");
  const kebab = describeCliSchemaCommand("search-materials");
  const snake = describeCliSchemaCommand("search_materials");
  assert.deepEqual(snake, kebab);
  assert.equal(kebab.command, "search-materials");
  assert.equal(kebab.mcp_tool, "search_materials");
  assert.deepEqual(kebab.aliases, ["search_materials"]);
  assert.equal(kebab.category, "materials");
  assert.equal(kebab.read_only, true);
  assert.equal(kebab.side_effects, null);
  assert.equal(kebab.supports_args_file, true);
  assert.equal(kebab.args_file_schema, tool.inputSchema);
  assert.equal(kebab.input_schema, tool.inputSchema);
  assert.deepEqual(kebab.property_to_flags, {
    query: ["query"],
    source: ["source"],
    course: ["course"],
    limit: ["limit"],
    extensions: ["ext", "extensions"],
    since: ["since"],
    check_exists: ["check-exists"],
  });
  for (const flag of [
    "query", "source", "course", "limit", "ext", "extensions", "since",
    "check-exists", "manifest", "course-map", "args-file", "pretty", "help",
  ]) {
    assert.ok(kebab.cli_flags.includes(flag), `missing cli flag ${flag}`);
  }
  assert.equal(kebab.cli_flags.length, new Set(kebab.cli_flags).size);
});

test("extractToolArgsFromFlags maps search-materials new flags and rejects invalid values", () => {
  assert.deepEqual(
    extractToolArgsFromFlags("search_materials", {
      limit: "25",
      ext: "pdf, .PPTX",
      since: "2026-12-01",
      "check-exists": true,
    }),
    {
      limit: 25,
      extensions: ["pdf", ".PPTX"],
      since: "2026-12-01",
      check_exists: true,
    }
  );
  assert.deepEqual(
    extractToolArgsFromFlags("search_materials", { extensions: "pdf,tex" }).extensions,
    ["pdf", "tex"]
  );
  assert.deepEqual(
    extractToolArgsFromFlags("search_materials", { ext: "pdf,tex", extensions: "pdf,tex" }).extensions,
    ["pdf", "tex"]
  );
  for (const [flags, pattern] of [
    [{ ext: "pdf", extensions: "tex" }, /Conflicting values/],
    [{ ext: "pdf,,tex" }, /non-empty extensions/],
    [{ ext: ",pdf" }, /non-empty extensions/],
    [{ ext: "pdf," }, /non-empty extensions/],
    [{ "check-exists": "maybe" }, /check-exists/],
    [{ limit: "0" }, /limit/],
    [{ limit: "501" }, /limit/],
    [{ limit: "1.5" }, /limit/],
    [{ limit: "abc" }, /limit/],
  ]) {
    assert.throws(
      () => extractToolArgsFromFlags("search_materials", flags),
      (err) => err.code === "INVALID_ARGUMENT" && pattern.test(err.message),
      JSON.stringify(flags)
    );
  }
});

test("usageText lists all 21 kebab and snake aliases, --args-file, --concurrency, and direct CLI parity note", () => {
  const res = runCli(["--help"]);
  assert.equal(res.status, 0);
  for (const [tool, command] of Object.entries(MCP_CLI_TOOL_MAP)) {
    assert.ok(res.stdout.includes(`university-fetch ${command}`), `missing usage line for ${command}`);
    assert.ok(res.stdout.includes(`${command} / ${tool}`), `missing alias listing for ${tool}`);
  }
  assert.match(res.stdout, /All 21 MCP tools/);
  assert.match(res.stdout, /--args-file <path\|->/);
  assert.match(res.stdout, /--concurrency <1\.\.6>/);
  assert.match(res.stdout, /without running an MCP server/);
  assert.match(res.stdout, /compact JSON by default/);
  assert.match(res.stdout, /--pretty/);
  assert.match(res.stdout, /structured JSON errors \+ non-zero/);
  assert.match(res.stdout, /university-fetch schema \[command\]/);
  assert.match(res.stdout, /--limit <1\.\.500>/);
  assert.match(res.stdout, /--ext <ext1,ext2,\.\.\.>/);
  assert.match(res.stdout, /--since <YYYY-MM-DD\|ISO-8601>/);
  assert.match(res.stdout, /--check-exists/);
  assert.match(res.stdout, /--verify-hash/);
  assert.match(res.stdout, /--missing-only/);
  assert.match(res.stdout, /--include <csv>/);
  assert.match(res.stdout, /--exclude <csv>/);
  assert.match(res.stdout, /--news-max-items/);
  assert.match(res.stdout, /--hoppii-limit/);
  assert.match(res.stdout, /Maximum total Hoppii items returned across selected sources \(1-100, default 20\)/);
  assert.match(res.stdout, /university-fetch ledger-check/);
  assert.match(res.stdout, /university-fetch brief/);
});

test("all 21 kebab-case commands and snake_case aliases are accepted by the CLI", async () => {
  const commands = [];
  for (const [tool, command] of Object.entries(MCP_CLI_TOOL_MAP)) {
    commands.push(command, tool);
  }
  const missingArgsFile = path.join(os.tmpdir(), `uf-missing-args-${process.pid}.json`);
  const results = await runCliBatches(
    commands.map((command) => [command, "--args-file", missingArgsFile]),
    5
  );
  results.forEach((res, index) => {
    const command = commands[index];
    assert.equal(res.status, 1, `${command}: ${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false, command);
    assert.equal(payload.error.code, "INVALID_ARGUMENT", `${command}: ${res.stdout}`);
  });
});

// ---------------------------------------------------------------------------
// 2. Strict parsing helpers
// ---------------------------------------------------------------------------
test("parseIntegerFlag and parseConcurrencyFlag reject floats, NaN, empty strings, bare true, and out-of-range values", () => {
  assert.equal(parseIntegerFlag(undefined, "year"), undefined);
  assert.equal(parseIntegerFlag("2026", "year", { min: 2000, max: 2099 }), 2026);
  assert.equal(parseIntegerFlag(" 7 ", "days", { min: 0, max: 366 }), 7);
  assert.equal(parseIntegerFlag(4, "page", { min: 1, max: 50 }), 4);

  for (const bad of ["", "   ", "1.5", "4.0", "1e2", "NaN", "0x10", "+4", "abc", "-", null, {}, []]) {
    assert.throws(
      () => parseIntegerFlag(bad, "year"),
      (err) => err instanceof UniversityFetchError && err.code === "INVALID_ARGUMENT",
      `expected reject: ${JSON.stringify(bad)}`
    );
  }
  for (const bad of [true, false, NaN, Infinity, 1.5, 0, 7, "0", "7", "9", "", "2.5", "abc"]) {
    assert.throws(
      () => parseConcurrencyFlag(bad),
      (err) => err.code === "INVALID_ARGUMENT" && /concurrency/.test(err.message),
      `expected concurrency reject: ${JSON.stringify(bad)}`
    );
  }
  assert.equal(parseConcurrencyFlag(undefined), 4);
  assert.equal(parseConcurrencyFlag("1"), 1);
  assert.equal(parseConcurrencyFlag("6"), 6);
  assert.equal(parseConcurrencyFlag(3), 3);

  assert.equal(parseBooleanFlag(undefined, "refresh"), false);
  assert.equal(parseBooleanFlag(true, "refresh"), true);
  assert.equal(parseBooleanFlag("false", "refresh"), false);
  assert.equal(parseBooleanFlag("1", "refresh"), true);
  assert.throws(() => parseBooleanFlag("maybe", "refresh"), { code: "INVALID_ARGUMENT" });
});

test("args-file validation rejects non-object JSON, invalid JSON, and unknown keys strictly", () => {
  assert.throws(
    () => parseArgsFileText("{not json", "auth_status"),
    (err) => err.code === "INVALID_ARGUMENT" && /parse JSON/.test(err.message)
  );
  for (const raw of ["[]", '"text"', "1", "null", "true"]) {
    assert.throws(
      () => parseArgsFileText(raw, "auth_status"),
      (err) => err.code === "INVALID_ARGUMENT" && /JSON object/.test(err.message)
    );
  }
  assert.deepEqual(parseArgsFileText("{}", "auth_status"), {});
  assert.throws(
    () => parseArgsFileText('{"source":"webclass"}', "auth_status"),
    (err) =>
      err.code === "INVALID_ARGUMENT" &&
      err.details?.tool === "auth_status" &&
      err.details?.parameter === "source" &&
      /Unknown parameter/.test(err.message)
  );
  assert.throws(
    () => parseArgsFileText('{"bogus":1}', "list_faculty_news"),
    (err) => err.code === "INVALID_ARGUMENT" && /Unknown faculty news parameter/.test(err.message)
  );
  assert.throws(
    () => validateMcpToolArgs("search_materials", { query: "x", manifestPath: "/tmp/x" }),
    (err) => err.code === "INVALID_ARGUMENT" && /Unknown parameter/.test(err.message)
  );
});

test("stripPendingPath and formatCliErrorPayload never leak pending_path and preserve pending_exists", () => {
  const stripped = stripPendingPath({
    ok: false,
    pending_path: "/private/tmp/manifest.json.pending",
    nested: { pending_path: null },
    list: [{ pending_path: "/x", keep: 1 }],
  });
  assert.equal("pending_path" in stripped, false);
  assert.equal(stripped.pending_exists, true);
  assert.equal("pending_path" in stripped.nested, false);
  assert.equal(stripped.nested.pending_exists, false);
  assert.equal("pending_path" in stripped.list[0], false);
  assert.equal(stripped.list[0].pending_exists, true);
  assert.equal(stripped.list[0].keep, 1);

  const err = new UniversityFetchError("LEDGER_COMMIT_ERROR", "failed", {
    pending_path: "/private/tmp/manifest.json.pending",
  });
  const formatted = formatCliErrorPayload(err);
  assert.equal(formatted.code, "LEDGER_COMMIT_ERROR");
  assert.equal(formatted.pending_exists, true);
  assert.equal("pending_path" in formatted, false);
  assert.equal(JSON.stringify(formatted).includes("pending_path"), false);

  const generic = formatCliErrorPayload(new Error("boom"));
  assert.deepEqual(generic, { code: "INTERNAL_ERROR", message: "boom" });
});

// ---------------------------------------------------------------------------
// 3. In-process dispatch parity across all 21 tools with injected handlers
// ---------------------------------------------------------------------------
test("dispatch parity: auth_status, list_courses, list_items, resolve_items, fetch_items", async () => {
  // auth_status
  let authSeen;
  const authResult = await dispatchMcpParityCommand({
    command: "auth_status",
    args: {},
    flags: { backend: "keychain" },
    overrides: { backend: "keychain" },
    handlers: {
      getAuthStatus: (opts) => {
        authSeen = opts;
        return {
          webclass: { configured: true, username: "u1", backend: "keychain" },
          moodle: { configured: false, username: null, backend: "keychain" },
        };
      },
    },
  });
  assert.deepEqual(authSeen, { backend: "keychain" });
  assert.equal(authResult.ok, true);
  assert.equal(authResult.backend, "keychain");
  assert.equal(authResult.auth.webclass.configured, true);
  assert.deepEqual(authResult.keychain, authResult.auth);

  // list_courses
  let calls = [];
  const record = (name) => async (...args) => {
    calls.push([name, args]);
    return { ok: true, tool: name, args };
  };
  let result = await dispatchMcpParityCommand({
    command: "list-courses",
    flags: { source: "site" },
    overrides: { courseSitesPath: "sites.json", vpnMode: "disabled" },
    profileDir: "/prof",
    port: 23456,
    headed: false,
    handlers: { listCourses: record("list_courses") },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0][1][0], {
    courseSitesPath: "sites.json",
    vpnMode: "disabled",
    source: "site",
    profileDir: "/prof",
    port: 23456,
    headed: false,
  });

  // list_items: args-file values merged with explicit CLI flag override
  calls = [];
  result = await dispatchMcpParityCommand({
    command: "list_items",
    args: { source: "webclass", course: "FROM_FILE" },
    flags: { source: "moodle" },
    profileDir: "/prof",
    headed: true,
    handlers: { listItems: record("list_items") },
  });
  assert.equal(result.ok, true);
  assert.equal(calls[0][1][0].source, "moodle");
  assert.equal(calls[0][1][0].course, "FROM_FILE");
  assert.equal(calls[0][1][0].headed, true);

  // resolve_items: concurrency + item_ids + all with args-file + CLI override
  calls = [];
  result = await dispatchMcpParityCommand({
    command: "resolve-items",
    args: {
      source: "moodle",
      course: "501",
      item_ids: ["md:501:aaaaaaaaaaaa"],
      all: false,
      concurrency: 3,
    },
    flags: { concurrency: "2", items: "md:501:bbbbbbbbbbbb,md:501:cccccccccccc" },
    profileDir: "/prof",
    handlers: { resolveItems: record("resolve_items") },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0][1][0].itemIds, ["md:501:bbbbbbbbbbbb", "md:501:cccccccccccc"]);
  assert.equal(calls[0][1][0].all, false);
  assert.equal(calls[0][1][0].concurrency, 2);
  assert.equal(calls[0][1][0].source, "moodle");
  assert.equal(calls[0][1][0].course, "501");

  // resolve_items defaults to concurrency 4 and all flag override
  calls = [];
  await dispatchMcpParityCommand({
    command: "resolve_items",
    flags: { source: "site", course: "C1023", all: true },
    handlers: { resolveItems: record("resolve_items") },
  });
  assert.equal(calls[0][1][0].concurrency, 4);
  assert.equal(calls[0][1][0].all, true);
  assert.deepEqual(calls[0][1][0].itemIds, []);

  await assert.rejects(
    dispatchMcpParityCommand({
      command: "resolve-items",
      flags: { concurrency: "9" },
      handlers: { resolveItems: record("resolve_items") },
    }),
    (err) => err.code === "INVALID_ARGUMENT" && /concurrency/.test(err.message)
  );
  await assert.rejects(
    dispatchMcpParityCommand({
      command: "resolve-items",
      args: { concurrency: 1.5 },
      handlers: { resolveItems: record("resolve_items") },
    }),
    { code: "INVALID_ARGUMENT" }
  );
  await assert.rejects(
    dispatchMcpParityCommand({
      command: "resolve_items",
      args: { item_ids: "not-an-array" },
      handlers: { resolveItems: record("resolve_items") },
    }),
    (err) => err.code === "INVALID_ARGUMENT" && /item_ids/.test(err.message)
  );
  // Strict MCP concurrency parity: string values from --args-file are rejected,
  // while numeric values and CLI --concurrency flags succeed.
  await assert.rejects(
    dispatchMcpParityCommand({
      command: "resolve-items",
      args: { item_ids: ["site:C1023:abcdef123456"], concurrency: "4" },
      handlers: { resolveItems: record("resolve_items") },
    }),
    (err) => err.code === "INVALID_ARGUMENT" && /concurrency/.test(err.message)
  );
  calls = [];
  await dispatchMcpParityCommand({
    command: "resolve-items",
    args: { source: "site", course: "C1023", item_ids: ["site:C1023:abcdef123456"], concurrency: 4 },
    handlers: { resolveItems: record("resolve_items") },
  });
  assert.equal(calls[0][1][0].concurrency, 4);
  calls = [];
  await dispatchMcpParityCommand({
    command: "resolve-items",
    args: { source: "site", course: "C1023", item_ids: ["site:C1023:abcdef123456"] },
    flags: { concurrency: "4" },
    handlers: { resolveItems: record("resolve_items") },
  });
  assert.equal(calls[0][1][0].concurrency, 4);

  // fetch_items: MCP-shaped args-file + explicit CLI overrides
  calls = [];
  const resolvedRef = { item_id: "wc:C1011:abc123" };
  result = await dispatchMcpParityCommand({
    command: "fetch-items",
    args: {
      resolved_items: [resolvedRef],
      actor: "file-actor",
      include_bundles: false,
      force: false,
      concurrency: 2,
    },
    flags: {
      actor: "cli-actor",
      "include-bundles": true,
      force: "true",
      concurrency: "5",
    },
    manifestPath: "/manifest.json",
    destRoot: "/dest",
    profileDir: "/prof",
    handlers: { fetchItems: record("fetch_items") },
  });
  assert.equal(result.ok, true);
  const fetchOpts = calls[0][1][0];
  assert.deepEqual(fetchOpts.resolvedItems, [resolvedRef]);
  assert.equal(fetchOpts.actor, "cli-actor");
  assert.equal(fetchOpts.includeBundles, true);
  assert.equal(fetchOpts.force, true);
  assert.equal(fetchOpts.concurrency, 5);
  assert.equal(fetchOpts.manifestPath, "/manifest.json");
  assert.equal(fetchOpts.destRoot, "/dest");

  // fetch_items accepts resolve-items envelope and defaults actor to CLI / concurrency 4
  calls = [];
  await dispatchMcpParityCommand({
    command: "fetch_items",
    args: { resolved_items: { ok: true, partial: false, resolved: [resolvedRef], warnings: [] } },
    handlers: { fetchItems: record("fetch_items") },
  });
  assert.deepEqual(calls[0][1][0].resolvedItems.resolved, [resolvedRef]);
  assert.equal(calls[0][1][0].actor, "cli");
  assert.equal(calls[0][1][0].concurrency, 4);
  assert.equal(calls[0][1][0].includeBundles, false);
  assert.equal(calls[0][1][0].force, false);

  await assert.rejects(
    dispatchMcpParityCommand({
      command: "fetch_items",
      args: { resolved_items: [] },
      handlers: { fetchItems: record("fetch_items") },
    }),
    (err) => err.code === "INVALID_ARGUMENT" && /resolved_items/.test(err.message)
  );
  await assert.rejects(
    dispatchMcpParityCommand({
      command: "fetch-items",
      args: { resolved_items: [resolvedRef], concurrency: "4" },
      handlers: { fetchItems: record("fetch_items") },
    }),
    (err) => err.code === "INVALID_ARGUMENT" && /concurrency/.test(err.message)
  );
  calls = [];
  await dispatchMcpParityCommand({
    command: "fetch-items",
    args: { resolved_items: [resolvedRef], concurrency: 4 },
    handlers: { fetchItems: record("fetch_items") },
  });
  assert.equal(calls[0][1][0].concurrency, 4);
  calls = [];
  await dispatchMcpParityCommand({
    command: "fetch-items",
    args: { resolved_items: [resolvedRef] },
    flags: { concurrency: "4" },
    handlers: { fetchItems: record("fetch_items") },
  });
  assert.equal(calls[0][1][0].concurrency, 4);
  // Legacy --input path may pass an empty array through to the handler unchanged.
  calls = [];
  await dispatchMcpParityCommand({
    command: "fetch-items",
    args: { resolved_items: [] },
    skipShapeValidation: true,
    handlers: { fetchItems: record("fetch_items") },
  });
  assert.deepEqual(calls[0][1][0].resolvedItems, []);
});

test("dispatch parity: get_due_items, sweep_due_text, get_timetable, diff_tasks, get_course_updates, search_materials", async () => {
  let calls = [];
  const record = (name) => async (...args) => {
    calls.push([name, args]);
    return { ok: true, tool: name, args };
  };

  // get_due_items: default true, --no-body false, --include-body override/conflict
  calls = [];
  await dispatchMcpParityCommand({
    command: "get-due-items",
    flags: { source: "site", course: "C1023" },
    handlers: { getDueItems: record("get_due_items") },
  });
  assert.equal(calls[0][1][0].include_body, true);
  assert.equal(calls[0][1][0].source, "site");

  calls = [];
  await dispatchMcpParityCommand({
    command: "get_due_items",
    flags: { "no-body": true },
    handlers: { getDueItems: record("get_due_items") },
  });
  assert.equal(calls[0][1][0].include_body, false);

  calls = [];
  await dispatchMcpParityCommand({
    command: "get-due-items",
    args: { include_body: false, course: "OLD" },
    flags: { "include-body": true, course: "NEW" },
    handlers: { getDueItems: record("get_due_items") },
  });
  assert.equal(calls[0][1][0].include_body, true);
  assert.equal(calls[0][1][0].course, "NEW");

  calls = [];
  await dispatchMcpParityCommand({
    command: "get-due-items",
    flags: { "include-body": "false" },
    handlers: { getDueItems: record("get_due_items") },
  });
  assert.equal(calls[0][1][0].include_body, false);

  await assert.rejects(
    dispatchMcpParityCommand({
      command: "get-due-items",
      flags: { "include-body": true, "no-body": true },
      handlers: { getDueItems: record("get_due_items") },
    }),
    (err) => err.code === "INVALID_ARGUMENT" && /include-body.*no-body/.test(err.message)
  );

  // sweep_due_text: args-file + CLI override with strict integer parsing
  calls = [];
  await dispatchMcpParityCommand({
    command: "sweep-due-text",
    args: { source: "webclass", course: "C1011", year: 2026, term: "fall", days: 7 },
    flags: { course: "C1012", year: "2025", days: "3" },
    manifestPath: "/manifest.json",
    handlers: { sweepDueText: record("sweep_due_text") },
  });
  const sweepOpts = calls[0][1][0];
  assert.equal(sweepOpts.source, "webclass");
  assert.equal(sweepOpts.course, "C1012");
  assert.equal(sweepOpts.year, 2025);
  assert.equal(sweepOpts.term, "fall");
  assert.equal(sweepOpts.days, 3);
  assert.equal(sweepOpts.manifestPath, "/manifest.json");

  // get_timetable: date + overrides
  calls = [];
  await dispatchMcpParityCommand({
    command: "get-timetable",
    args: { date: "2026-12-22" },
    flags: { date: "2026-12-23" },
    overrides: { timetablePath: "custom.json", courseMapPath: "map.json", facultyCode: "AK", cacheDir: "cache" },
    profileDir: "/prof",
    port: 23456,
    headed: false,
    handlers: { getTimetable: record("get_timetable") },
  });
  assert.deepEqual(calls[0][1][0], {
    timetablePath: "custom.json",
    courseMapPath: "map.json",
    facultyCode: "AK",
    cacheDir: "cache",
    date: "2026-12-23",
    profileDir: "/prof",
    port: 23456,
    headed: false,
  });

  // diff_tasks: notion_tasks from args-file + CLI overrides
  calls = [];
  const notionTasks = [{ url: "https://www.notion.so/11111111111111111111111111111111", title: "T" }];
  await dispatchMcpParityCommand({
    command: "diff-tasks",
    args: { notion_tasks: notionTasks, course: "OLD" },
    flags: { source: "moodle", course: "C1014", days: "7" },
    manifestPath: "/manifest.json",
    handlers: { diffTasks: record("diff_tasks") },
  });
  const diffOpts = calls[0][1][0];
  assert.deepEqual(diffOpts.notion_tasks, notionTasks);
  assert.equal(diffOpts.source, "moodle");
  assert.equal(diffOpts.course, "C1014");
  assert.equal(diffOpts.days, 7);
  assert.equal(diffOpts.manifestPath, "/manifest.json");

  // get_course_updates
  calls = [];
  await dispatchMcpParityCommand({
    command: "get-course-updates",
    args: { source: "webclass" },
    flags: { course: "C1011" },
    manifestPath: "/manifest.json",
    profileDir: "/prof",
    headed: false,
    handlers: { getCourseUpdates: record("get_course_updates") },
  });
  const updatesOpts = calls[0][1][0];
  assert.equal(updatesOpts.source, "webclass");
  assert.equal(updatesOpts.course, "C1011");
  assert.equal(updatesOpts.manifestPath, "/manifest.json");

  // search_materials: local-only two-arg signature, args-file + flag override
  calls = [];
  await dispatchMcpParityCommand({
    command: "search-materials",
    args: { query: "old", source: "all", course: "C1023" },
    flags: { query: "notes" },
    manifestPath: "/manifest.json",
    overrides: { courseMapPath: "/map.json" },
    handlers: { searchMaterials: record("search_materials") },
  });
  assert.equal(calls[0][0], "search_materials");
  assert.deepEqual(calls[0][1][0], { query: "notes", source: "all", course: "C1023" });
  assert.deepEqual(calls[0][1][1], { manifestPath: "/manifest.json", courseMapPath: "/map.json" });

  // search_materials: new limit/extensions/since/check_exists flags (CLI + args-file parity)
  calls = [];
  await dispatchMcpParityCommand({
    command: "search-materials",
    args: { query: "notes", extensions: ["pptx"], check_exists: false },
    flags: {
      limit: "5",
      ext: "pdf, .TEX",
      since: "2026-12-01",
      "check-exists": true,
    },
    handlers: { searchMaterials: record("search_materials") },
  });
  assert.equal(calls[0][0], "search_materials");
  assert.deepEqual(calls[0][1][0], {
    query: "notes",
    limit: 5,
    extensions: ["pdf", ".TEX"],
    since: "2026-12-01",
    check_exists: true,
  });
});

test("dispatch parity: get_syllabus_info, search_syllabus, search_opac, get_opac_item", async () => {
  let calls = [];
  const record = (name) => async (...args) => {
    calls.push([name, args]);
    return { ok: true, tool: name, args };
  };

  // get_syllabus_info: --faculty-code forwarded as faculty_code AND overrides.facultyCode
  calls = [];
  await dispatchMcpParityCommand({
    command: "get-syllabus-info",
    args: {
      course: "C1011",
      year: 2026,
      term: "fall",
      faculty_code: "AK",
      syllabus_id: 9100010,
    },
    flags: { "faculty-code": "AK", "syllabus-id": "9100010" },
    overrides: { facultyCode: "AK", courseMapPath: "/map.json", cacheDir: "/cache", vpnMode: "disabled" },
    profileDir: "/prof",
    port: 23456,
    headed: false,
    handlers: { getSyllabusInfo: record("get_syllabus_info") },
  });
  const syllabusOpts = calls[0][1][0];
  assert.equal(syllabusOpts.course, "C1011");
  assert.equal(syllabusOpts.year, 2026);
  assert.equal(syllabusOpts.term, "fall");
  assert.equal(syllabusOpts.faculty_code, "AK");
  assert.equal(syllabusOpts.facultyCode, "AK");
  assert.equal(syllabusOpts.syllabus_id, 9100010);
  assert.equal(syllabusOpts.courseMapPath, "/map.json");
  assert.equal(syllabusOpts.cacheDir, "/cache");
  assert.equal(syllabusOpts.vpnMode, "disabled");

  // search_syllabus: snake command alias + args-file + CLI override
  calls = [];
  await dispatchMcpParityCommand({
    command: "search_syllabus",
    args: { query: "old", faculty: firstEnumValue("search_syllabus", "faculty"), year: 2026, term: "spring" },
    flags: { query: "logic", year: "2025" },
    overrides: { cacheDir: "/cache" },
    handlers: { searchSyllabus: record("search_syllabus") },
  });
  const searchSylOpts = calls[0][1][0];
  assert.equal(searchSylOpts.query, "logic");
  assert.equal(searchSylOpts.faculty, firstEnumValue("search_syllabus", "faculty"));
  assert.equal(searchSylOpts.year, 2025);
  assert.equal(searchSylOpts.term, "spring");
  assert.equal(searchSylOpts.cacheDir, "/cache");

  // search_opac: every schema property mapped with strict integer conversion
  calls = [];
  const opacFlags = {
    query: "logic",
    title: "Title",
    author: "Author",
    publisher: "Publisher",
    isbn: "9784000000000",
    issn: "0447-8053",
    subject: "Subject",
    "call-number": "007",
    ncid: "BD2092666X",
    library: firstEnumValue("search_opac", "library"),
    "material-type": firstEnumValue("search_opac", "material_type"),
    "year-from": "2020",
    "year-to": "2024",
    sort: firstEnumValue("search_opac", "sort"),
    page: "2",
    "per-page": "50",
  };
  const opacArgs = extractToolArgsFromFlags("search_opac", opacFlags);
  await dispatchMcpParityCommand({
    command: "search-opac",
    args: opacArgs,
    overrides: { cacheDir: "/cache" },
    handlers: { searchOpac: record("search_opac") },
  });
  const opacOpts = calls[0][1][0];
  assert.equal(opacOpts.query, "logic");
  assert.equal(opacOpts.title, "Title");
  assert.equal(opacOpts.author, "Author");
  assert.equal(opacOpts.publisher, "Publisher");
  assert.equal(opacOpts.isbn, "9784000000000");
  assert.equal(opacOpts.issn, "0447-8053");
  assert.equal(opacOpts.subject, "Subject");
  assert.equal(opacOpts.call_number, "007");
  assert.equal(opacOpts.ncid, "BD2092666X");
  assert.equal(opacOpts.library, opacFlags.library);
  assert.equal(opacOpts.material_type, opacFlags["material-type"]);
  assert.equal(opacOpts.year_from, 2020);
  assert.equal(opacOpts.year_to, 2024);
  assert.equal(opacOpts.sort, opacFlags.sort);
  assert.equal(opacOpts.page, 2);
  assert.equal(opacOpts.per_page, 50);
  assert.equal(opacOpts.cacheDir, "/cache");

  // get_opac_item: include/no-loan-status overrides + conflict rejection
  calls = [];
  await dispatchMcpParityCommand({
    command: "get-opac-item",
    args: { bibid: "1400567270", include_loan_status: false },
    flags: { "include-loan-status": true, "record-type": "book" },
    overrides: { cacheDir: "/cache" },
    handlers: { getOpacItem: record("get_opac_item") },
  });
  assert.equal(calls[0][1][0].bibid, "1400567270");
  assert.equal(calls[0][1][0].record_type, "book");
  assert.equal(calls[0][1][0].include_loan_status, true);
  assert.equal(calls[0][1][0].cacheDir, "/cache");

  calls = [];
  await dispatchMcpParityCommand({
    command: "get_opac_item",
    args: { bibid: "1400567270", include_loan_status: true },
    flags: { "no-loan-status": true },
    handlers: { getOpacItem: record("get_opac_item") },
  });
  assert.equal(calls[0][1][0].include_loan_status, false);

  await assert.rejects(
    dispatchMcpParityCommand({
      command: "get-opac-item",
      args: { bibid: "1400567270" },
      flags: { "include-loan-status": true, "no-loan-status": true },
      handlers: { getOpacItem: record("get_opac_item") },
    }),
    (err) => err.code === "INVALID_ARGUMENT" && /include-loan-status.*no-loan-status/.test(err.message)
  );
});

test("dispatch parity: list_faculty_news, get_faculty_news_item, list_hoppii_items, get_hoppii_item", async () => {
  let calls = [];
  const record = (name) => async (...args) => {
    calls.push([name, args]);
    return { ok: true, tool: name, args };
  };

  const faculty = firstEnumValue("list_faculty_news", "faculty");
  const newsSource = firstEnumValue("get_faculty_news_item", "source");
  const newsId = `faculty-news:${"a".repeat(64)}`;

  // list_faculty_news
  calls = [];
  await dispatchMcpParityCommand({
    command: "list-faculty-news",
    args: { faculty, max_items: 10 },
    flags: {
      "max-items": "5",
      year: "2026",
      audience: firstEnumValue("list_faculty_news", "audience"),
      source: firstEnumValue("list_faculty_news", "source"),
      refresh: true,
    },
    overrides: { cacheDir: "/cache" },
    handlers: { listFacultyNews: record("list_faculty_news") },
  });
  const newsOpts = calls[0][1][0];
  assert.equal(newsOpts.faculty, faculty);
  assert.equal(newsOpts.max_items, 5);
  assert.equal(newsOpts.year, 2026);
  assert.equal(newsOpts.audience, firstEnumValue("list_faculty_news", "audience"));
  assert.equal(newsOpts.source, firstEnumValue("list_faculty_news", "source"));
  assert.equal(newsOpts.refresh, true);
  assert.equal(newsOpts.cacheDir, "/cache");

  // get_faculty_news_item: --item-id and --item_id aliases + refresh override
  for (const itemFlag of ["item-id", "item_id"]) {
    calls = [];
    await dispatchMcpParityCommand({
      command: "get_faculty_news_item",
      args: { faculty, source: newsSource, item_id: newsId, refresh: false },
      flags: { [itemFlag]: newsId, refresh: "true" },
      handlers: { getFacultyNewsItem: record("get_faculty_news_item") },
    });
    assert.equal(calls[0][1][0].faculty, faculty);
    assert.equal(calls[0][1][0].source, newsSource);
    assert.equal(calls[0][1][0].item_id, newsId);
    assert.equal(calls[0][1][0].refresh, true);
  }

  // list_hoppii_items: new aliases map to canonical MCP keys
  calls = [];
  await dispatchMcpParityCommand({
    command: "list_hoppii_items",
    args: { source: "all" },
    flags: {
      "message-folder": "sent",
      "message-range": "3months",
      "bulletin-scope": "history",
      year: "2026",
      "max-pages": "5",
      refresh: true,
    },
    overrides: { cacheDir: "/cache" },
    profileDir: "/prof",
    port: 23456,
    headed: false,
    handlers: { listHoppiiItems: record("list_hoppii_items") },
  });
  const hoppiiOpts = calls[0][1][0];
  assert.equal(hoppiiOpts.source, "all");
  assert.equal(hoppiiOpts.message_folder, "sent");
  assert.equal(hoppiiOpts.message_range, "3months");
  assert.equal(hoppiiOpts.bulletin_scope, "history");
  assert.equal(hoppiiOpts.year, 2026);
  assert.equal(hoppiiOpts.max_pages, 5);
  assert.equal(hoppiiOpts.refresh, true);
  assert.equal(hoppiiOpts.cacheDir, "/cache");

  // Legacy short aliases still work.
  calls = [];
  await dispatchMcpParityCommand({
    command: "list-hoppii-items",
    flags: { folder: "inbox", range: "all", scope: "active" },
    handlers: { listHoppiiItems: record("list_hoppii_items") },
  });
  assert.equal(calls[0][1][0].message_folder, "inbox");
  assert.equal(calls[0][1][0].message_range, "all");
  assert.equal(calls[0][1][0].bulletin_scope, "active");

  // source: null from --args-file is forwarded as-is (never coerced to "all")
  // so the core rejects it with INVALID_ARGUMENT like the MCP server.
  calls = [];
  await dispatchMcpParityCommand({
    command: "list-hoppii-items",
    args: { source: null },
    handlers: { listHoppiiItems: record("list_hoppii_items") },
  });
  assert.equal(calls[0][1][0].source, null);

  calls = [];
  await dispatchMcpParityCommand({
    command: "get_hoppii_item",
    flags: {
      "item-id": "hoppii:bulletin:12345",
      "message-folder": "sent",
      "message-range": "6months",
      "bulletin-scope": "history",
    },
    handlers: { getHoppiiItem: record("get_hoppii_item") },
  });
  assert.equal(calls[0][1][0].item_id, "hoppii:bulletin:12345");
  assert.equal(calls[0][1][0].message_folder, "sent");
  assert.equal(calls[0][1][0].message_range, "6months");
  assert.equal(calls[0][1][0].bulletin_scope, "history");

  // Conflicting alias + short flag values are rejected; identical values are accepted.
  for (const [flags, pattern] of [
    [{ folder: "inbox", "message-folder": "sent" }, /Conflicting values/],
    [{ range: "all", "message-range": "3months" }, /Conflicting values/],
    [{ scope: "active", "bulletin-scope": "history" }, /Conflicting values/],
  ]) {
    await assert.rejects(
      dispatchMcpParityCommand({
        command: "list-hoppii-items",
        flags,
        handlers: { listHoppiiItems: record("list_hoppii_items") },
      }),
      (err) => err.code === "INVALID_ARGUMENT" && pattern.test(err.message)
    );
  }
  calls = [];
  await dispatchMcpParityCommand({
    command: "list-hoppii-items",
    flags: { folder: "inbox", "message-folder": "inbox" },
    handlers: { listHoppiiItems: record("list_hoppii_items") },
  });
  assert.equal(calls[0][1][0].message_folder, "inbox");

  // get_hoppii_item: aliases + args-file detail_args + refresh override
  for (const itemFlag of ["item-id", "item_id"]) {
    calls = [];
    await dispatchMcpParityCommand({
      command: "get-hoppii-item",
      args: {
        item_id: "hoppii:msg:12345678",
        source: "messages",
        message_folder: "inbox",
        message_range: "all",
        bulletin_scope: "active",
        max_pages: 5,
        refresh: false,
      },
      flags: {
        [itemFlag]: "hoppii:msg:12345678",
        source: "messages",
        folder: "sent",
        range: "3months",
        scope: "saved",
        "max-pages": "4",
        refresh: "true",
      },
      handlers: { getHoppiiItem: record("get_hoppii_item") },
    });
    const getOpts = calls[0][1][0];
    assert.equal(getOpts.item_id, "hoppii:msg:12345678");
    assert.equal(getOpts.source, "messages");
    assert.equal(getOpts.message_folder, "sent");
    assert.equal(getOpts.message_range, "3months");
    assert.equal(getOpts.bulletin_scope, "saved");
    assert.equal(getOpts.max_pages, 4);
    assert.equal(getOpts.refresh, true);
  }

  // Conflicting --item-id / --item_id aliases are rejected, while identical
  // values are accepted (never silently ignore --item_id on get-hoppii-item).
  await assert.rejects(
    dispatchMcpParityCommand({
      command: "get-hoppii-item",
      flags: { "item-id": "hoppii:msg:12345678", item_id: "hoppii:msg:87654321" },
      handlers: { getHoppiiItem: record("get_hoppii_item") },
    }),
    (err) => err.code === "INVALID_ARGUMENT" && /Conflicting values/.test(err.message)
  );
  await assert.rejects(
    dispatchMcpParityCommand({
      command: "get-hoppii-item",
      flags: { "item-id": "hoppii:msg:12345678", item_id: "" },
      handlers: { getHoppiiItem: record("get_hoppii_item") },
    }),
    { code: "INVALID_ARGUMENT" }
  );
  calls = [];
  await dispatchMcpParityCommand({
    command: "get-hoppii-item",
    flags: { "item-id": "hoppii:msg:12345678", item_id: "hoppii:msg:12345678" },
    handlers: { getHoppiiItem: record("get_hoppii_item") },
  });
  assert.equal(calls[0][1][0].item_id, "hoppii:msg:12345678");

  await assert.rejects(
    dispatchMcpParityCommand({
      command: "get_faculty_news_item",
      flags: { "item-id": newsId, item_id: `faculty-news:${"b".repeat(64)}` },
      handlers: { getFacultyNewsItem: record("get_faculty_news_item") },
    }),
    (err) => err.code === "INVALID_ARGUMENT" && /Conflicting values/.test(err.message)
  );

  // Hoppii outputs are sanitized and pending_path is stripped.
  const rawHoppiiPayload = {
    ok: true,
    access_token: "placeholder",
    pending_path: "/private/tmp/pending",
    nested: { pending_path: "/private/tmp/nested" },
  };
  const hoppiiResult = await dispatchMcpParityCommand({
    command: "list_hoppii_items",
    handlers: { listHoppiiItems: async () => rawHoppiiPayload },
  });
  assert.equal(hoppiiResult.access_token, "[REDACTED]");
  assert.equal("pending_path" in hoppiiResult, false);
  assert.equal(hoppiiResult.pending_exists, true);
  assert.equal("pending_path" in hoppiiResult.nested, false);
  assert.equal(hoppiiResult.nested.pending_exists, true);
  assert.deepEqual(
    hoppiiResult,
    stripPendingPath(sanitizeHoppiiValue(rawHoppiiPayload))
  );
});

test("dispatch parity: ledger_check and brief with strict brief section CSV and exit codes", async () => {
  let calls = [];
  const record = (name) => async (...args) => {
    calls.push([name, args]);
    return { ok: true, tool: name, args };
  };

  calls = [];
  await dispatchMcpParityCommand({
    command: "ledger-check",
    args: { source: "site", verify_hash: false, course: "C1023" },
    flags: { "verify-hash": true, "missing-only": "true", source: "webclass" },
    manifestPath: "/manifest.json",
    overrides: {
      courseMapPath: "/map.json",
      env: { UF_TEST: "1" },
      runtimeConfig: { default_faculty_code: "AK" },
      destRoot: "/dest",
    },
    handlers: { ledgerCheck: record("ledger_check") },
  });
  assert.equal(calls[0][0], "ledger_check");
  assert.deepEqual(calls[0][1][0], {
    manifestPath: "/manifest.json",
    courseMapPath: "/map.json",
    env: { UF_TEST: "1" },
    runtimeConfig: { default_faculty_code: "AK" },
    source: "webclass",
    verify_hash: true,
    missing_only: true,
    course: "C1023",
  });
  assert.equal("destRoot" in calls[0][1][0], false);
  assert.equal("profileDir" in calls[0][1][0], false);

  calls = [];
  await dispatchMcpParityCommand({
    command: "ledger_check",
    handlers: { ledgerCheck: record("ledger_check") },
  });
  assert.deepEqual(calls[0][1][0], {});

  calls = [];
  await dispatchMcpParityCommand({
    command: "brief",
    args: { include: ["due"], days: 3, unread_only: false },
    flags: {
      date: "2026-12-31",
      include: "timetable,due",
      exclude: "hoppii,faculty_news",
      "include-body": "false",
      source: "site",
      faculty: firstEnumValue("brief", "faculty"),
      "news-max-items": "25",
      "hoppii-limit": "50",
      refresh: "true",
    },
    manifestPath: "/manifest.json",
    profileDir: "/prof",
    port: 23456,
    headed: false,
    overrides: {
      cacheDir: "/cache",
      courseMapPath: "/map.json",
      timetablePath: "/tt.json",
      facultyCode: "AK",
      courseSitesPath: "/sites.json",
      vpnMode: "disabled",
    },
    handlers: { getBrief: record("brief") },
  });
  assert.equal(calls[0][0], "brief");
  const briefOpts = calls[0][1][0];
  assert.equal(briefOpts.manifestPath, "/manifest.json");
  assert.equal(briefOpts.profileDir, "/prof");
  assert.equal(briefOpts.port, 23456);
  assert.equal(briefOpts.headed, false);
  assert.equal(briefOpts.cacheDir, "/cache");
  assert.equal(briefOpts.courseMapPath, "/map.json");
  assert.equal(briefOpts.timetablePath, "/tt.json");
  assert.equal(briefOpts.facultyCode, "AK");
  assert.equal(briefOpts.courseSitesPath, "/sites.json");
  assert.equal(briefOpts.vpnMode, "disabled");
  assert.equal(briefOpts.date, "2026-12-31");
  assert.deepEqual(briefOpts.include, ["timetable", "due"]);
  assert.deepEqual(briefOpts.exclude, ["hoppii", "faculty_news"]);
  assert.equal(briefOpts.include_body, false);
  assert.equal(briefOpts.source, "site");
  assert.equal(briefOpts.faculty, firstEnumValue("brief", "faculty"));
  assert.equal(briefOpts.news_max_items, 25);
  assert.equal(briefOpts.hoppii_limit, 50);
  assert.equal(briefOpts.refresh, true);

  for (const [property, value] of [["include", "timetable,due"], ["exclude", "due,hoppii"]]) {
    assert.deepEqual(extractToolArgsFromFlags("brief", { [property]: value }), {
      [property]: value.split(","),
    });
  }
  for (const bad of ["", " ", ",due", "due,", "due,,hoppii", "timetable, "]) {
    for (const property of ["include", "exclude"]) {
      assert.throws(
        () => extractToolArgsFromFlags("brief", { [property]: bad }),
        (err) => err.code === "INVALID_ARGUMENT",
        `${property}=${JSON.stringify(bad)}`
      );
    }
  }

  assert.equal(computeMcpCliExitCode("brief", { ok: false, partial: false }), 1);
  assert.equal(computeMcpCliExitCode("brief", { ok: false, partial: true }), 1);
  assert.equal(computeMcpCliExitCode("brief", { ok: true, partial: true }), 2);
  assert.equal(computeMcpCliExitCode("brief", { ok: true, partial: false }), 0);
  assert.equal(computeMcpCliExitCode("brief", { ok: true }), 0);
  assert.equal(computeMcpCliExitCode("ledger_check", { ok: false }), 1);
  assert.equal(computeMcpCliExitCode("ledger_check", { ok: true }), 0);
});

test("MCP and CLI share unified argument validation and identical error payloads", async () => {
  const cases = [
    { tool: "resolve_items", args: { source: "webclass", course: "C1011", item_ids: "not-an-array" }, pattern: /item_ids/ },
    { tool: "resolve_items", args: { source: "webclass", course: "C1011", concurrency: "4" }, pattern: /concurrency/ },
    { tool: "fetch_items", args: { resolved_items: [] }, pattern: /resolved_items/ },
    { tool: "fetch_items", args: { resolved_items: [{ item_id: "wc:C1011:abc123" }], force: "yes" }, pattern: /force/ },
    { tool: "list_hoppii_items", args: { source: null }, pattern: /source/ },
    { tool: "get_syllabus_info", args: { course: "C1011", bogus: true }, pattern: /Unknown parameter/ },
    { tool: "auth_status", args: { bogus: true }, pattern: /Unknown parameter/ },
    { tool: "list_faculty_news", args: { faculty: "法学部", bogus: true }, pattern: /Unknown faculty news parameter/ },
  ];
  for (const { tool, args, pattern } of cases) {
    const { handleMessage } = createMcpHandler();
    const response = await handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: args },
    });
    assert.equal(response.result.isError, true, `${tool}: expected MCP isError`);
    const mcpPayload = JSON.parse(response.result.content[0].text);
    assert.equal(mcpPayload.ok, false, tool);
    assert.equal(mcpPayload.error.code, "INVALID_ARGUMENT", `${tool}: ${JSON.stringify(mcpPayload)}`);
    assert.match(mcpPayload.error.message, pattern, tool);

    let thrown;
    try {
      await dispatchMcpParityCommand({ command: tool, args });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown, `${tool}: expected CLI error`);
    const cliError = formatCliErrorPayload(thrown);
    assert.equal(cliError.code, mcpPayload.error.code, tool);
    assert.deepEqual(cliError, mcpPayload.error, `${tool}: CLI and MCP error payloads must match`);
  }
});

test("get_syllabus_info exit code parity: 1 for total failure, 2 for partial retained data, 0 for success", async () => {
  for (const [payload, expected] of [
    [{ ok: false, courses: [{ error: { code: "SYLLABUS_UNAVAILABLE" } }] }, 1],
    [{ ok: false, courses: [{ course_code: "C1011" }, { error: { code: "SYLLABUS_UNAVAILABLE" } }] }, 2],
    [{ ok: true, courses: [{ course_code: "C1011" }] }, 0],
  ]) {
    const result = await dispatchMcpParityCommand({
      command: "get-syllabus-info",
      args: { course: "C1011", year: 2026, term: "fall" },
      handlers: { getSyllabusInfo: async () => payload },
    });
    assert.equal(computeMcpCliExitCode("get_syllabus_info", result), expected);
  }

  assert.equal(
    computeMcpCliExitCode("get_syllabus_info", {
      ok: false,
      courses: [{ error: { code: "SYLLABUS_UNAVAILABLE" } }, { error: { code: "SYLLABUS_UNMAPPED" } }],
    }),
    1
  );
  assert.equal(
    computeMcpCliExitCode("get-syllabus-info", {
      ok: false,
      courses: [{ course_code: "C1011", syllabus_id: 9100010 }, { error: { code: "SYLLABUS_UNAVAILABLE" } }],
    }),
    2
  );
  assert.equal(
    computeMcpCliExitCode("get_syllabus_info", {
      ok: true,
      partial: true,
      courses: [{ course_code: "C1011" }],
    }),
    2
  );
  assert.equal(
    computeMcpCliExitCode("get_syllabus_info", {
      ok: true,
      partial: false,
      courses: [{ course_code: "C1011" }],
    }),
    0
  );
  assert.equal(
    computeMcpCliExitCode("get_syllabus_info", { ok: false, courses: [] }),
    2
  );
  assert.equal(computeMcpCliExitCode("list_courses", { ok: false }), 1);
  assert.equal(computeMcpCliExitCode("list_courses", { ok: true, partial: true }), 2);
  assert.equal(computeMcpCliExitCode("list_courses", { ok: true }), 0);
  assert.equal(
    computeMcpCliExitCode("list_hoppii_items", {
      ok: true,
      coverage: [{ status: "ok" }, { status: "failed" }],
    }),
    2
  );
  assert.equal(
    computeMcpCliExitCode("list-hoppii-items", {
      ok: true,
      coverage: [{ status: "failed" }],
    }),
    1
  );
  assert.equal(
    computeMcpCliExitCode("list-hoppii-items", {
      ok: true,
      coverage: [{ status: "ok" }, { status: "partial" }],
    }),
    2
  );
});

// ---------------------------------------------------------------------------
// 4. Real CLI subprocess tests
// ---------------------------------------------------------------------------
test("CLI search-materials works with flags and --args-file - (stdin) against a temp manifest with zero network", (t) => {
  const dir = makeTmp(t);
  const manifestPath = path.join(dir, "manifest.json");
  const entry = {
    item_id: "site:C1023:abcdef123456",
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    title: "第１０回 順序回路",
    actor: "codex",
    fetched_at: "2026-12-02T09:01:20.697Z",
    artifacts: [{ name: "Notes.pdf", path: "/materials/Notes.pdf" }],
  };
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries: { [entry.item_id]: entry } }));
  const noNetwork = path.join(dir, "no-network.mjs");
  fs.writeFileSync(noNetwork, 'globalThis.fetch = () => { throw new Error("network disabled"); };\n');
  const env = { NODE_OPTIONS: `--import=${noNetwork}` };

  // CLI flags (compact JSON)
  let res = spawnSync(
    process.execPath,
    [
      "--import",
      noNetwork,
      CLI_PATH,
      "search-materials",
      "--manifest",
      manifestPath,
      "--query",
      "notes",
      "--source",
      "site",
      "--course",
      "C1023",
    ],
    { encoding: "utf8", env: { ...process.env, ...env } }
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const compact = JSON.parse(res.stdout);
  assert.equal(compact.ok, true);
  assert.equal(compact.count, 1);
  assert.equal(compact.results[0].path, "/materials/Notes.pdf");
  assert.equal(res.stdout.endsWith("\n"), true);
  assert.equal(res.stdout.trim().includes("\n"), false, "default output must be compact JSON");

  // --args-file - via stdin + --pretty
  res = runCli(
    ["search-materials", "--manifest", manifestPath, "--args-file", "-", "--pretty"],
    { input: JSON.stringify({ query: "notes", source: "site", course: "C1023" }) }
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const pretty = JSON.parse(res.stdout);
  assert.equal(pretty.count, 1);
  assert.match(res.stdout, /\n  "ok": true/);

  // snake_case alias + --args-file file path
  const argsPath = path.join(dir, "args.json");
  fs.writeFileSync(argsPath, JSON.stringify({ query: "第10", source: "site" }));
  res = runCli([
    "search_materials",
    "--manifest",
    manifestPath,
    "--args-file",
    argsPath,
  ]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(JSON.parse(res.stdout).count, 1);

  // explicit CLI flag overrides --args-file
  res = runCli(
    ["search_materials", "--manifest", manifestPath, "--args-file", "-", "--query", "unmatched"],
    { input: JSON.stringify({ query: "notes" }) }
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(JSON.parse(res.stdout).count, 0);
});

test("CLI schema returns summary/details for all commands offline with strict argument errors", (t) => {
  const dir = makeTmp(t);
  const noNetwork = path.join(dir, "no-network.mjs");
  fs.writeFileSync(noNetwork, 'globalThis.fetch = () => { throw new Error("network disabled"); };\n');
  const runSchema = (args, opts = {}) =>
    spawnSync(process.execPath, ["--import", noNetwork, CLI_PATH, "schema", ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: dir,
        UNIVERSITY_FETCH_CONFIG_DIR: path.join(dir, "config"),
      },
      ...opts,
    });

  let res = runSchema([]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const summary = JSON.parse(res.stdout);
  assert.equal(summary.ok, true);
  assert.equal(summary.count, 31);
  assert.equal(summary.mcp_tool_count, 21);
  assert.equal(summary.cli_only_count, 10);
  assert.equal(summary.commands.length, 31);
  assert.equal(res.stdout.endsWith("\n"), true);
  assert.equal(res.stdout.trim().includes("\n"), false, "default schema output must be compact JSON");
  const commands = new Set(summary.commands.map((entry) => entry.command));
  for (const [tool, command] of Object.entries(MCP_CLI_TOOL_MAP)) {
    assert.ok(commands.has(command), `missing summary for ${command}`);
    const entry = summary.commands.find((candidate) => candidate.command === command);
    assert.equal(entry.mcp_tool, tool);
    assert.deepEqual(entry.aliases, [tool]);
    assert.equal(entry.supports_args_file, true);
  }
  for (const command of CLI_ONLY_COMMANDS) {
    assert.ok(commands.has(command), `missing summary for CLI-only ${command}`);
    const entry = summary.commands.find((candidate) => candidate.command === command);
    assert.equal(entry.mcp_tool, null);
    assert.deepEqual(entry.aliases, []);
    assert.equal(entry.supports_args_file, false);
  }

  // --pretty before and after the target command
  res = runSchema(["search-materials", "--pretty"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /\n  "ok": true/);
  assert.equal(JSON.parse(res.stdout).command.command, "search-materials");
  res = runSchema(["--pretty", "search-materials"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /\n  "ok": true/);
  assert.equal(JSON.parse(res.stdout).command.command, "search-materials");

  // Boolean flags only consume explicit boolean literals, never schema targets.
  res = runSchema(["-p", "search_materials"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /\n  "ok": true/);
  assert.equal(JSON.parse(res.stdout).command.command, "search-materials");

  res = runSchema(["--pretty", "unknown"]);
  assert.equal(res.status, 1);
  let booleanOrderingPayload = JSON.parse(res.stdout);
  assert.equal(booleanOrderingPayload.ok, false);
  assert.equal(booleanOrderingPayload.error.code, "UNKNOWN_COMMAND");
  assert.match(booleanOrderingPayload.error.message, /unknown/);

  res = runSchema(["--pretty=false", "search_materials"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(JSON.parse(res.stdout).command.command, "search-materials");
  assert.equal(res.stdout.trim().includes("\n"), false);

  // snake_case alias matches canonical kebab-case detail
  res = runSchema(["search_materials"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const snakeDetail = JSON.parse(res.stdout);
  const kebabDetail = JSON.parse(runSchema(["search-materials"]).stdout);
  assert.deepEqual(snakeDetail, kebabDetail);
  assert.equal(snakeDetail.command.command, "search-materials");
  assert.equal(snakeDetail.command.mcp_tool, "search_materials");
  assert.equal(snakeDetail.command.supports_args_file, true);
  assert.equal(snakeDetail.command.args_file_schema.required[0], "query");
  assert.deepEqual(snakeDetail.command.input_schema, snakeDetail.command.args_file_schema);
  assert.deepEqual(snakeDetail.command.property_to_flags.extensions, ["ext", "extensions"]);
  assert.deepEqual(snakeDetail.command.property_to_flags.check_exists, ["check-exists"]);
  for (const flag of [...CLI_COMMAND_FLAGS["search-materials"], "pretty", "help"]) {
    assert.ok(snakeDetail.command.cli_flags.includes(flag), `missing schema cli flag ${flag}`);
  }

  // CLI-only commands: init/config/courses/doctor/schema and every CLI-only command
  for (const command of ["init", "config", "courses", "doctor", "schema"]) {
    res = runSchema([command]);
    assert.equal(res.status, 0, `${command}: ${res.stderr || res.stdout}`);
    const detail = JSON.parse(res.stdout).command;
    assert.equal(detail.command, command);
    assert.equal(detail.mcp_tool, null);
    assert.equal(detail.supports_args_file, false);
    assert.equal(detail.args_file_schema, null);
    assert.deepEqual(detail.property_to_flags, {});
    assert.deepEqual(detail.cli_flags, [
      ...new Set([...(CLI_COMMAND_FLAGS[command] ?? []), "pretty", "help"]),
    ]);
    assert.equal(detail.input_schema.type, "object");
    assert.ok(detail.input_schema.properties.flags);
    assert.equal(detail.input_schema.properties.flags.properties.pretty.type, "boolean");
  }
  assert.deepEqual(
    JSON.parse(runSchema(["config"]).stdout).command.subcommands,
    ["path", "show", "set", "unset"]
  );
  assert.deepEqual(JSON.parse(runSchema(["courses"]).stdout).command.subcommands, ["init", "add"]);
  for (const command of CLI_ONLY_COMMANDS) {
    res = runSchema([command]);
    assert.equal(res.status, 0, `${command}: ${res.stderr || res.stdout}`);
    assert.equal(JSON.parse(res.stdout).command.mcp_tool, null);
  }

  // unknown command -> UNKNOWN_COMMAND + exit 1
  res = runSchema(["unknown-cmd"]);
  assert.equal(res.status, 1);
  let payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "UNKNOWN_COMMAND");

  // extra positional -> INVALID_ARGUMENT + exit 1
  res = runSchema(["a", "b"]);
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /Unexpected positional/);

  // unknown flags on schema -> INVALID_ARGUMENT + exit 1
  for (const args of [["--bogus"], ["search-materials", "--limit", "1"], ["--args-file", "-"]]) {
    res = runSchema(args, { input: "{}" });
    assert.equal(res.status, 1, JSON.stringify(args));
    payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "INVALID_ARGUMENT", JSON.stringify(args));
  }
});

test("CLI search-materials supports --limit, --ext/--extensions, --since, --check-exists, and args-file", (t) => {
  const dir = makeTmp(t, "uf-search-cli-");
  const manifestPath = path.join(dir, "manifest.json");
  const realPdf = path.join(dir, "doc.pdf");
  const realTex = path.join(dir, "doc.tex");
  const missingPdf = path.join(dir, "doc-missing.pdf");
  fs.writeFileSync(realPdf, "pdf");
  fs.writeFileSync(realTex, "tex");
  const entries = {
    "site:C1023:new": {
      item_id: "site:C1023:new",
      source: "site",
      course_code: "C1023",
      course_name: "模擬講義入門",
      title: "講義資料 新",
      fetched_at: "2026-12-02T09:01:20.697Z",
      artifacts: [
        { name: "doc.pdf", path: realPdf },
        { name: "doc.tex", path: realTex },
        { name: "doc-missing.pdf", path: missingPdf },
      ],
    },
    "site:C1023:old": {
      item_id: "site:C1023:old",
      source: "site",
      course_code: "C1023",
      course_name: "模擬講義入門",
      title: "講義資料 旧",
      fetched_at: "2026-11-01T00:00:00Z",
      artifacts: [{ name: "doc-old.pdf", path: "/materials/doc-old.pdf" }],
    },
  };
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries }));
  const base = ["search-materials", "--manifest", manifestPath, "--query", "講義資料"];

  // --limit
  let res = runCli([...base, "--limit", "2"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  let payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.count, 2);
  assert.equal(payload.total_count, 4);
  assert.equal(payload.truncated, true);

  // --ext / --extensions normalization
  for (const extArgs of [["--ext", ".PDF"], ["--extensions", "pdf"], ["--ext", "pdf,tex"]]) {
    res = runCli([...base, ...extArgs]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    if (extArgs[1] === "pdf,tex") {
      assert.equal(payload.total_count, 4);
    } else {
      assert.equal(payload.results.every((row) => row.file_name.toLowerCase().endsWith(".pdf")), true);
      assert.equal(payload.total_count, 3);
    }
  }

  // --since Tokyo date boundary excludes old entry
  res = runCli([...base, "--since", "2026-12-02"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.total_count, 3);
  assert.ok(payload.results.every((row) => row.item_id === "site:C1023:new"));
  assert.equal("missing_count" in payload, false);

  // ISO since with timezone
  res = runCli([...base, "--since", "2026-12-02T09:01:20Z"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(JSON.parse(res.stdout).total_count, 3);

  // --check-exists
  res = runCli([...base, "--since", "2026-12-02", "--check-exists"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.count, 3);
  assert.equal(payload.total_count, 3);
  assert.equal(payload.missing_count, 1);
  const byPath = new Map(payload.results.map((row) => [row.path, row]));
  assert.equal(byPath.get(realPdf).exists, true);
  assert.equal(byPath.get(realTex).exists, true);
  assert.equal(byPath.get(missingPdf).exists, false);

  // combined flags + --pretty
  res = runCli([
    ...base,
    "--limit", "1",
    "--ext", "pdf",
    "--since", "2026-12-02",
    "--check-exists",
    "--pretty",
  ]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /\n  "ok": true/);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.count, 1);
  assert.equal(payload.total_count, 2);
  assert.equal(payload.truncated, true);
  assert.equal(payload.missing_count, payload.results[0].exists ? 0 : 1);

  // --args-file - with all four new args
  res = runCli(["search-materials", "--manifest", manifestPath, "--args-file", "-"], {
    input: JSON.stringify({
      query: "講義資料",
      limit: 10,
      extensions: ["pdf"],
      since: "2026-12-02",
      check_exists: true,
    }),
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.count, 2);
  assert.equal(payload.total_count, 2);
  assert.equal(payload.truncated, false);
  assert.equal(payload.missing_count, 1);

  // explicit CLI flag overrides args-file
  res = runCli(["search-materials", "--manifest", manifestPath, "--args-file", "-", "--limit", "1"], {
    input: JSON.stringify({ query: "講義資料", limit: 10 }),
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.count, 1);
  assert.equal(payload.total_count, 4);
  assert.equal(payload.truncated, true);

  // invalid CLI flags
  const invalidCases = [
    { args: [...base, "--limit", "0"], pattern: /limit/ },
    { args: [...base, "--limit", "501"], pattern: /limit/ },
    { args: [...base, "--limit", "1.5"], pattern: /limit/ },
    { args: [...base, "--limit", "abc"], pattern: /limit/ },
    { args: [...base, "--ext", "pdf,,tex"], pattern: /non-empty extensions/ },
    { args: [...base, "--ext", ",pdf"], pattern: /non-empty extensions/ },
    { args: [...base, "--ext", "pdf,"], pattern: /non-empty extensions/ },
    { args: [...base, "--ext", "pdf", "--extensions", "tex"], pattern: /Conflicting values/ },
    { args: [...base, "--ext", "../pdf"], pattern: /extension/i },
    { args: [...base, "--since", "2026-02-30"], pattern: /since/ },
    { args: [...base, "--since", "2026/12/01"], pattern: /since/ },
    { args: [...base, "--since", "2026-12-02T00:00:00"], pattern: /since/ },
    { args: [...base, "--check-exists=maybe"], pattern: /check-exists/ },
  ];
  for (const { args, pattern } of invalidCases) {
    res = runCli(args);
    assert.equal(res.status, 1, JSON.stringify(args));
    payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false, JSON.stringify(args));
    assert.equal(payload.error.code, "INVALID_ARGUMENT", JSON.stringify(args));
    assert.match(payload.error.message, pattern, JSON.stringify(args));
  }

  // invalid args-file types match MCP strict validation
  for (const argsFile of [
    { query: "講義資料", limit: "2" },
    { query: "講義資料", extensions: [] },
    { query: "講義資料", since: "2026-02-30" },
    { query: "講義資料", check_exists: "true" },
  ]) {
    res = runCli(["search-materials", "--manifest", manifestPath, "--args-file", "-"], {
      input: JSON.stringify(argsFile),
    });
    assert.equal(res.status, 1, JSON.stringify(argsFile));
    payload = JSON.parse(res.stdout);
    assert.equal(payload.error.code, "INVALID_ARGUMENT", JSON.stringify(argsFile));
  }
});

test("CLI search-opac rejects unsafe or credential-bearing queries with structured INVALID_ARGUMENT", (t) => {
  for (const query of ["https://example.test/secret-path", "password=not-a-real-password"]) {
    const res = runCli(["search-opac", "--query", query]);
    assert.equal(res.status, 1, `${query}: ${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "INVALID_ARGUMENT");
    assert.ok(!res.stdout.includes("SECRET"));
  }
});

test("CLI get-opac-item rejects invalid JSON, unknown keys, missing bibid, and conflicting loan-status flags", () => {
  let res = runCli(["get-opac-item", "--args-file", "-"], { input: "{not-json" });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).ok, false);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");

  res = runCli(["get-opac-item", "--args-file", "-"], {
    input: JSON.stringify({ bibid: "1400567270", extra_key: true }),
  });
  assert.equal(res.status, 1);
  let payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /Unknown parameter/);

  res = runCli(["get-opac-item", "--args-file", "-"], { input: "{}" });
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");

  res = runCli([
    "get-opac-item",
    "--bibid",
    "1400567270",
    "--include-loan-status",
    "--no-loan-status",
  ]);
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /include-loan-status/);

  // snake_case alias with --args-file - validation error
  res = runCli(["get_opac_item", "--args-file", "-"], {
    input: JSON.stringify({ bibid: "bad/id" }),
  });
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
});

test("CLI search-syllabus, get-syllabus-info, list-faculty-news, get-faculty-news-item validate args and stdin args-file", () => {
  // search-syllabus unknown key via stdin
  let res = runCli(["search-syllabus", "--args-file", "-"], {
    input: JSON.stringify({ query: "logic", bogus: true }),
  });
  assert.equal(res.status, 1);
  let payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /Unknown parameter/);

  // search-syllabus missing query via stdin -> core validation before network
  res = runCli(["search-syllabus", "--args-file", "-"], { input: "{}" });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");

  // search-syllabus float year rejected by strict integer parser
  res = runCli(["search-syllabus", "--query", "logic", "--year", "2026.5"]);
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");

  // search_syllabus snake alias with blank query reaches core validation
  res = runCli(["search_syllabus", "--args-file", "-"], {
    input: JSON.stringify({ query: "\u3000" }),
  });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");

  // get-syllabus-info unknown key via stdin
  res = runCli(["get-syllabus-info", "--args-file", "-"], {
    input: JSON.stringify({ course: "C1011", bogus: true }),
  });
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /Unknown parameter/);

  // get-syllabus-info invalid string year / syllabus-id before network
  res = runCli(["get-syllabus-info", "--course", "C1011", "--year", "2026", "--term", "fall", "--syllabus-id", "0"]);
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");

  res = runCli(["get_syllabus_info", "--args-file", "-"], {
    input: JSON.stringify({ course: "C1011", year: "2026" }),
  });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");

  // positional rejection on newly added commands
  res = runCli(["get-syllabus-info", "unexpected-positional"]);
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /Unexpected positional/);

  // list-faculty-news invalid faculty via stdin
  res = runCli(["list-faculty-news", "--args-file", "-"], {
    input: JSON.stringify({ faculty: "NOT_A_FACULTY" }),
  });
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");

  // list-faculty-news unknown key (server-compatible message) + strict integer
  res = runCli(["list-faculty-news", "--args-file", "-"], {
    input: JSON.stringify({ faculty: "法学部", extra: true }),
  });
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /Unknown faculty news parameter/);

  res = runCli(["list-faculty-news", "--faculty", "法学部", "--max-items", "0"]);
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");

  // list_faculty_news snake alias validation via stdin
  res = runCli(["list_faculty_news", "--args-file", "-"], { input: "{}" });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");

  // get-faculty-news-item validation via stdin + snake alias
  res = runCli(["get-faculty-news-item", "--args-file", "-"], {
    input: JSON.stringify({ faculty: "法学部", source: "cis", item_id: "not-a-news-id" }),
  });
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");

  res = runCli(["get_faculty_news_item", "--args-file", "-"], { input: "{}" });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");

  res = runCli(["get-faculty-news-item", "--args-file", "-"], {
    input: JSON.stringify({ faculty: "法学部", extra: true }),
  });
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /Unknown faculty news parameter/);
});

test("CLI get-syllabus-info --faculty-code matches MCP and --args-file without overriding default_faculty_code", async (t) => {
  const tempRoot = makeTmp(t, "uf-syllabus-faculty-");
  const configDir = path.join(tempRoot, "config");
  const runtimePath = path.join(configDir, "runtime.json");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(runtimePath, JSON.stringify({ default_faculty_code: "AK" }));
  fs.writeFileSync(
    path.join(configDir, "timetable.json"),
    JSON.stringify({
      year: 2026,
      term: "fall",
      default_faculty_code: "AK",
      classes: [{ course_code: "C1015", course_name: "模擬調査1", syllabus_id: 99 }],
    })
  );
  const catalogHtml = `<h2><span class="jp">（1件）</span></h2><ul><li class="jp"><a href="preview.php?no_id=99&amp;nendo=2026&amp;gakubueng=AN">
    <h3 class="subjectTitle"><span class="jp">模擬調査1</span></h3><h4><span class="jp">教員 名</span></h4>
    <div class="subjectListSummary">
      <p><span class="item jp">授業コード</span><span class="en">Class code</span>：C1015</p>
      <p><span class="item jp">開講時期</span><span class="en">Term</span>：秋学期授業/Fall</p>
    </div></a></li></ul>`;
  const detailHtml = `<h2 class="subjectTitle"><div class="code">ABC</div><span class="jp">模擬調査1</span><span class="en">Title</span></h2>
    <h3><span class="jp">担当　教員</span><span class="en">Teacher</span></h3>
    <table>
      <tr><td><span class="jp">年度</span></td><td>2026</td></tr>
      <tr><td><span class="jp">授業コード</span></td><td>C1015</td></tr>
      <tr><td><span class="jp">開講時期</span></td><td>秋学期集中</td></tr>
      <tr><td><span class="jp">教室名称</span></td><td>Lab-A</td></tr>
    </table>
    <h3 class="subjectSubTitle active"><span class="jp">授業計画</span><span class="en">Plan</span></h3>
    <div class="subjectDetail"><h4>第1回[対面/face to face]：復習：集合</h4><p>演習</p></div>
    <h3 class="subjectSubTitle active"><span class="jp">成績評価の方法と基準</span><span class="en">Grading</span></h3>
    <div class="subjectDetail"><p>課題（～50％）、試験（～50％）</p></div>`;
  const preloadPath = path.join(tempRoot, "mock-fetch.mjs");
  fs.writeFileSync(
    preloadPath,
    `
const catalogHtml = ${JSON.stringify(catalogHtml)};
const detailHtml = ${JSON.stringify(detailHtml)};
globalThis.fetch = async (url) => {
  const parsed = new URL(String(url));
  if (parsed.origin !== "https://syllabus.hosei.ac.jp") throw new Error("unexpected fetch origin");
  if (parsed.searchParams.has("kodo_2")) {
    if (parsed.searchParams.get("kodo_2") !== "C1015") throw new Error("unexpected course search");
    return new Response(catalogHtml, { status: 200, headers: { "content-type": "text/html" } });
  }
  if (parsed.searchParams.has("no_id")) {
    if (parsed.searchParams.get("no_id") !== "99" || parsed.searchParams.get("gakubueng") !== "AN") {
      throw new Error("unexpected syllabus detail request");
    }
    return new Response(detailHtml, { status: 200, headers: { "content-type": "text/html" } });
  }
  throw new Error("unexpected fetch request");
};
`
  );
  const mcpArgs = { course: "C1015", year: 2026, term: "fall", syllabus_id: 99, faculty_code: "AN" };
  const argsFile = path.join(tempRoot, "args.json");
  fs.writeFileSync(argsFile, JSON.stringify(mcpArgs));
  const baseEnv = {
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_RUNTIME_CONFIG: runtimePath,
  };
  const runCliWithMock = (args, cacheName) =>
    spawnSync(
      process.execPath,
      ["--import", pathToFileURL(preloadPath).href, CLI_PATH, ...args],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ...baseEnv,
          UNIVERSITY_FETCH_CACHE_DIR: path.join(tempRoot, cacheName),
        },
      }
    );
  const flagRes = runCliWithMock(
    [
      "get-syllabus-info",
      "--course", "C1015",
      "--year", "2026",
      "--term", "fall",
      "--syllabus-id", "99",
      "--faculty-code", "AN",
    ],
    "cache-flag"
  );
  assert.equal(flagRes.status, 0, flagRes.stderr);
  const argsFileRes = runCliWithMock(["get-syllabus-info", "--args-file", argsFile], "cache-args");
  assert.equal(argsFileRes.status, 0, argsFileRes.stderr);

  const fetchedUrls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const parsed = new URL(String(url));
    fetchedUrls.push(parsed);
    if (parsed.searchParams.has("kodo_2")) {
      return new Response(catalogHtml, { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.searchParams.has("no_id")) {
      return new Response(detailHtml, { status: 200, headers: { "content-type": "text/html" } });
    }
    throw new Error("unexpected fetch request");
  });
  const mcpEnv = {
    ...process.env,
    ...baseEnv,
    UNIVERSITY_FETCH_CACHE_DIR: path.join(tempRoot, "cache-mcp"),
  };
  const { handleMessage } = createMcpHandler({
    handlers: {
      getSyllabusInfo: (args) => getSyllabusInfo({ ...args, env: mcpEnv }),
    },
  });
  const mcpResponse = await handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "get_syllabus_info", arguments: mcpArgs },
  });
  assert.equal(mcpResponse.result.isError, false);
  const mcpPayload = JSON.parse(mcpResponse.result.content[0].text);
  assert.ok(fetchedUrls.some((url) => url.searchParams.get("gakubueng") === "AN"));

  const expected = {
    ok: true,
    course_code: "C1015",
    syllabus_id: 99,
    faculty_code: "AN",
    enrollment_source: "code",
    resolution: "catalog",
  };
  const summarize = (payload) => {
    const course = payload.courses[0];
    return {
      ok: payload.ok,
      course_code: course.course_code,
      syllabus_id: course.syllabus_id,
      faculty_code: course.faculty_code,
      enrollment_source: course.enrollment_source,
      resolution: course.resolution,
    };
  };
  const flagPayload = JSON.parse(flagRes.stdout);
  const argsFilePayload = JSON.parse(argsFileRes.stdout);
  assert.deepEqual(summarize(flagPayload), expected);
  assert.deepEqual(summarize(argsFilePayload), expected);
  assert.deepEqual(summarize(mcpPayload), expected);
  assert.match(flagPayload.courses[0].source_url, /[?&]gakubueng=AN(?:&|$)/);
});

test("CLI --args-file rejects string concurrency and null Hoppii source like MCP, and rejects conflicting item-id aliases", () => {
  let res = runCli(["resolve-items", "--args-file", "-"], {
    input: JSON.stringify({
      source: "site",
      course: "C1023",
      item_ids: ["site:C1023:abcdef123456"],
      concurrency: "4",
    }),
  });
  assert.equal(res.status, 1);
  let payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /concurrency/);

  res = runCli(["fetch-items", "--args-file", "-"], {
    input: JSON.stringify({
      resolved_items: [{ item_id: "site:C1023:abcdef123456" }],
      concurrency: "4",
    }),
  });
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /concurrency/);

  res = runCli(["list-hoppii-items", "--args-file", "-"], {
    input: JSON.stringify({ source: null }),
  });
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /source/);

  res = runCli([
    "get-hoppii-item",
    "--item-id", "hoppii:msg:12345678",
    "--item_id", "hoppii:msg:87654321",
  ]);
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /Conflicting values/);
});

test("CLI rejects out-of-range concurrency, --input/--args-file conflicts, and unknown auth-status args-file keys", () => {
  // resolve-items concurrency out of range / float / bare flag
  for (const concurrency of ["9", "0", "2.5", "NaN", ""]) {
    const res = runCli([
      "resolve-items",
      "--source",
      "site",
      "--course",
      "C1023",
      "--items",
      "site:C1023:abcdef123456",
      "--concurrency",
      concurrency,
    ]);
    assert.equal(res.status, 1, `concurrency=${JSON.stringify(concurrency)}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "INVALID_ARGUMENT");
  }

  // fetch-items cannot combine --input and --args-file
  let res = runCli(["fetch-items", "--input", "-", "--args-file", "-"], { input: "[]" });
  assert.equal(res.status, 1);
  let payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /not both/);

  // fetch-items --args-file missing resolved_items uses MCP-shaped validation
  res = runCli(["fetch-items", "--args-file", "-"], { input: "{}" });
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /resolved_items/);

  // diff-tasks cannot combine --input and --args-file
  res = runCli(["diff-tasks", "--input", "-", "--args-file", "-"], { input: "[]" });
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /not both/);

  // diff-tasks --args-file unknown key rejected before any network/core work
  res = runCli(["diff-tasks", "--args-file", "-"], {
    input: JSON.stringify({ bogus: true }),
  });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");

  // auth-status accepts args-file {} and rejects any key (schema has no properties)
  res = runCli(["auth-status", "--args-file", "-"], {
    input: JSON.stringify({ bogus: true }),
  });
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
});

test("R2-M1: schema positional targets, whitespace boolean literals, and positional rejection on all 21 MCP commands", (t) => {
  // schema accepts one positional target while -p/--pretty do not consume it
  let res = runCli(["schema", "-p", "search_materials"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /\n  "ok": true/);
  assert.equal(JSON.parse(res.stdout).command.command, "search-materials");

  res = runCli(["schema", "--pretty", "unknown"]);
  assert.equal(res.status, 1);
  let payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "UNKNOWN_COMMAND");
  assert.match(payload.error.message, /unknown/);

  // Invalid boolean literal must not silently enable --force; it becomes an
  // unexpected positional argument on the MCP-equivalent command.
  res = runCli(["fetch-items", "--force", "flase"]);
  assert.equal(res.status, 1);
  payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.match(payload.error.message, /Unexpected positional argument "flase"/);

  // Every MCP-equivalent command rejects unexpected positional arguments.
  for (const command of Object.values(MCP_CLI_TOOL_MAP)) {
    res = runCli([command, "--args-file", "-", "unexpected-positional"], { input: "{}" });
    assert.equal(res.status, 1, command);
    payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false, command);
    assert.equal(payload.error.code, "INVALID_ARGUMENT", command);
    assert.match(payload.error.message, /Unexpected positional/, command);
  }

  // Trimmed boolean literals are consumed and parsed correctly.
  const dir = makeTmp(t, "uf-boolean-ws-");
  const indexUrl = new URL("../src/index.mjs", import.meta.url).href;
  const loaderCode = `
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === "../src/index.mjs" && context.parentURL.endsWith("/bin/university-fetch.mjs")) {
        return { url: "data:text/javascript,mock-r2-m1", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
    export async function load(url, context, nextLoad) {
      if (url === "data:text/javascript,mock-r2-m1") {
        return {
          format: "module",
          shortCircuit: true,
          source: \`
            export * from ${JSON.stringify(indexUrl)};
            export async function fetchItems(opts) {
              return { ok: true, cmd: "fetch-items", force: opts.force, warnings: [] };
            }
            export async function closeMoodleVpnSession() {}
          \`
        };
      }
      return nextLoad(url, context);
    }
  `;
  const preload = `data:text/javascript,${encodeURIComponent(
    `import { register } from "node:module"; register("data:text/javascript,${encodeURIComponent(loaderCode)}");`
  )}`;
  const inputPath = path.join(dir, "in.json");
  fs.writeFileSync(inputPath, "[]");
  const run = (args) =>
    spawnSync(process.execPath, ["--import", preload, CLI_PATH, ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: dir },
    });

  res = run(["fetch-items", "--input", inputPath, "--force", " false "]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(JSON.parse(res.stdout).force, false);

  res = run(["fetch-items", "--input", inputPath, "--force", " true "]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(JSON.parse(res.stdout).force, true);
});

test("R2-L3: auth-set username schema pattern matches runtime validation", () => {
  const authSet = describeCliSchemaCommand("auth-set");
  const pattern = authSet.input_schema.properties.flags.properties.username.pattern;
  assert.equal(typeof pattern, "string");
  const regex = new RegExp(pattern);

  for (const valid of ["student01", "  student-01  "]) {
    assert.equal(regex.test(valid), true, `expected valid: ${JSON.stringify(valid)}`);
  }
  for (const invalid of ["  -x", "\u3000-x", "-x", "a\u0001b", "   ", ""]) {
    assert.equal(regex.test(invalid), false, `expected invalid: ${JSON.stringify(invalid)}`);
  }
});
