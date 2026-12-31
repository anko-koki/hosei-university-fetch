import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  createMcpHandler,
  startStdioMcpServer,
  MCP_TOOLS,
  MCP_SERVER_INFO,
  executeValidatedMcpTool,
  validateMcpToolArgs,
  parseMcpConcurrency,
  formatToolErrorPayload,
  isAllFailedResult,
  stripPendingPath,
} from "../src/mcp/server.mjs";
import {
  SessionRequiredError,
  UnmappedCourseError,
  SafetyViolationError,
  UniversityFetchError,
} from "../src/core/schema.mjs";

test("MCP initialize negotiates protocolVersion and exposes tools capability", async () => {
  const { handleMessage } = createMcpHandler();
  const res = await handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    },
  });

  assert.equal(res.jsonrpc, "2.0");
  assert.equal(res.id, 1);
  assert.equal(res.result.protocolVersion, "2025-03-26");
  assert.deepEqual(res.result.serverInfo, MCP_SERVER_INFO);
  assert.equal(res.result.capabilities.tools.listChanged, false);

  // Notifications must produce no response
  const notifRes = await handleMessage({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notifRes, null);
});

test("MCP tools/list exposes exactly the 21 non-interactive tools and excludes login", async () => {
  const { handleMessage } = createMcpHandler();
  const res = await handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });

  const names = res.result.tools.map((t) => t.name);
  assert.deepEqual(names, [
    "auth_status",
    "list_courses",
    "list_items",
    "resolve_items",
    "fetch_items",
    "get_due_items",
    "sweep_due_text",
    "get_timetable",
    "get_syllabus_info",
    "search_syllabus",
    "search_opac",
    "get_opac_item",
    "list_faculty_news",
    "get_faculty_news_item",
    "diff_tasks",
    "search_materials",
    "get_course_updates",
    "list_hoppii_items",
    "get_hoppii_item",
    "ledger_check",
    "brief",
  ]);
  assert.equal(names.includes("login"), false);
  assert.equal(MCP_TOOLS.length, 21);

  const updatesTool = res.result.tools.find(tool => tool.name === "get_course_updates");
  assert.deepEqual(updatesTool.annotations, {
    readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
  });

  const searchTool = res.result.tools.find(tool => tool.name === "search_materials");
  assert.deepEqual(searchTool.inputSchema.required, ["query"]);
  assert.deepEqual(Object.keys(searchTool.inputSchema.properties), [
    "query", "source", "course", "limit", "extensions", "since", "check_exists",
  ]);
  assert.equal(searchTool.inputSchema.properties.limit.type, "integer");
  assert.equal(searchTool.inputSchema.properties.limit.minimum, 1);
  assert.equal(searchTool.inputSchema.properties.limit.maximum, 500);
  assert.equal(searchTool.inputSchema.properties.extensions.type, "array");
  assert.equal(searchTool.inputSchema.properties.extensions.minItems, 1);
  assert.deepEqual(searchTool.inputSchema.properties.extensions.items, {
    type: "string", minLength: 1,
  });
  assert.equal(searchTool.inputSchema.properties.since.type, "string");
  assert.equal(searchTool.inputSchema.properties.check_exists.type, "boolean");
  assert.equal(searchTool.inputSchema.properties.check_exists.default, false);
  assert.match(searchTool.description, /metadata-only/i);
  assert.match(searchTool.description, /local file path/i);
  assert.match(searchTool.description, /comma-separated/i);
  assert.match(searchTool.description, /YYYY-MM-DD/);
  assert.match(searchTool.description, /ISO-8601/);
  assert.match(searchTool.description, /check_exists/);
  assert.equal(searchTool.annotations.readOnlyHint, true);
  assert.equal(searchTool.annotations.openWorldHint, false);

  const ledgerTool = res.result.tools.find((tool) => tool.name === "ledger_check");
  assert.deepEqual(ledgerTool.annotations, {
    readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
  });
  assert.deepEqual(Object.keys(ledgerTool.inputSchema.properties), [
    "source", "course", "verify_hash", "missing_only",
  ]);
  assert.deepEqual(ledgerTool.inputSchema.properties.source.enum, ["all", "webclass", "moodle", "site"]);
  assert.equal(ledgerTool.inputSchema.properties.source.default, "all");
  assert.equal(ledgerTool.inputSchema.properties.course.type, "string");
  assert.equal(ledgerTool.inputSchema.properties.course.minLength, 1);
  assert.equal(ledgerTool.inputSchema.properties.verify_hash.type, "boolean");
  assert.equal(ledgerTool.inputSchema.properties.verify_hash.default, false);
  assert.equal(ledgerTool.inputSchema.properties.missing_only.type, "boolean");
  assert.equal(ledgerTool.inputSchema.properties.missing_only.default, false);

  const briefTool = res.result.tools.find((tool) => tool.name === "brief");
  assert.deepEqual(briefTool.annotations, {
    readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true,
  });
  assert.deepEqual(Object.keys(briefTool.inputSchema.properties), [
    "date", "days", "include", "exclude", "unread_only", "include_body",
    "source", "faculty", "news_max_items", "hoppii_limit", "refresh",
  ]);
  assert.equal(briefTool.inputSchema.properties.date.format, "date");
  assert.equal(briefTool.inputSchema.properties.days.minimum, 0);
  assert.equal(briefTool.inputSchema.properties.days.maximum, 366);
  assert.equal(briefTool.inputSchema.properties.days.default, 7);
  assert.deepEqual(briefTool.inputSchema.properties.include.items.enum, [
    "timetable", "due", "hoppii", "faculty_news",
  ]);
  assert.equal(briefTool.inputSchema.properties.include.minItems, 1);
  assert.deepEqual(briefTool.inputSchema.properties.exclude.items.enum, [
    "timetable", "due", "hoppii", "faculty_news",
  ]);
  assert.equal(briefTool.inputSchema.properties.unread_only.default, true);
  assert.equal(briefTool.inputSchema.properties.include_body.default, true);
  assert.deepEqual(briefTool.inputSchema.properties.source.enum, ["all", "webclass", "moodle", "site"]);
  assert.equal(briefTool.inputSchema.properties.source.default, "all");
  assert.ok(Array.isArray(briefTool.inputSchema.properties.faculty.enum));
  assert.equal(briefTool.inputSchema.properties.news_max_items.minimum, 1);
  assert.equal(briefTool.inputSchema.properties.news_max_items.maximum, 100);
  assert.equal(briefTool.inputSchema.properties.news_max_items.default, 10);
  assert.equal(briefTool.inputSchema.properties.hoppii_limit.minimum, 1);
  assert.equal(briefTool.inputSchema.properties.hoppii_limit.maximum, 100);
  assert.equal(briefTool.inputSchema.properties.hoppii_limit.default, 20);
  assert.equal(
    briefTool.inputSchema.properties.hoppii_limit.description,
    "Maximum total Hoppii items returned across selected sources (1-100, default 20)"
  );
  assert.equal(briefTool.inputSchema.properties.refresh.default, false);

  for (const tool of res.result.tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(typeof tool.description, "string");
    assert.equal(tool.annotations.destructiveHint, false);
  }
});

test("MCP tools/call rejects login and unknown tools with JSON-RPC -32602", async () => {
  const { handleMessage } = createMcpHandler();

  for (const forbidden of ["login", "submit_assignment", "start_quiz", "auth_set"]) {
    const res = await handleMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: forbidden, arguments: {} },
    });
    assert.equal(res.error.code, -32602);
    assert.match(res.error.message, /Unknown or disallowed tool/);
  }
});

test("MCP tools/call dispatches all 5 tools with headed=false and preserves safety_audit", async () => {
  const calls = [];
  const { handleMessage } = createMcpHandler({
    defaultActor: "mcp",
    handlers: {
      getAuthStatus: () => {
        calls.push(["auth_status"]);
        return {
          webclass: { configured: true, username: "u1" },
          moodle: { configured: true, username: "u2" },
        };
      },
      listCourses: async (opts) => {
        calls.push(["list_courses", opts]);
        return { ok: true, courses: [{ source: "webclass", course_code: "C1011" }], warnings: [] };
      },
      listItems: async (opts) => {
        calls.push(["list_items", opts]);
        return { ok: true, source: opts.source, course: { course_code: "C1011" }, items: [], warnings: [] };
      },
      resolveItems: async (opts) => {
        calls.push(["resolve_items", opts]);
        return {
          ok: true,
          source: opts.source,
          course: { course_code: "C1011" },
          resolved: [{
            item_id: "wc:C1011:abc123",
            resolved_type: "assignment_info",
            artifacts: [{ kind: "info", inline_content: "# 課題情報\n" }],
          }],
          safety_audit: {
            total_requests: 3,
            blocked_requests: [],
            allowed_safe_starts: [],
            mutating_requests_attempted: 0,
          },
          warnings: [],
        };
      },
      fetchItems: async (opts) => {
        calls.push(["fetch_items", opts]);
        return {
          ok: true,
          summary: { success: 1, skipped_duplicate: 0, failed: 0 },
          results: [{ item_id: "wc:C1011:abc123", status: "success" }],
          warnings: [],
        };
      },
    },
  });

  // 1. auth_status
  let res = await handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "auth_status", arguments: {} },
  });
  assert.equal(res.result.isError, false);
  const authPayload = JSON.parse(res.result.content[0].text);
  assert.equal(authPayload.ok, true);
  assert.equal(authPayload.keychain.webclass.configured, true);

  // 2. list_courses
  res = await handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "list_courses", arguments: { source: "webclass" } },
  });
  assert.equal(res.result.isError, false);
  assert.deepEqual(calls[1], ["list_courses", { source: "webclass", headed: false }]);

  // 3. list_items
  res = await handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "list_items", arguments: { source: "webclass", course: "C1011" } },
  });
  assert.equal(res.result.isError, false);
  assert.deepEqual(calls[2], ["list_items", { source: "webclass", course: "C1011", headed: false }]);

  // 4. resolve_items (preserves safety_audit)
  res = await handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "resolve_items",
      arguments: {
        source: "webclass",
        course: "C1011",
        item_ids: ["wc:C1011:abc123"],
        concurrency: 2,
      },
    },
  });
  assert.equal(res.result.isError, false);
  const resolvedPayload = JSON.parse(res.result.content[0].text);
  assert.equal(resolvedPayload.safety_audit.mutating_requests_attempted, 0);
  assert.equal(resolvedPayload.resolved[0].artifacts[0].inline_content, "# 課題情報\n");
  assert.deepEqual(calls[3], [
    "resolve_items",
    {
      source: "webclass",
      course: "C1011",
      itemIds: ["wc:C1011:abc123"],
      all: false,
      concurrency: 2,
      headed: false,
    },
  ]);

  // 5. fetch_items
  res = await handleMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "fetch_items",
      arguments: {
        resolved_items: resolvedPayload.resolved,
      },
    },
  });
  assert.equal(res.result.isError, false);
  assert.deepEqual(calls[4], [
    "fetch_items",
    {
      resolvedItems: resolvedPayload.resolved,
      actor: "mcp",
      includeBundles: false,
      force: false,
      concurrency: 4,
      headed: false,
    },
  ]);
});

test("MCP tools/call rejects disallowed override arguments and returns structured domain errors", async () => {
  const { handleMessage } = createMcpHandler({
    handlers: {
      listItems: async () => {
        throw new SessionRequiredError("webclass", "MFA needed", { mfa_required: true });
      },
      fetchItems: async () => {
        throw new UnmappedCourseError("Course X is not mapped", { course_code: "X9999" });
      },
      resolveItems: async () => {
        throw new SafetyViolationError("Blocked mutating URL");
      },
    },
  });

  // Disallowed extra arg (headed / dest_root)
  let res = await handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "list_courses", arguments: { headed: true } },
  });
  assert.equal(res.result.isError, true);
  assert.equal(JSON.parse(res.result.content[0].text).error.code, "INVALID_ARGUMENT");

  // SESSION_REQUIRED + mfa_required preserved
  res = await handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "list_items", arguments: { source: "webclass", course: "C1011" } },
  });
  assert.equal(res.result.isError, true);
  const sessErr = JSON.parse(res.result.content[0].text);
  assert.equal(sessErr.error.code, "SESSION_REQUIRED");
  assert.equal(sessErr.error.mfa_required, true);

  // UNMAPPED_COURSE preserved
  res = await handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "fetch_items", arguments: { resolved_items: [{ item_id: "wc:X9999:1" }] } },
  });
  assert.equal(res.result.isError, true);
  assert.equal(JSON.parse(res.result.content[0].text).error.code, "UNMAPPED_COURSE");

  // SAFETY_VIOLATION preserved
  res = await handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "resolve_items",
      arguments: { source: "webclass", course: "C1011", item_ids: ["wc:C1011:1"] },
    },
  });
  assert.equal(res.result.isError, true);
  assert.equal(JSON.parse(res.result.content[0].text).error.code, "SAFETY_VIOLATION");
});

test("startStdioMcpServer handles newline-delimited JSON-RPC framing and parse errors", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();

  const lines = [];
  output.setEncoding("utf8");
  output.on("data", (chunk) => {
    for (const part of chunk.split("\n")) {
      if (part.trim()) lines.push(JSON.parse(part));
    }
  });

  const server = startStdioMcpServer({ input, output, errorOutput });

  input.write("TEST_ONLY invalid JSON\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
  input.end();

  await new Promise((resolve) => setTimeout(resolve, 30));
  await server.whenIdle();
  server.close();

  assert.equal(lines.length, 3);
  assert.equal(lines[0].error.code, -32700);
  assert.doesNotMatch(JSON.stringify(lines[0]), /TEST_ONLY/);
  assert.deepEqual(lines[1], { jsonrpc: "2.0", id: 1, result: {} });
  assert.equal(lines[2].id, 2);
  assert.equal(lines[2].result.tools.length, 21);
});

test("shared MCP dispatch primitives validate arguments, enforce headed=false, and sanitize outputs", async () => {
  assert.equal(parseMcpConcurrency(undefined), 4);
  assert.equal(parseMcpConcurrency(6), 6);
  for (const bad of ["4", 1.5, 0, 7, null]) {
    assert.throws(
      () => parseMcpConcurrency(bad),
      (err) => err.code === "INVALID_ARGUMENT" && /concurrency/.test(err.message)
    );
  }
  assert.throws(
    () => validateMcpToolArgs("list_faculty_news", { faculty: "法学部", extra: true }),
    (err) => err.code === "INVALID_ARGUMENT" && /Unknown faculty news parameter/.test(err.message)
  );

  const seen = [];
  const handlers = {
    getAuthStatus: () => ({
      webclass: { configured: true, username: "u1", backend: "keychain" },
      moodle: { configured: false },
    }),
    listCourses: async (opts) => {
      seen.push(["list_courses", opts]);
      return { ok: true, courses: [] };
    },
    listHoppiiItems: async (opts) => {
      seen.push(["list_hoppii_items", opts]);
      return { ok: true, access_token: "placeholder", pending_path: "/tmp/pending" };
    },
  };

  const auth = await executeValidatedMcpTool("auth_status", {}, { handlers, enforceHeadedFalse: true });
  assert.equal(auth.ok, true);
  assert.equal(auth.auth.webclass.configured, true);
  assert.equal(auth.keychain.webclass.configured, true);

  const courses = await executeValidatedMcpTool("list_courses", {}, {
    handlers,
    contextOverrides: { headed: true, profileDir: "/prof", port: 1234 },
    enforceHeadedFalse: true,
  });
  assert.equal(courses.ok, true);
  assert.deepEqual(seen.at(-1), [
    "list_courses",
    { profileDir: "/prof", port: 1234, source: "all", headed: false },
  ]);

  const hoppii = await executeValidatedMcpTool("list_hoppii_items", { source: null }, {
    handlers,
    contextOverrides: { profileDir: "/prof" },
  });
  assert.equal(seen.at(-1)[1].source, null);
  assert.equal(seen.at(-1)[1].profileDir, "/prof");
  assert.equal(hoppii.access_token, "[REDACTED]");
  assert.equal("pending_path" in hoppii, false);
  assert.equal(hoppii.pending_exists, true);

  assert.equal(isAllFailedResult("get_syllabus_info", {
    ok: false,
    courses: [{ error: { code: "SYLLABUS_UNAVAILABLE" } }],
  }), true);
  assert.equal(isAllFailedResult("get_syllabus_info", {
    ok: false,
    courses: [{ course_code: "C1011" }, { error: { code: "SYLLABUS_UNAVAILABLE" } }],
  }), false);
  assert.equal(isAllFailedResult("list_courses", { ok: false }), true);
  assert.equal(isAllFailedResult("list_courses", { ok: true }), false);

  const formatted = formatToolErrorPayload(
    new SessionRequiredError("webclass", "MFA needed", { mfa_required: true })
  );
  assert.equal(formatted.code, "SESSION_REQUIRED");
  assert.equal(formatted.mfa_required, true);
  assert.deepEqual(stripPendingPath({ ok: false, pending_path: "/tmp/p", warnings: [] }), {
    ok: false,
    pending_exists: true,
    warnings: [],
  });
});

test("MCP reports total failures but keeps partially usable resolve, fetch and update results", async () => {
  for (const ok of [true, false]) {
    const report = async () => ({ ok, partial: ok, warnings: [{ code: "READ_FAILED" }] });
    const { handleMessage } = createMcpHandler({ handlers: {
      resolveItems: report, fetchItems: report, getCourseUpdates: report,
    } });
    for (const name of ["resolve_items", "fetch_items", "get_course_updates"]) {
      const args = name === "fetch_items" ? { resolved_items: [{ item_id: "item" }] } : {};
      const { result } = await handleMessage({ jsonrpc: "2.0", id: 42, method: "tools/call", params: { name, arguments: args } });
      assert.equal(result.isError, !ok);
      assert.equal(JSON.parse(result.content[0].text).warnings[0].code, "READ_FAILED");
    }
  }
});

test("W1-F4: formatToolErrorPayload only serializes UniversityFetchError.toJSON()", async () => {
  const foreign = Object.assign(new Error("boom"), {
    code: "CUSTOM",
    toJSON() {
      return { code: "CUSTOM", message: "boom", secret_extra: "LEAK" };
    },
  });
  const formatted = formatToolErrorPayload(foreign);
  assert.deepEqual(formatted, { code: "INTERNAL_ERROR", message: "boom" });
  assert.equal("secret_extra" in formatted, false);
  assert.equal(JSON.stringify(formatted).includes("LEAK"), false);

  const { handleMessage } = createMcpHandler({
    handlers: {
      getDueItems: () => {
        throw foreign;
      },
    },
  });
  const { result } = await handleMessage({
    jsonrpc: "2.0",
    id: 43,
    method: "tools/call",
    params: { name: "get_due_items", arguments: {} },
  });
  assert.equal(result.isError, true);
  const text = result.content[0].text;
  assert.equal(text.includes("LEAK"), false);
  assert.equal(text.includes("secret_extra"), false);
  const payload = JSON.parse(text);
  assert.equal(payload.error.code, "INTERNAL_ERROR");
  assert.equal(payload.error.message, "boom");
});

test("R2-L1: formatToolErrorPayload normalizes non-string foreign error messages", async () => {
  const foreign = { message: 42 };
  assert.deepEqual(formatToolErrorPayload(foreign), {
    code: "INTERNAL_ERROR",
    message: "42",
  });

  const { handleMessage } = createMcpHandler({
    handlers: {
      getDueItems: () => {
        throw foreign;
      },
    },
  });
  const response = await handleMessage({
    jsonrpc: "2.0",
    id: 44,
    method: "tools/call",
    params: { name: "get_due_items", arguments: {} },
  });
  assert.equal("error" in response, false);
  assert.notEqual(response.error?.code, -32603);
  const { result } = response;
  assert.equal(result.isError, true);
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.error.code, "INTERNAL_ERROR");
  assert.equal(payload.error.message, "42");
});

test("W1-F5: enforceHeadedFalse clamps headed for non-core browser tools too", async () => {
  let seen = null;
  const result = await executeValidatedMcpTool("get_due_items", {}, {
    contextOverrides: { headed: true },
    enforceHeadedFalse: true,
    handlers: {
      getDueItems: (opts) => {
        seen = opts;
        return { ok: true, items: [] };
      },
    },
  });
  assert.equal(result.ok, true);
  assert.ok(seen, "handler must be invoked");
  assert.equal(seen.headed, false);
});

test("search_materials MCP forwards limit/extensions/since/check_exists without coercing invalid types", async () => {
  const calls = [];
  const handler = (...args) => {
    calls.push(args);
    return { ok: true, count: 0, total_count: 0, truncated: false, results: [] };
  };
  const valid = {
    query: "x",
    limit: 2,
    extensions: [".PDF", "tex"],
    since: "2026-12-01",
    check_exists: true,
  };
  let result = await executeValidatedMcpTool("search_materials", valid, {
    handlers: { searchMaterials: handler },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0], [valid]);

  for (const bad of [
    { query: "x", limit: "2" },
    { query: "x", extensions: "pdf" },
    { query: "x", since: 123 },
    { query: "x", check_exists: "true" },
  ]) {
    calls.length = 0;
    await executeValidatedMcpTool("search_materials", bad, {
      handlers: { searchMaterials: handler },
    });
    assert.deepEqual(calls[0], [bad]);
  }

  calls.length = 0;
  await executeValidatedMcpTool("search_materials", { query: "x", limit: 1 }, {
    handlers: { searchMaterials: handler },
    contextOverrides: { manifestPath: "/manifest.json", courseMapPath: "/map.json" },
  });
  assert.deepEqual(calls[0], [
    { query: "x", limit: 1 },
    { manifestPath: "/manifest.json", courseMapPath: "/map.json" },
  ]);
});

test("ledger_check and brief MCP dispatch pass only provided args with context and sanitize brief output", async () => {
  let ledgerSeen;
  const ledgerResult = await executeValidatedMcpTool(
    "ledger_check",
    { source: "site", verify_hash: true, missing_only: true },
    {
      handlers: { ledgerCheck: (opts) => { ledgerSeen = opts; return { ok: true }; } },
      contextOverrides: {
        manifestPath: "/manifest.json",
        courseMapPath: "/map.json",
        env: { UF_TEST: "1" },
        runtimeConfig: { default_faculty_code: "AK" },
        destRoot: "/dest",
        profileDir: "/prof",
        port: 1234,
        headed: true,
      },
    }
  );
  assert.equal(ledgerResult.ok, true);
  assert.deepEqual(ledgerSeen, {
    manifestPath: "/manifest.json",
    courseMapPath: "/map.json",
    env: { UF_TEST: "1" },
    runtimeConfig: { default_faculty_code: "AK" },
    source: "site",
    verify_hash: true,
    missing_only: true,
  });

  let ledgerDefaultSeen;
  await executeValidatedMcpTool("ledger_check", {}, {
    handlers: { ledgerCheck: (opts) => { ledgerDefaultSeen = opts; return { ok: true }; } },
  });
  assert.deepEqual(ledgerDefaultSeen, {});

  let briefSeen;
  const briefResult = await executeValidatedMcpTool(
    "brief",
    { include: ["due"], days: 3, unread_only: false },
    {
      handlers: { getBrief: (opts) => { briefSeen = opts; return { ok: true }; } },
      contextOverrides: {
        manifestPath: "/manifest.json",
        profileDir: "/prof",
        port: 23456,
        destRoot: "/dest",
      },
    }
  );
  assert.equal(briefResult.ok, true);
  assert.deepEqual(briefSeen, {
    manifestPath: "/manifest.json",
    profileDir: "/prof",
    port: 23456,
    include: ["due"],
    days: 3,
    unread_only: false,
  });

  let briefHeadedSeen;
  await executeValidatedMcpTool(
    "brief",
    {},
    {
      handlers: { getBrief: (opts) => { briefHeadedSeen = opts; return { ok: true }; } },
      contextOverrides: {
        headed: true,
        courseMapPath: "/map.json",
        cacheDir: "/cache",
        timetablePath: "/tt.json",
        facultyCode: "AK",
        vpnMode: "disabled",
      },
      enforceHeadedFalse: true,
    }
  );
  assert.equal(briefHeadedSeen.headed, false);
  assert.equal(briefHeadedSeen.courseMapPath, "/map.json");
  assert.equal(briefHeadedSeen.cacheDir, "/cache");
  assert.equal(briefHeadedSeen.timetablePath, "/tt.json");
  assert.equal(briefHeadedSeen.facultyCode, "AK");
  assert.equal(briefHeadedSeen.vpnMode, "disabled");

  const sanitized = await executeValidatedMcpTool("brief", {}, {
    handlers: {
      getBrief: () => ({
        ok: true,
        access_token: "placeholder",
        items: [{ token: "placeholder", title: "ok" }],
        pending_path: "/tmp/pending",
      }),
    },
  });
  assert.equal(sanitized.access_token, "[REDACTED]");
  assert.equal(sanitized.items[0].token, "[REDACTED]");
  assert.equal("pending_path" in sanitized, false);
  assert.equal(sanitized.pending_exists, true);

  assert.throws(
    () => validateMcpToolArgs("ledger_check", { bogus: true }),
    (err) => err.code === "INVALID_ARGUMENT" && /Unknown parameter/.test(err.message)
  );
  assert.throws(
    () => validateMcpToolArgs("brief", { bogus: true }),
    (err) => err.code === "INVALID_ARGUMENT" && /Unknown parameter/.test(err.message)
  );
});

test("brief and ledger_check MCP results map ok=false to isError and sanitize Hoppii errors", async () => {
  const { handleMessage } = createMcpHandler({
    handlers: {
      ledgerCheck: () => ({ ok: true }),
      getBrief: () => ({ ok: true, partial: true, warnings: [] }),
    },
  });
  let res = await handleMessage({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ledger_check", arguments: {} },
  });
  assert.equal(res.result.isError, false);
  res = await handleMessage({
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "brief", arguments: {} },
  });
  assert.equal(res.result.isError, false);

  const failing = createMcpHandler({
    handlers: {
      ledgerCheck: () => ({ ok: false }),
      getBrief: () => ({ ok: false, partial: false, warnings: [] }),
    },
  });
  res = await failing.handleMessage({
    jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ledger_check", arguments: {} },
  });
  assert.equal(res.result.isError, true);
  res = await failing.handleMessage({
    jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "brief", arguments: {} },
  });
  assert.equal(res.result.isError, true);
  assert.equal(isAllFailedResult("brief", { ok: false, partial: false }), true);
  assert.equal(isAllFailedResult("brief", { ok: true, partial: true }), false);

  const erroring = createMcpHandler({
    handlers: {
      getBrief: () => {
        throw new UniversityFetchError("HOPPII_REQUEST_ERROR", "failed", {
          warnings: [{ access_token: "placeholder" }],
        });
      },
    },
  });
  res = await erroring.handleMessage({
    jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "brief", arguments: {} },
  });
  assert.equal(res.result.isError, true);
  const payload = JSON.parse(res.result.content[0].text);
  assert.equal(payload.error.code, "HOPPII_REQUEST_ERROR");
  assert.equal(JSON.stringify(payload).includes("placeholder"), false);
});
