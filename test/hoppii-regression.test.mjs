import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { normalizeProfileDir, resolveProfileDir } from "../src/browser/context.mjs";
import { publicResult, redactText } from "../src/core/redact.mjs";
import { auditedRequest, authorizeRequest, createAudit } from "../src/core/safety.mjs";
import { UniversityFetchError } from "../src/core/schema.mjs";
import { getHoppiiItem, listHoppiiItems } from "../src/layers/hoppii.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";
import {
  fetchHoppiiBulletin, fetchHoppiiMessages, fetchHoppiiMessageDetail,
  findItemInCachedLists, invalidateCachedLists, markItemReadInCachedLists,
  parseMessageDetailHtml, parseMessageListHtml, parseNoticeDetailHtml, parseNoticeListHtml, parseNoticePaging,
  readHoppiiCache, resolveHoppiiCacheScope, sanitizeHoppiiValue, sanitizeLinkUrl, sweepExpiredHoppiiCache,
  validateCachedListValue, writeHoppiiCache,
} from "../src/sources/hoppii.mjs";

const exec = promisify(execFile);
const identity = { backend: "test", username: "synthetic-A" };
const id = "hoppii:msg:42";
const noticeId = "hoppii:bulletin:42";
const key = { source: "messages", folder: "inbox", range: "all", max_pages: 10 };
const scopeId = resolveHoppiiCacheScope({ accountIdentity: identity });
const lookup = { source: "messages", folder: "inbox", itemId: id };
const close = async () => {};
const warning = (result, code) => result.warnings.some(w => w.code === code);

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-hoppii-regression-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function row(idx = 42, state = "0", check = state) {
  return `<table id="table_list"><tr><td></td><td></td><td></td><td></td>
    <td><a onclick="openWin(1,0,9,${idx},'${state}',0,0)">Test</a></td>
    <td><input name="move_chk[]" value="${idx},9,${check}"></td></tr></table>`;
}

function card(idx = 42, extra = "", unread = true) {
  return `<table class="def_table_info"><tr><th>${extra}</th></tr>
    <tr><td></td><td></td><td class="td_left">
    <h3><span id="VIEW_HISTORY_${idx}">${unread ? "未読" : ""}</span>
    <a href="javascript:openWin(${idx},1)">Test</a></h3>
    <p class="def_p">Preview</p></td></tr></table>`;
}

function message(body = "Test", idx = 42) {
  return `<div id="u002_contents"><form name="form_detail">
    <input id="MSG_REQ_IDX" value="${idx}"><input id="SEND_USER_IDX" value="9">
    <div class="def_block_cnt">${body}</div></form></div>`;
}

const bulletin = `<div id="u008_contents"><input id="NOTICE_IDX" value="42">
  <h2 id="src1_subject">Test</h2><p id="src1_body"></p>
  <input id="SCHEDULER_BODY" value=""><input id="src1" value="Fallback"></div>`;

function listing({ folder = "inbox", range = "all", state = "0", html = row(42, state) } = {}) {
  const { items, warnings } = parseMessageListHtml(html, { folder, range });
  return {
    source: "messages", folder, range, items, warnings, pages_fetched: 1, total_pages: 1, truncated: false,
    unread_count: items.filter(i => i.is_read === false).length,
    unknown_read_count: items.filter(i => i.is_read === null).length,
  };
}

function deps(overrides = {}) {
  return {
    accountIdentity: identity,
    launchBrowser: async () => ({ close }),
    fetchMessages: async (_, params) => listing(params),
    fetchMessageDetail: async (_, args) => {
      args.onDispatched();
      return parseMessageDetailHtml(message(), args);
    },
    ...overrides,
  };
}

function response(html, overrides) {
  return { status: () => 200, headers: () => ({}), text: async () => html, dispose: close, ...overrides };
}

// All requests, including deep pagination, terminate in the synthetic adapter.
function browser(route) {
  const client = {
    async post(url, { data }) {
      const form = Object.fromEntries(new URLSearchParams(data));
      const result = await route(form, url);
      return typeof result === "string" ? response(result) : result;
    },
  };
  return {
    hoppiiListRequest: auditedRequest(client, createAudit(), { hoppiiRead: "list" }),
    hoppiiDetailRequest: auditedRequest(client, createAudit(), { hoppiiRead: "detail" }),
    withPage: async fn => fn({}),
    close,
  };
}

test("H1/N5: independent flags and conflicting duplicates yield unknown state and counts", async () => {
  const conflictHtmls = [
    `<table id="table_list"><tr><td><img src="../common/img/mail_opn_icn.gif"></td><td></td><td></td><td></td>
      <td><a onclick="openWin(1,0,9,42,'0',0,0)">Test</a></td><td><input name="move_chk[]" value="42,9,0"></td></tr></table>`,
    `<table id="table_list"><tr><td><img src="../common/img/mail_cls_icn.gif"></td><td></td><td></td><td></td>
      <td><a onclick="openWin(1,0,9,42,'1',0,0)">Test</a></td><td><input name="move_chk[]" value="42,9,0"></td></tr></table>`,
  ];
  for (const html of conflictHtmls) {
    const parsed = parseMessageListHtml(html);
    assert.equal(parsed.items[0].is_read, null);
    assert.ok(warning(parsed, "HOPPII_MESSAGE_READ_STATE_UNKNOWN"));
  }
  // Real Hoppii read message carries move_chk[] third field "0" (msg_get_all), not msg_open_div.
  const realRead = parseMessageListHtml(
    `<table id="table_list"><tr><th></th><th></th><th>緊急</th><th>締切</th><th>件名</th><th>発信者所属</th><th>発信者</th><th>送信日</th><th>開封日</th></tr>
      <tr><td><input name="move_chk[]" value="42,9,0"></td><td><img src="../common/img/mail_opn_icn.gif"></td>
      <td></td><td></td><td><a onclick="openWin(0,1,9,42,'1',0,0)">Test</a></td><td>Dept</td><td>Sender</td><td>2026/04/01</td><td>2026/04/02</td></tr></table>`
  );
  assert.equal(realRead.items[0].is_read, true);
  assert.deepEqual(realRead.warnings, []);
  const messages = await fetchHoppiiMessages(browser(({ method, page }) =>
    method === "getMessagePaging" ? '<a href="getData(a,b,c,2)">2</a>' : row(42, page === "1" ? "1" : "0")));
  const notices = await fetchHoppiiBulletin(browser(() => card(42, "", false) + card()));
  for (const [data, source] of [[messages, "MESSAGE"], [notices, "BULLETIN"]]) {
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].is_read, null);
    assert.equal(data.unknown_read_count, 1);
    assert.ok(warning(data, `HOPPII_${source}_READ_STATE_UNKNOWN`));
  }
});

test("H2: all cells, attribute types and history IDs must agree with the title link", () => {
  for (const extra of [
    '<a href="javascript:openWin(43,1)">Test</a>',
    '<button onclick="changeNotice_u008(43,1)"></button>',
    '<span id="VIEW_HISTORY_43"></span>', '<a href="detail?notice_idx=43"></a>',
    '<a onclick="openWin(42,1)" href="javascript:changeNotice_u008(43,1)"></a>',
  ]) {
    const parsed = parseNoticeListHtml(card(42, extra));
    assert.equal(parsed.items.length, 0);
    assert.ok(warning(parsed, "HOPPII_BULLETIN_CARD_PARSE_ERROR"));
  }
});

test("M2/H4/L3: require detail identifiers, expected user and content, allow attachment only and hidden fallback", () => {
  const msg = { item_id: id, native_id: "42", listItem: listing().items[0] };
  const notice = { item_id: noticeId, native_id: "42" };
  for (const html of [message().replace("MSG_REQ_IDX", "other"), message().replace("SEND_USER_IDX", "other"),
    message().replace('value="9"', 'value="10"'), message().replace("</form>", '<input id="MSG_REQ_IDX" value="43"></form>')]) {
    assert.throws(() => parseMessageDetailHtml(html, msg), { code: "HOPPII_DETAIL_MISMATCH" });
  }
  assert.throws(() => parseMessageDetailHtml(message(" <br> "), msg), { code: "HOPPII_DETAIL_PARSE_ERROR" });
  assert.equal(parseMessageDetailHtml(message('<a href="getAttachedData.php?idx=42&no=1"></a>'), msg).attachments.length, 1);
  assert.throws(() => parseNoticeDetailHtml(bulletin.replace("NOTICE_IDX", "other"), notice), { code: "HOPPII_DETAIL_MISMATCH" });
  assert.equal(parseNoticeDetailHtml(bulletin, notice).body_text, "Fallback");
});

test("M9: reject ambiguous empty structures on every request and never cache them", async t => {
  for (const [source, scope, html] of [
    ["messages", null, '<table id="table_list"></table>'],
    ["messages", null, '<table id="table_list"><tr><td> </td></tr></table>'],
    ["bulletin", "active", '<div class="def_info_body"></div>'],
    ["bulletin", "active", '<input id="NOTICE_IDX">'],
    ["bulletin", "history", '<input id="NOTICE_IDX">'],
    ["bulletin", "saved", '<div class="def_info_body"></div>'],
    ["bulletin", "history", '<table class="def_table_info"><tr><td></td></tr></table>'],
  ]) {
    const cacheDir = temp(t);
    const client = browser(({ method }) => method.endsWith("Paging") ? "" : html);
    for (let i = 0; i < 2; i++) {
      const data = await listHoppiiItems({ source, bulletin_scope: scope ?? undefined, cacheDir },
        { accountIdentity: identity, launchBrowser: async () => client });
      assert.equal(data.coverage[0].status, "partial");
      assert.equal(data.coverage[0].cache, "skipped");
      assert.match(data.warnings[0].code, /_LIST_UNRECOGNIZED$/);
    }
    assert.deepEqual(fs.readdirSync(cacheDir), []);
  }
  assert.deepEqual(parseNoticeListHtml('<input id="NOTICE_IDX">', { scope: "saved" }).warnings, []);
  assert.deepEqual(parseMessageListHtml('<table id="table_list"><tr><td>0件</td></tr></table>').warnings, []);
});

test("M8: keep observed page and item maxima through missing or shrinking pagers, warn at premature ends", async () => {
  for (const messages of [true, false]) {
    const client = browser(({ method, page }) => {
      if (!method.endsWith("Paging")) return messages ? row(page) : card(page);
      if (page === "1") return messages ? '<a href="getData(a,b,c,3)">3</a>' : "総ページ数：3 総件数：3";
      return page === "2" ? "" : "総ページ数：1 総件数：1";
    });
    const fetch = maxPages => messages ? fetchHoppiiMessages(client, { maxPages }) :
      fetchHoppiiBulletin(client, { scope: "history", year: 2026, maxPages });
    const capped = await fetch(2);
    assert.equal(capped.total_pages, 3);
    assert.equal(capped.truncated, true);
    assert.ok(warning(capped, "HOPPII_PAGINATION_INCOMPLETE"));
    const complete = await fetch(3);
    assert.equal(complete.pages_fetched, 3);
    assert.equal(complete.truncated, false);
    if (!messages) assert.equal(complete.total_count, 3);
  }
  const countOnly = await fetchHoppiiBulletin(browser(({ method, page }) => method.endsWith("Paging")
    ? (page === "1" ? "総件数：3" : "総件数：1") : card(page)), { scope: "history", maxPages: 2 });
  assert.equal(countOnly.truncated, true);
  assert.ok(warning(countOnly, "HOPPII_PAGINATION_INCOMPLETE"));
});

test("N4: a damaged twentieth saved card does not hide the next page", async () => {
  const first = Array.from({ length: 19 }, (_, i) => card(i + 1)).join("") + '<table class="def_table_info"></table>';
  const data = await fetchHoppiiBulletin(browser(({ page }) => page === "1" ? first : card(42)), { scope: "saved" });
  assert.equal(data.pages_fetched, 2);
  assert.equal(data.items.at(-1).item_id, noticeId);
  assert.ok(warning(data, "HOPPII_BULLETIN_CARD_PARSE_ERROR"));
});

test("M1/N1: overlapping range and page limits stay independent through actual pages 11–20", async t => {
  const cacheDir = temp(t);
  const pages = [];
  const first = Promise.withResolvers();
  const release = Promise.withResolvers();
  const client = browser(async ({ method, page, tree_prev_type }) => {
    if (method === "getMessagePaging") {
      if (tree_prev_type === "1" && page === "1") {
        first.resolve();
        await release.promise;
      }
      return page === "1" ? '<a href="getData(a,b,c,20)">20</a>' : "";
    }
    if (method === "getRecieveMessage") return message();
    pages.push([tree_prev_type, Number(page)]);
    return row(page === "20" && tree_prev_type === "2" ? "42" : page);
  });
  const get = (message_range, max_pages) => getHoppiiItem({ cacheDir, item_id: id, message_range, max_pages },
    { accountIdentity: identity, launchBrowser: async () => client });
  const narrow = assert.rejects(get("3months", 10), { code: "ITEM_LOOKUP_INCOMPLETE" });
  await first.promise;
  const wide = get("6months", 20);
  const limited = assert.rejects(get("6months", 10), { code: "ITEM_LOOKUP_INCOMPLETE" });
  const sameLimit = assert.rejects(get("3months", 20), { code: "ITEM_NOT_FOUND" });
  release.resolve();
  await Promise.all([narrow, limited, sameLimit]);
  assert.equal((await wide).item.item_id, id);
  assert.deepEqual(pages.filter(([type, page]) => type === "2" && page > 10).map(([, page]) => page),
    [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  assert.equal((await get("all", 1)).cache, "hit");
});

test("H4: normalized profiles, independent principals, offline hits and no sharing without identity", async t => {
  const cacheDir = temp(t);
  const normalized = path.join(os.homedir(), "test-profile");
  const profile = "~/other/../test-profile";
  assert.equal(normalizeProfileDir(profile), normalized);
  assert.equal(resolveProfileDir(path.join(cacheDir, "temp", "..", "profile")), path.resolve(cacheDir, "profile"));
  const scope = (profileDir, accountIdentity = identity) => resolveHoppiiCacheScope({ profileDir, accountIdentity });
  assert.equal(scope(profile), scope(normalized));
  assert.notEqual(scope(profile), scope(profile, { ...identity, sessionId: "different" }));
  assert.equal(scope(profile, { username: " " }), null);
  let calls = 0;
  const list = (profileDir, accountIdentity, launchBrowser) =>
    listHoppiiItems({ cacheDir, source: "messages", profileDir }, deps({
      accountIdentity,
      ...(launchBrowser ? { launchBrowser } : {}),
      fetchMessages: async () => listing({ html: row(++calls) }),
    }));
  assert.equal((await list(profile, identity)).items[0].native_id, "1");
  assert.equal((await list(profile, { ...identity, username: "synthetic-B" })).items[0].native_id, "2");
  assert.equal((await list("./other-profile", identity)).items[0].native_id, "3");
  const offline = async () => assert.fail("no launch on a trusted hit");
  assert.equal((await list(normalized, identity, offline)).items[0].native_id, "1");
  const args = { cacheDir, item_id: id, profileDir: profile };
  await getHoppiiItem({ ...args, refresh: true }, deps());
  assert.equal((await getHoppiiItem(args, deps({ launchBrowser: offline }))).cache, "hit");
  const other = await getHoppiiItem({ ...args, refresh: false }, deps({ accountIdentity: { username: "synthetic-B" } }));
  assert.equal(other.cache, "miss");
  const before = fs.readdirSync(cacheDir);
  const unverified = await Promise.all([null, null, {}, () => { throw new Error("unavailable"); }]
    .map(who => list(profile, who)));
  assert.equal(new Set(unverified.map(d => d.items[0].native_id)).size, 4);
  assert.ok(unverified.every(d => d.coverage[0].cache === "skipped"));
  assert.deepEqual(fs.readdirSync(cacheDir), before);
});

test("H4: changing principal during relogin prevents a retry with old user IDs and cross-account cache writes", async t => {
  const cacheDir = temp(t);
  let who = identity;
  let attempts = 0;
  const client = browser(() => {
    attempts++;
    return response("", { status: () => 302 });
  });
  const options = deps({
    accountIdentity: () => who, launchBrowser: async () => client,
    fetchMessageDetail: (b, params) => fetchHoppiiMessageDetail(b, {
      ...params, ensureLogin: async () => { who = { ...identity, username: "synthetic-B" }; },
    }),
  });
  await listHoppiiItems({ cacheDir, source: "messages" }, options);
  await assert.rejects(getHoppiiItem({ cacheDir, item_id: id }, options), err =>
    err.code === "HOPPII_ACCOUNT_CHANGED" && err.details.read_state_may_have_changed);
  assert.equal(attempts, 1);
  assert.equal(fs.readdirSync(cacheDir).filter(n => n.endsWith(".json")).length, 0);
  assert.equal((await listHoppiiItems({ cacheDir, source: "messages" }, options)).coverage[0].cache, "miss");
  who = identity;
  await assert.rejects(listHoppiiItems({ cacheDir, source: "messages" },
    { ...options, fetchMessages: async () => { who = null; return listing(); } }), { code: "HOPPII_ACCOUNT_CHANGED" });
  assert.equal(await findItemInCachedLists(cacheDir, scopeId, lookup), null);
});

test("M4/H5: live read-state matrix with and without relogin, including each untracked folder", async t => {
  const cacheDir = temp(t);
  for (const reloggedIn of [false, true]) {
    for (const [folder, state, expected] of [
      ["inbox", "0", true], ["inbox", "1", false], ["inbox", "", null],
      ["trash_inbox", "0", true], ["sent", "0", false], ["draft", "0", false], ["trash_sent", "0", false],
    ]) {
      const tracked = ["inbox", "trash_inbox"].includes(folder);
      const result = await getHoppiiItem({ cacheDir, item_id: id, message_folder: folder, refresh: true }, deps({
        fetchMessages: async (_, params) => listing({ ...params, state }),
        fetchMessageDetail: async (_, args) => ({ detail: parseMessageDetailHtml(message(), args), reloggedIn }),
      }));
      const change = tracked && reloggedIn ? null : expected;
      assert.equal(result.read_state_changed, change, folder);
      assert.equal(result.read_state_source, tracked ? "live_list" : "not_applicable");
      assert.equal(warning(result, "HOPPII_MARKED_READ"), change === true);
      assert.equal(warning(result, "HOPPII_READ_STATE_MAY_HAVE_CHANGED"), change === null);
      assert.equal(result.item.is_read, tracked ? true : null);
    }
  }
});

test("H5: draft, trash_sent and trash_inbox lists use independent routes and cache updates", async t => {
  const cacheDir = temp(t);
  const events = [];
  const client = browser(form => {
    events.push(form);
    if (form.method.endsWith("Paging")) return "";
    return form.method.endsWith("List") ? row() : message();
  });
  const options = { accountIdentity: identity, launchBrowser: async () => client };
  const list = message_folder => listHoppiiItems({ source: "messages", cacheDir, message_folder }, options);
  await list("inbox");
  for (const [folder, folderId, method] of [
    ["draft", "98", "getSendMessage"], ["trash_sent", "2", "getSendMessage"], ["trash_inbox", "2", "getRecieveMessage"],
  ]) {
    await list(folder);
    assert.equal(events.at(-1).folder_id, folderId);
    const result = await getHoppiiItem({ cacheDir, item_id: id, message_folder: folder }, options);
    assert.equal(events.at(-1).method, method);
    assert.equal(result.read_state_changed, folder === "trash_inbox");
    assert.equal((await list(folder)).items[0].is_read, folder === "trash_inbox" ? true : null);
    assert.equal((await list("inbox")).items[0].is_read, false);
  }
});

test("M3/N8: text, authentication and invalidation failures preserve dispatch facts through close failures", async t => {
  const fail = () => { throw new Error("synthetic failure"); };
  for (const failure of ["text", "headers", "invalidation"]) {
    const cacheDir = temp(t);
    let dispatched = false;
    const afterDispatch = () => { assert.ok(dispatched); fail(); };
    const client = browser(() => response("", failure === "headers"
      ? { headers: afterDispatch }
      : { text: afterDispatch }));
    client.close = () => { throw new Error("close failed"); };
    const options = deps({
      launchBrowser: async () => client,
      fetchMessageDetail: async (b, args) => {
        if (failure === "invalidation") {
          const list = fs.readdirSync(cacheDir).find(n => n.startsWith("list-"));
          fs.chmodSync(path.join(cacheDir, list), 0o644);
        }
        return fetchHoppiiMessageDetail(b, {
          ...args,
          onDispatched(meta) { dispatched = true; args.onDispatched(meta); },
        });
      },
    });
    await listHoppiiItems({ source: "messages", cacheDir }, options);
    await assert.rejects(getHoppiiItem({ cacheDir, item_id: id }, options), err => {
      assert.match(err.message, /synthetic failure/);
      assert.equal(err.details.read_state_may_have_changed, true);
      assert.equal(err.details.warning_code, "HOPPII_READ_STATE_MAY_HAVE_CHANGED");
      if (failure === "invalidation") {
        assert.equal(err.details.cache_invalidation_failed, 1);
        assert.ok(warning(err.details, "HOPPII_LIST_CACHE_INVALIDATION_FAILED"));
      } else {
        assert.equal(fs.readdirSync(cacheDir).some(n => n.startsWith("list-")), false);
      }
      return true;
    });
  }
  const success = await getHoppiiItem({ cacheDir: temp(t), item_id: id },
    deps({ launchBrowser: async () => ({ close: async () => fail() }) }));
  assert.equal(success.ok, true);
  assert.equal(success.read_state_changed, true);
});

test("M5/N2: every coalesced caller receives live read metadata and cache synchronization failures", async t => {
  const cacheDir = temp(t);
  const broken = path.join(cacheDir, "file");
  fs.writeFileSync(broken, "");
  let requests = 0;
  const options = deps({
    fetchMessageDetail: async (_, args) => {
      requests++;
      args.onDispatched();
      return parseMessageDetailHtml(message(), args);
    },
  });
  const results = await Promise.all(Array.from({ length: 4 }, () => getHoppiiItem({ cacheDir: broken, item_id: id }, options)));
  assert.equal(requests, 1);
  for (const result of results) {
    assert.equal(result.read_state_changed, true);
    assert.equal(result.read_state_source, "live_list");
    assert.ok(warning(result, "HOPPII_MARKED_READ"));
    assert.ok(warning(result, "HOPPII_LIST_CACHE_UPDATE_FAILED"));
    assert.ok(warning(result, "HOPPII_CACHE_UNAVAILABLE"));
    assert.deepEqual(result.warnings, results[0].warnings);
  }
});

test("N6: carry cached warnings into detail and retire only resolved unknown-state warnings", async t => {
  const cacheDir = temp(t);
  const options = deps({ fetchMessages: async () => {
    const result = listing({ state: "" });
    result.warnings.push({ code: "HOPPII_PAGINATION_INCOMPLETE", source: "messages" });
    return result;
  } });
  const list = () => listHoppiiItems({ cacheDir, source: "messages" }, options);
  assert.equal((await list()).coverage[0].status, "partial");
  const detail = await getHoppiiItem({ cacheDir, item_id: id }, options);
  assert.equal(detail.read_state_source, "cached_list");
  assert.ok(warning(detail, "HOPPII_PAGINATION_INCOMPLETE"));
  assert.ok(warning(detail, "HOPPII_MESSAGE_READ_STATE_UNKNOWN"));
  const after = await list();
  assert.equal(after.coverage[0].unknown_read_count, 0);
  assert.equal(warning(after, "HOPPII_MESSAGE_READ_STATE_UNKNOWN"), false);
  assert.ok(warning(after, "HOPPII_PAGINATION_INCOMPLETE"));
  await listHoppiiItems({ cacheDir, source: "messages", refresh: true },
    deps({ fetchMessages: async () => listing({ state: "" }) }));
  await markItemReadInCachedLists(cacheDir, scopeId, id, lookup);
  assert.equal((await list()).coverage[0].status, "ok");
});

test("M10: bulletin lookup only borrows prior state and metadata within the requested scope", async t => {
  const cacheDir = temp(t);
  const options = deps({
    fetchBulletin: async (_, { scope }) => ({
      source: "bulletin", scope, ...parseNoticeListHtml(card(), { scope }), pages_fetched: 1, truncated: false,
    }),
    fetchBulletinDetail: async (_, args) => {
      assert.equal(args.listItem, null);
      return parseNoticeDetailHtml(bulletin, args);
    },
  });
  await listHoppiiItems({ cacheDir, source: "bulletin", bulletin_scope: "active" }, options);
  const detail = await getHoppiiItem({ cacheDir, item_id: noticeId, bulletin_scope: "saved" }, options);
  assert.equal(detail.read_state_source, "unknown");
  assert.equal(detail.read_state_changed, null);
  assert.equal(detail.item.scope, "saved");
  const active = await listHoppiiItems({ cacheDir, source: "bulletin", bulletin_scope: "active" }, options);
  assert.equal(active.coverage[0].cache, "hit");
  assert.equal(active.items[0].is_read, false);
});

async function seed(cacheDir, value = listing(), options = {}) {
  const state = await writeHoppiiCache(cacheDir, "list", scopeId, key, value, { ttlMs: 300_000, ...options });
  assert.equal(state, "miss");
  const { file } = await readHoppiiCache(cacheDir, "list", scopeId, key);
  return file;
}

test("M7/L1: require internal/list ID and folder agreement, valid envelopes and real files on every read", async t => {
  const cacheDir = temp(t);
  const file = await seed(cacheDir);
  const original = JSON.parse(fs.readFileSync(file));
  const read = () => readHoppiiCache(cacheDir, "list", scopeId, key, { validate: validateCachedListValue });
  assert.equal((await read()).hit, true);
  assert.ok(await findItemInCachedLists(cacheDir, scopeId, lookup));
  for (const corrupt of [
    (e, i) => { i.item_id = noticeId; },
    (e, i) => { i.source = "bulletin"; },
    (e, i) => { i.folder = "sent"; },
    (e, i) => { i.native_id = "43"; },
    (e, i) => { i._detail_params.msg_idx = "43"; },
    (e, i) => { delete i._detail_params.user_idx; },
    e => { e.fetched_at = "2026-13-40T00:00:00.000Z"; },
    e => { e.fetched_at = "2026-02-30T00:00:00.000Z"; },
    e => { e.fetched_at = "2026"; },
    e => { e.scope_id = "other"; }, e => { e.kind = "detail"; }, e => { e.key_hash = "0".repeat(64); },
  ]) {
    const data = structuredClone(original);
    corrupt(data, data.value.items[0]);
    fs.writeFileSync(file, JSON.stringify(data));
    assert.equal((await read()).hit, false);
    assert.equal(await findItemInCachedLists(cacheDir, scopeId, lookup), null);
  }
  const notices = { source: "bulletin", scope: "active", ...parseNoticeListHtml(card()), pages_fetched: 1, truncated: false };
  assert.ok(validateCachedListValue(notices));
  notices.items[0]._detail_params.notice_idx = "43";
  assert.equal(validateCachedListValue(notices), false);

  fs.writeFileSync(file, JSON.stringify(original));
  const target = file + ".target";
  fs.renameSync(file, target);
  fs.symlinkSync(target, file);
  assert.equal((await read()).hit, false);
  assert.equal(await findItemInCachedLists(cacheDir, scopeId, lookup), null);
  assert.equal((await markItemReadInCachedLists(cacheDir, scopeId, id, lookup)).failed, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(target)), original);
  const dirLink = path.join(temp(t), "link");
  fs.symlinkSync(cacheDir, dirLink, "dir");
  assert.equal(await writeHoppiiCache(dirLink, "list", scopeId, key, listing(), { ttlMs: 1000 }), "unavailable");
});

test("M6: delayed refresh cannot undo local or child-process read transitions or repopulate invalidated lists", async t => {
  for (const mode of ["local", "child", "invalidate", "cold"]) {
    const cacheDir = temp(t);
    if (mode !== "cold") await seed(cacheDir);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const pending = listHoppiiItems({ cacheDir, source: "messages", refresh: true }, deps({
      fetchMessages: async () => { started.resolve(); await release.promise; return listing(); },
    }));
    await started.promise;
    if (mode === "child") {
      const url = new URL("../src/sources/hoppii.mjs", import.meta.url).href;
      const script = `import { markItemReadInCachedLists } from ${JSON.stringify(url)};
        const result = await markItemReadInCachedLists(...JSON.parse(process.argv[1]));
        if (result.updated !== 1 || result.failed) process.exitCode = 1;`;
      await exec(process.execPath, ["--input-type=module", "-e", script, JSON.stringify([cacheDir, scopeId, id, lookup])]);
    } else if (mode === "invalidate") {
      assert.equal((await invalidateCachedLists(cacheDir, scopeId, lookup)).removed, 1);
    } else {
      assert.equal((await markItemReadInCachedLists(cacheDir, scopeId, id, lookup)).failed, 0);
    }
    release.resolve();
    const result = await pending;
    const cached = await findItemInCachedLists(cacheDir, scopeId, lookup);
    if (["invalidate", "cold"].includes(mode)) {
      assert.equal(cached, null);
      assert.equal(result.coverage[0].cache, "skipped");
    } else {
      assert.equal(cached.item.is_read, true);
      assert.equal(result.items[0].is_read, true);
    }
  }
});

test("M6/N7: sweep and invalidation wait for another process and recheck the replaced file under lock", async t => {
  for (const operation of ["sweep", "invalidate"]) {
    const cacheDir = temp(t);
    const now = Date.now();
    const file = await seed(cacheDir, listing(), { now, ttlMs: 1 });
    // The child owns the lock until the parent has actually encountered EEXIST.
    const script = `
      const fs = require("node:fs");
      const file = process.argv[1];
      fs.mkdirSync(file + ".lock");
      process.stdout.write("locked");
      process.stdin.once("data", () => {
        const data = JSON.parse(fs.readFileSync(file));
        data.expires += 300000;
        data.revision++;
        data.value.items[0].is_read = true;
        fs.writeFileSync(file + ".tmp", JSON.stringify(data), { mode: 0o600 });
        fs.renameSync(file + ".tmp", file);
        fs.rmdirSync(file + ".lock");
      });
    `;
    const child = execFile(process.execPath, ["-e", script, file], { timeout: 10_000 });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const exited = new Promise(resolve => child.once("exit", resolve));
    await new Promise((resolve, reject) => {
      child.stdout.once("data", resolve);
      child.once("error", reject);
      child.once("exit", () => reject(new Error("Child exited before taking lock")));
    });
    const mkdir = fsPromises.mkdir;
    let waited = false;
    const hook = t.mock.method(fsPromises, "mkdir", async (...args) => {
      try {
        return await mkdir(...args);
      } catch (err) {
        if (args[0] === file + ".lock" && err.code === "EEXIST" && !waited) {
          waited = true;
          child.stdin.end("release");
        }
        throw err;
      }
    });
    const result = operation === "sweep"
      ? await sweepExpiredHoppiiCache(cacheDir, { now: now + 61_000 })
      : await invalidateCachedLists(cacheDir, scopeId, lookup);
    hook.mock.restore();
    assert.equal(waited, true);
    assert.equal(await exited, 0);
    assert.equal(result.failed, 0);
    assert.equal((await findItemInCachedLists(cacheDir, scopeId, lookup)).item.is_read, true);
  }
});

test("N9/N10: bounded, throttled sweep advances the cursor and deleted keys can be written afresh", async t => {
  const cacheDir = temp(t);
  const now = Date.now();
  for (let k = 0; k < 40; k++) {
    assert.equal(await writeHoppiiCache(cacheDir, "list", scopeId, { ...key, k }, listing(), { ttlMs: 1, now }), "miss");
  }
  assert.equal((await sweepExpiredHoppiiCache(cacheDir, { now: now + 2 })).inspected, 0);
  const count = () => fs.readdirSync(cacheDir).filter(n => n.endsWith(".json")).length;
  assert.equal(count(), 40);
  assert.equal((await sweepExpiredHoppiiCache(cacheDir, { now: now + 60_000 })).inspected, 32);
  assert.equal(count(), 8);
  assert.equal((await sweepExpiredHoppiiCache(cacheDir, { now: now + 120_000 })).inspected, 8);
  assert.equal(count(), 0);
  await seed(cacheDir);
  await invalidateCachedLists(cacheDir, scopeId, lookup);
  await seed(cacheDir);
  assert.equal((await readHoppiiCache(cacheDir, "list", scopeId, key)).revision, 1);
  assert.equal(fs.readdirSync(cacheDir).some(n => n.endsWith(".lock") || n.endsWith(".tmp")), false);
});

test("M12/N3: URL secrets are removed in parsed text, persisted data, displays, warnings and errors", async t => {
  const cacheDir = temp(t);
  const urls = [
    "https://synthetic:leakUser@example.test/p?api_key=leakQuery&view=1",
    "https://idp.hosei.ac.jp/entry?other=leakIdP#leakHash",
    "https://example.test/view?%73ecret=leakEncoded#access_token=leakFragment",
    "https://example.test/?next=https%3A%2F%2Ftest%3AleakNested%40example.test%2Fview",
  ].join(" ");
  const safe = value => assert.doesNotMatch(JSON.stringify(value), /leak[A-Z]/);
  const detail = parseMessageDetailHtml(message(`${urls}<a href="https://example.test/p">${urls}</a>
    <a href="getAttachedData.php?idx=42&no=1">${urls}</a>`), { item_id: id, native_id: "42" });
  safe(detail);
  assert.match(detail.body_text, /view=1/);
  assert.ok(detail.links.length && detail.attachments.length);
  safe(parseNoticeListHtml(card().replace("Preview", urls)));
  safe(parseNoticeDetailHtml(bulletin.replace("Fallback", urls), { item_id: noticeId, native_id: "42" }));
  const data = listing();
  data.items[0].title = urls;
  data.warnings.push({ code: "HOPPII_TEST", message: urls });
  const options = deps({
    fetchMessages: async () => data,
    fetchMessageDetail: async () => ({
      ...detail, body_text: urls, links: [{ url: urls.split(" ")[0], text: urls }], attachments: [{ name: urls }],
    }),
  });
  safe(await listHoppiiItems({ cacheDir, source: "messages" }, options));
  safe(await getHoppiiItem({ cacheDir, item_id: id }, options));
  for (const name of fs.readdirSync(cacheDir)) safe(fs.readFileSync(path.join(cacheDir, name), "utf8"));
  const fail = () => { throw new UniversityFetchError("SYNTHETIC_FAILURE", urls, { nested: [urls] }); };
  for (const call of [
    () => listHoppiiItems({ cacheDir, source: "messages", refresh: true }, deps({ fetchMessages: fail })),
    () => getHoppiiItem({ cacheDir, item_id: id, refresh: true }, deps({ fetchMessageDetail: (_, args) => {
      args.onDispatched();
      fail();
    } })),
  ]) {
    await assert.rejects(call(), err => {
      safe(err.toJSON());
      safe(err.stack);
      return err.code === "SYNTHETIC_FAILURE";
    });
  }
  const { handleMessage } = createMcpHandler({ handlers: { listHoppiiItems: fail } });
  const result = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "list_hoppii_items", arguments: { source: "messages" },
  } });
  assert.equal(result.result.isError, true);
  safe(result);
  await assert.rejects(fetchHoppiiMessages(browser(fail)), err => {
    safe(err.toJSON());
    return err.code === "SYNTHETIC_FAILURE";
  });
});

test("L4: require complete endpoint-specific forms, empty filters, correct folders and saved flags", async () => {
  const forms = [];
  const client = browser((form, url) => {
    forms.push({ url, form });
    return form.method.endsWith("Paging") ? "" : form.method === "getNoticeList" ? card() : row();
  });
  for (const folder of ["inbox", "sent", "draft", "trash_inbox", "trash_sent"]) await fetchHoppiiMessages(client, { folder });
  for (const scope of ["active", "history", "saved"]) await fetchHoppiiBulletin(client, { scope, year: 2026 });
  const reject = (url, form) => assert.throws(() => authorizeRequest(createAudit(), url, "POST",
    new URLSearchParams(form).toString(), { hoppiiRead: "list" }), { code: "SAFETY_VIOLATION" });
  for (const { url, form } of forms) {
    for (const name of Object.keys(form)) {
      const changed = { ...form };
      delete changed[name];
      reject(url, changed);
      if (form[name] === "") reject(url, { ...form, [name]: "1" });
    }
    if (form.method === "getMessagePaging") reject(url, { ...form, user_folder_id: form.type === "0" ? "1" : "0" });
    if (form.method === "getRecieveMessageList") {
      for (const folder_id of ["1", "98"]) reject(url, { ...form, folder_id });
    }
    if (form.method === "getSendMessageList") reject(url, { ...form, folder_id: "0" });
    if (form.list === "3") {
      reject(url, { ...form, save: "0" });
      reject(url, { ...form, m: "other" });
      const { m, save, ...missingBoth } = form;
      reject(url, missingBoth);
    }
  }
});

test("L5: actual CLI exits 0/2/1 and forwards false to the Hoppii layer", async () => {
  // Only substitute data providers. Run the real command, parsing, coverage and exit paths.
  const cli = fileURLToPath(new URL("../bin/university-fetch.mjs", import.meta.url));
  const index = new URL("../src/index.mjs", import.meta.url).href;
  const asModule = src => "data:text/javascript;base64," + Buffer.from(src).toString("base64");
  const adapter = asModule(`
    export * from "${index}";
    import { listHoppiiItems as list } from "${index}";
    export async function listHoppiiItems(args) {
      const provider = async (_, options) => {
        const source = options.folder ? "messages" : "bulletin";
        if (process.env.SYNTHETIC_CASE === "failed" ||
            (source === "bulletin" && process.env.SYNTHETIC_CASE === "partial")) {
          throw new Error("synthetic failure");
        }
        return { source, ...options, items: [], pages_fetched: 1, total_pages: 1, truncated: false, warnings: [] };
      };
      const data = await list(args, {
        accountIdentity: null, launchBrowser: async () => ({ close: async () => {} }),
        fetchMessages: provider, fetchBulletin: provider,
      });
      return { ...data, observedRefresh: args.refresh };
    }`);
  const loader = asModule(`
    export function resolve(name, context, next) {
      if (name === "../src/index.mjs" && context.parentURL.endsWith("/bin/university-fetch.mjs")) {
        return { url: "${adapter}", shortCircuit: true };
      }
      return next(name, context);
    }`);
  const preload = asModule(`import { register } from "node:module"; register("${loader}");`);
  for (const [mode, expected] of [["success", 0], ["partial", 2], ["failed", 1]]) {
    const run = await exec(process.execPath, ["--import", preload, cli, "list-hoppii-items", "--refresh=false"], {
      env: { ...process.env, SYNTHETIC_CASE: mode },
    }).catch(err => err);
    assert.equal(run.code ?? 0, expected);
    const result = JSON.parse(run.stdout);
    if (expected === 1) assert.equal(result.error.code, "ALL_SOURCES_FAILED");
    else assert.equal(result.observedRefresh, false);
  }
});

test("M5/M6: a superseded cold list cannot block a newer refresh even if the cold list finishes first", async t => {
  const cacheDir = temp(t);
  const args = { cacheDir, source: "messages" };
  const fetch = (idx, refresh) => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const result = listHoppiiItems({ ...args, refresh }, deps({
      fetchMessages: async () => { started.resolve(); await release.promise; return listing({ html: row(idx) }); },
    }));
    return { ready: started.promise, finish: () => { release.resolve(); return result; } };
  };
  const cold = fetch(41, false);
  await cold.ready;
  const fresh = fetch(42, true);
  await fresh.ready;
  await cold.finish();
  await fresh.finish();
  const hit = await listHoppiiItems(args, deps({ launchBrowser: async () => assert.fail("expected hit") }));
  assert.equal(hit.items[0].item_id, id);
  assert.equal(hit.coverage[0].cache, "hit");
});

test("M8: item count alone keeps message pagination going and detects a short result", async () => {
  const client = browser(({ page, method }) => method.endsWith("Paging")
    ? (page === "1" ? "総件数：3" : "全1件") : row(page));
  const data = await fetchHoppiiMessages(client, { maxPages: 2 });
  assert.equal(data.total_count, 3);
  assert.equal(data.pages_fetched, 2);
  assert.equal(data.truncated, true);
  assert.ok(warning(data, "HOPPII_PAGINATION_INCOMPLETE"));
});

test("M3/M4: successful retry after an actual redirect reports uncertain read state even for an unread item", async t => {
  let attempts = 0;
  const client = browser(() => ++attempts === 1 ? response("", { status: () => 302 }) : message());
  const options = deps({
    launchBrowser: async () => client,
    fetchMessageDetail: (b, params) => fetchHoppiiMessageDetail(b, { ...params, ensureLogin: async () => {} }),
  });
  const cacheDir = temp(t);
  await listHoppiiItems({ cacheDir, source: "messages" }, options);
  const result = await getHoppiiItem({ cacheDir, item_id: id }, options);
  assert.equal(attempts, 2);
  assert.equal(result.read_state_source, "cached_list");
  assert.equal(result.read_state_changed, null);
  assert.ok(warning(result, "HOPPII_READ_STATE_MAY_HAVE_CHANGED"));
  assert.equal(warning(result, "HOPPII_MARKED_READ"), false);
  const offline = await getHoppiiItem({ cacheDir, item_id: id }, options);
  assert.equal(offline.read_state_changed, false);
  assert.equal(offline.read_state_source, "detail_cache");
  assert.deepEqual(offline.warnings, []);
});

test("H2/F9: VIEW_HISTORY_<seq> matches openWin second arg while rejecting invalid suffixes and bad openWin args", () => {
  const realCard = (noticeIdx, seq, vhSuffix, openWinExpr = `openWin(${noticeIdx} , ${seq})`) => `
    <table class="def_table_info">
      <tr><th class="th_name">Office</th><th class="th_date">2026/04/01</th><th class="th_date">2026/05/01</th></tr>
      <tr>
        <td></td><td></td>
        <td class="td_left">
          <h3><span class="def_color_red" id="VIEW_HISTORY_${vhSuffix}">未読</span><a href="javascript:${openWinExpr};">Notice</a></h3>
          <p class="def_p">Preview <a onclick="openWin(${noticeIdx},${seq});Glayer.show(); return false;" href="javascript:void(0);">More</a></p>
          <a onclick="changeNotice_u008(${noticeIdx},${seq},'save',${seq});return false;" href="javascript:void(0);">Save</a>
        </td>
      </tr>
    </table>`;
  const ok = parseNoticeListHtml(realCard(12345, 1, 1), { scope: "active" });
  assert.equal(ok.items.length, 1);
  assert.equal(ok.items[0].item_id, "hoppii:bulletin:12345");
  assert.equal(ok.items[0].is_read, false);
  assert.deepEqual(ok.warnings, []);

  for (const broken of [
    realCard(12345, 1, 2),
    realCard(12345, 1, "bad"),
    realCard(12345, 1, ""),
    realCard(12345, 1, 1, "openWin(12345, 'bogus')"),
  ]) {
    const parsed = parseNoticeListHtml(broken, { scope: "active" });
    assert.equal(parsed.items.length, 0);
    assert.ok(warning(parsed, "HOPPII_BULLETIN_CARD_PARSE_ERROR"));
  }
});

test("M9/F8: empty Hoppii send-folder hidden inputs require unique valid markers without contradictory values", () => {
  const emptySendHtml = `
    <input type="hidden" name="is_gadget" id="is_gadget" value="0">
    <input type="hidden" name="row" id="row" value="">
    <input type="hidden" name="type" id="type" value="">
    <input type="hidden" name="user_idx" id="user_idx" value="">
    <input type="hidden" name="msg_req_idx" id="msg_req_idx" value="">
    <input type="hidden" name="msg_open_div" id="msg_open_div" value="">
    <input type="hidden" name="category_cd" id="category_cd" value="">
    <input type="hidden" name="msg_get_all" id="msg_get_all" value="">`;
  for (const folder of ["sent", "draft", "trash_sent"]) {
    const parsed = parseMessageListHtml(emptySendHtml, { folder });
    assert.deepEqual(parsed.items, []);
    assert.deepEqual(parsed.warnings, []);
  }
  for (const [folder, html] of [
    ["inbox", emptySendHtml],
    ["sent", `${emptySendHtml}<div>Error</div>`],
    ["sent", `${emptySendHtml}<input type="hidden" name="msg_req_idx" value="99">`],
    ["sent", emptySendHtml.replace('name="is_gadget" id="is_gadget" value="0"', 'name="is_gadget" id="is_gadget" value="2"')],
    ["sent", emptySendHtml.replace('name="row" id="row" value=""', 'name="row" id="row" value="1"')],
  ]) {
    const parsed = parseMessageListHtml(html, { folder });
    assert.ok(warning(parsed, "HOPPII_MESSAGE_LIST_UNRECOGNIZED"));
  }
});

test("F7: parseNoticePaging parses comma-separated total counts and page counts", () => {
  const parsed = parseNoticePaging("総件数：1,200 総ページ数：1,000");
  assert.equal(parsed.totalCount, 1200);
  assert.equal(parsed.totalPages, 1000);
});

test("F2: signed URL parameters and relative nested URLs are redacted at persistence and public boundaries", async t => {
  const cacheDir = temp(t);
  const signedUrl = "https://storage.example/doc.pdf?X-Amz-Signature=amzSigSecret&X-Amz-Credential=amzCredSecret&X-Amz-Security-Token=amzTokSecret&X-Goog-Signature=googSigSecret&X-Goog-Credential=googCredSecret&keep=1";
  const relNested = "https://portal.example/bounce?next=%2Fdownload%3FX-Amz-Signature%3DrelAmzSecret%26keep%3D2&redir=%2F%2Fuser%3Apass%40cdn.example%2Fp%3FX-Goog-Signature%3DprotoRelSecret%23access_token%3DfragSecret";
  const cleanSigned = sanitizeLinkUrl(signedUrl);
  const cleanNested = sanitizeLinkUrl(relNested);
  for (const leak of ["amzSigSecret", "amzCredSecret", "amzTokSecret", "googSigSecret", "googCredSecret", "relAmzSecret", "protoRelSecret", "fragSecret", "user:pass"]) {
    assert.equal(cleanSigned.includes(leak), false);
    assert.equal(cleanNested.includes(leak), false);
  }
  assert.match(cleanSigned, /keep=1/);
  assert.equal(redactText(signedUrl).includes("amzSigSecret"), false);
  assert.equal(redactText(signedUrl).includes("googSigSecret"), false);
  assert.equal(JSON.stringify(publicResult({ "X-Amz-Signature": "amzKeySecret", text: signedUrl })).includes("amzKeySecret"), false);

  const detailHtml = message(`<a href="${signedUrl}">doc</a> ${relNested}`);
  const result = await getHoppiiItem({ cacheDir, item_id: id }, deps({
    fetchMessageDetail: async (_, args) => {
      args.onDispatched();
      return parseMessageDetailHtml(detailHtml, args);
    },
  }));
  const serialized = JSON.stringify(result) + fs.readdirSync(cacheDir).filter(f => f.endsWith(".json"))
    .map(f => fs.readFileSync(path.join(cacheDir, f), "utf8")).join("\n");
  for (const leak of ["amzSigSecret", "amzCredSecret", "amzTokSecret", "googSigSecret", "googCredSecret", "relAmzSecret", "protoRelSecret", "fragSecret", "user:pass"]) {
    assert.equal(serialized.includes(leak), false, `secret leaked: ${leak}`);
  }
});

test("F1/F6: env-independent actual 302 session rotation caches under new session, restarts multipage, and re-resolves detail", async t => {
  const cacheDir = temp(t);
  const getAccountStatus = () => ({ webclass: { configured: true, username: "synthetic-vault-user", backend: "oci_vault" } });

  // 1. Actual HTTP 302 on list -> ensureLogin rotates PHPSESSID -> succeeds, caches under session-2, 2nd call hits cache
  let sessionId = "expired-session-1";
  let listAttempts = 0;
  const makeListBrowser = () => ({
    ...browser(({ method }) => {
      if (method === "getMessagePaging") {
        listAttempts++;
        return listAttempts === 1 ? response("", { status: () => 302 }) : "";
      }
      return row(42);
    }),
    hoppiiSessionId: async () => sessionId,
  });
  const first = await listHoppiiItems({ cacheDir, source: "messages", profileDir: cacheDir }, {
    getAccountStatus,
    launchBrowser: async () => makeListBrowser(),
    fetchMessages: (b, params) => fetchHoppiiMessages(b, {
      ...params,
      ensureLogin: async () => { sessionId = "fresh-session-2"; },
    }),
  });
  assert.equal(first.items.length, 1);
  assert.equal(first.coverage[0].cache, "miss");
  assert.equal(listAttempts, 2);

  const second = await listHoppiiItems({ cacheDir, source: "messages", profileDir: cacheDir }, {
    getAccountStatus,
    launchBrowser: async () => makeListBrowser(),
    fetchMessages: async () => assert.fail("expected cache hit under rotated session-2"),
  });
  assert.equal(second.coverage[0].cache, "hit");

  // 2. Unexpected PHPSESSID change without onRelogin throws HOPPII_ACCOUNT_CHANGED (even when principal is null!)
  await assert.rejects(
    listHoppiiItems({ cacheDir, source: "messages", profileDir: cacheDir, refresh: true }, {
      getAccountStatus: () => ({ webclass: { configured: false, username: null } }),
      launchBrowser: async () => ({
        ...browser(() => ""),
        hoppiiSessionId: async () => sessionId,
      }),
      fetchMessages: async () => {
        sessionId = "unexpected-session-3";
        return listing();
      },
    }),
    { code: "HOPPII_ACCOUNT_CHANGED" }
  );

  // 3. Initially null session becoming non-null without onRelogin throws HOPPII_ACCOUNT_CHANGED
  let nullSession = null;
  await assert.rejects(
    listHoppiiItems({ cacheDir, source: "messages", profileDir: cacheDir }, {
      getAccountStatus,
      launchBrowser: async () => ({ ...browser(() => ""), hoppiiSessionId: async () => nullSession }),
      fetchMessages: async () => {
        nullSession = "appeared-without-relogin";
        return listing();
      },
    }),
    { code: "HOPPII_ACCOUNT_CHANGED" }
  );

  // 4. Multi-page session rotation on page 2 discards page-1 items from old session and restarts cleanly from page 1
  let mpSession = "mp-session-1";
  let page2Hit = false;
  const mpClient = {
    ...browser(({ method, page }) => {
      if (method === "getMessagePaging") {
        if (page === "2" && !page2Hit) {
          page2Hit = true;
          return response("", { status: () => 302 });
        }
        return '<a href="getData(a,b,c,2)">2</a>';
      }
      return mpSession === "mp-session-1" ? row(page === "1" ? 101 : 102) : row(page === "1" ? 201 : 202);
    }),
    hoppiiSessionId: async () => mpSession,
  };
  const mpResult = await listHoppiiItems({ cacheDir, source: "messages", profileDir: cacheDir, refresh: true }, {
    getAccountStatus,
    launchBrowser: async () => mpClient,
    fetchMessages: (b, params) => fetchHoppiiMessages(b, {
      ...params,
      ensureLogin: async () => { mpSession = "mp-session-2"; },
    }),
  });
  assert.deepEqual(mpResult.items.map(i => i.native_id), ["201", "202"]);

  // 5. Detail 302 session rotation never retries with old user_idx, re-resolves list under new session, and leaves old cache untouched
  let detailSession = "detail-session-1";
  let detailFirst = true;
  const sentUserIdxs = [];
  const oldRow = `<table id="table_list"><tr><td></td><td></td><td></td><td></td>
    <td><a onclick="openWin(1,0,9,42,'0',0,0)">Test</a></td><td><input name="move_chk[]" value="42,9,0"></td></tr></table>`;
  const newRow = `<table id="table_list"><tr><td></td><td></td><td></td><td></td>
    <td><a onclick="openWin(1,0,77,42,'0',0,0)">Test</a></td><td><input name="move_chk[]" value="42,77,0"></td></tr></table>`;
  const detailClient = {
    ...browser((form) => {
      if (form.method === "getMessagePaging") return "";
      if (form.method === "getRecieveMessageList") return detailSession === "detail-session-1" ? oldRow : newRow;
      if (form.method === "getRecieveMessage") {
        sentUserIdxs.push(form.user_idx);
        if (detailFirst) {
          detailFirst = false;
          return response("", { status: () => 302 });
        }
        return `<div id="u002_contents"><form name="form_detail">
          <input id="MSG_REQ_IDX" value="42"><input id="SEND_USER_IDX" value="${form.user_idx}">
          <div class="def_block_cnt">Body</div></form></div>`;
      }
      return "";
    }),
    hoppiiSessionId: async () => detailSession,
  };
  // Seed detail-session-1 list cache first
  await listHoppiiItems({ cacheDir, source: "messages", profileDir: cacheDir }, {
    getAccountStatus,
    launchBrowser: async () => detailClient,
    fetchMessages: (b, params) => fetchHoppiiMessages(b, params),
  });
  const detailRes = await getHoppiiItem({ cacheDir, item_id: id, profileDir: cacheDir }, {
    getAccountStatus,
    launchBrowser: async () => detailClient,
    fetchMessages: (b, params) => fetchHoppiiMessages(b, params),
    fetchMessageDetail: (b, params) => fetchHoppiiMessageDetail(b, {
      ...params,
      ensureLogin: async () => { detailSession = "detail-session-2"; },
    }),
  });
  assert.deepEqual(sentUserIdxs, ["9", "77"]);
  assert.equal(detailRes.read_state_changed, null);
  assert.ok(warning(detailRes, "HOPPII_READ_STATE_MAY_HAVE_CHANGED"));
  // Old session's cached list was NOT mutated to is_read: true
  const oldScope = resolveHoppiiCacheScope({ profileDir: cacheDir, sessionId: "detail-session-1", getAccountStatus });
  const oldCached = await findItemInCachedLists(cacheDir, oldScope, lookup);
  assert.equal(oldCached.item.is_read, false);
});

test("F3/F4: rotated session snapshots before retry to prevent stale overwrite, and coalesced joiners verify session", async t => {
  const cacheDir = temp(t);
  const getAccountStatus = () => ({ webclass: { configured: true, username: "synthetic-vault-user", backend: "oci_vault" } });

  // F3: During a 302 retry on new session-2, another read transition on session-2 prevents stale overwrite
  let sess = "f3-session-1";
  const newScope = resolveHoppiiCacheScope({ profileDir: cacheDir, sessionId: "f3-session-2", getAccountStatus });
  const keyF3 = { source: "messages", folder: "inbox", range: "all", max_pages: 10 };
  await writeHoppiiCache(cacheDir, "list", newScope, keyF3, listing({ state: "0" }), { ttlMs: 60_000 });
  let hit302 = false;
  const f3Client = {
    ...browser(async ({ method }) => {
      if (method === "getMessagePaging") {
        if (!hit302) {
          hit302 = true;
          return response("", { status: () => 302 });
        }
        // After onRelogin has already snapshotted f3-session-2, a concurrent read transition marks item 42 read on f3-session-2
        await markItemReadInCachedLists(cacheDir, newScope, id, { source: "messages", folder: "inbox" });
        return "";
      }
      return row(42, "0");
    }),
    hoppiiSessionId: async () => sess,
  };
  const f3Res = await listHoppiiItems({ cacheDir, source: "messages", profileDir: cacheDir }, {
    getAccountStatus,
    launchBrowser: async () => f3Client,
    fetchMessages: (b, params) => fetchHoppiiMessages(b, {
      ...params,
      ensureLogin: async () => { sess = "f3-session-2"; },
    }),
  });
  // Stale unread retry did NOT overwrite the concurrent read transition on f3-session-2!
  assert.equal(f3Res.items[0].is_read, true);
  assert.equal((await readHoppiiCache(cacheDir, "list", newScope, keyF3)).value.items[0].is_read, true);

  // F4: When leader relogs in during coalesced call, joiner does NOT blindly adopt leader's cross-session result
  const leaderStarted = Promise.withResolvers();
  const releaseLeader = Promise.withResolvers();
  let calls = 0;
  let leaderSess = "f4-session-1";
  let joinerSess = "f4-session-1";
  const runF4 = (isLeader) => listHoppiiItems({ cacheDir, source: "messages", profileDir: cacheDir, refresh: true }, {
    getAccountStatus,
    launchBrowser: async () => ({
      ...browser(({ method }) => {
        if (method === "getMessagePaging") return "";
        return row(isLeader ? 501 : 502);
      }),
      hoppiiSessionId: async () => (isLeader ? leaderSess : joinerSess),
    }),
    fetchMessages: async (b, params) => {
      calls++;
      if (isLeader) {
        leaderStarted.resolve();
        await releaseLeader.promise;
        leaderSess = "f4-session-2";
        await params.onRelogin?.();
      }
      return fetchHoppiiMessages(b, params);
    },
  });
  const pLeader = runF4(true);
  await leaderStarted.promise;
  const pJoiner = runF4(false);
  releaseLeader.resolve();
  const [rLeader, rJoiner] = await Promise.all([pLeader, pJoiner]);
  assert.equal(calls, 2);
  assert.equal(rLeader.items[0].native_id, "501");
  assert.equal(rJoiner.items[0].native_id, "502");
});

test("F5: unrelated bulletin read update does not cause concurrent messages refresh to return stale cache", async t => {
  const cacheDir = temp(t);
  await listHoppiiItems({ cacheDir, source: "messages" }, deps({ fetchMessages: async () => listing({ html: row(41) }) }));
  const msgStarted = Promise.withResolvers();
  const releaseMsg = Promise.withResolvers();
  const refreshed = listHoppiiItems({ cacheDir, source: "messages", refresh: true }, deps({
    fetchMessages: async () => {
      msgStarted.resolve();
      await releaseMsg.promise;
      return listing({ html: row(42) });
    },
  }));
  await msgStarted.promise;
  // Unrelated read update on bulletin active scope while messages refresh is in flight
  await markItemReadInCachedLists(cacheDir, scopeId, noticeId, { source: "bulletin", scope: "active" });
  releaseMsg.resolve();
  const result = await refreshed;
  assert.equal(result.coverage[0].cache, "miss");
  assert.equal(result.items[0].native_id, "42");
});

test("R1: source=all restarts cleanly when bulletin relogin rotates session instead of mixing old messages with new bulletin", async t => {
  const cacheDir = temp(t);
  const getAccountStatus = () => ({ webclass: { configured: true, username: "synthetic-vault-user", backend: "oci_vault" } });
  let sess = "all-session-1";
  let bulFirst = true;
  const client = {
    ...browser(({ method }) => {
      if (method === "getMessagePaging") return "";
      if (method === "getRecieveMessageList") return sess === "all-session-1" ? row(101) : row(201);
      if (method === "getNoticeList") {
        if (bulFirst) {
          bulFirst = false;
          return response("", { status: () => 302 });
        }
        return card(301);
      }
      return "";
    }),
    hoppiiSessionId: async () => sess,
  };
  const result = await listHoppiiItems({ cacheDir, source: "all", profileDir: cacheDir }, {
    getAccountStatus,
    launchBrowser: async () => client,
    fetchMessages: (b, params) => fetchHoppiiMessages(b, params),
    fetchBulletin: (b, params) => fetchHoppiiBulletin(b, {
      ...params,
      ensureLogin: async () => { sess = "all-session-2"; },
    }),
  });
  const msgIds = result.items.filter(i => i.source === "messages").map(i => i.native_id);
  const bulIds = result.items.filter(i => i.source === "bulletin").map(i => i.native_id);
  assert.deepEqual(msgIds, ["201"]);
  assert.deepEqual(bulIds, ["301"]);
});

test("R2: camelCase secret keys and mixed relative+absolute nested URLs are redacted even after URL decoding", () => {
  const camelUrl = "https://app.example/cb?clientSecret=sec1&accessToken=tok1&csrfToken=tok2&refreshToken=tok3&idToken=tok4&ok=1";
  const cleanCamel = decodeURIComponent(sanitizeLinkUrl(camelUrl));
  for (const leak of ["sec1", "tok1", "tok2", "tok3", "tok4"]) {
    assert.equal(cleanCamel.includes(leak), false, `camelCase URL leaked: ${leak}`);
  }
  const cleanObj = JSON.stringify(sanitizeHoppiiValue({
    clientSecret: "secObj", accessToken: "tokObj1", csrfToken: "tokObj2", refreshToken: "tokObj3", idToken: "tokObj4",
    category_code: "01", code: "OK",
  }));
  for (const leak of ["secObj", "tokObj1", "tokObj2", "tokObj3", "tokObj4"]) {
    assert.equal(cleanObj.includes(leak), false, `camelCase object leaked: ${leak}`);
  }
  assert.equal(cleanObj.includes('"category_code":"01"'), true);
  assert.equal(cleanObj.includes('"code":"OK"'), true);

  // Relative outer URL containing an absolute inner URL in its query
  const mixed1 = "https://portal.example/go?next=" + encodeURIComponent("//user:pass@rel.example/p?api_key=relApiKey&sig=relSig&to=https://inner.example/x?clientSecret=innerSec");
  const mixed2 = "https://portal.example/go?next=" + encodeURIComponent("/rel/path?api_key=relApiKey2&sig=relSig2&to=https://inner.example/x?accessToken=innerTok");
  for (const raw of [mixed1, mixed2]) {
    const clean = sanitizeLinkUrl(raw);
    const decoded = decodeURIComponent(decodeURIComponent(clean));
    for (const leak of ["user:pass", "relApiKey", "relSig", "innerSec", "relApiKey2", "relSig2", "innerTok"]) {
      assert.equal(clean.includes(leak), false, `encoded leak: ${leak}`);
      assert.equal(decoded.includes(leak), false, `decoded leak: ${leak}`);
    }
  }
  const pub = JSON.stringify(publicResult({ clientSecret: "pubSec", accessToken: "pubTok", text: camelUrl }));
  for (const leak of ["pubSec", "pubTok", "sec1", "tok1", "tok2", "tok3", "tok4"]) {
    assert.equal(pub.includes(leak), false, `publicResult leaked: ${leak}`);
  }
});

test("R3: null-to-null session relogin re-resolves detail user_idx instead of reusing old identifier, and reads auth once per check", async t => {
  const cacheDir = temp(t);
  let statusReads = 0;
  const getAccountStatus = () => {
    statusReads++;
    return { webclass: { configured: true, username: "synthetic-vault-user", backend: "oci_vault" } };
  };
  let phase = 1;
  let detailFirst = true;
  const sentUserIdxs = [];
  const oldRow = `<table id="table_list"><tr><td></td><td></td><td></td><td></td>
    <td><a onclick="openWin(1,0,9,42,'0',0,0)">Test</a></td><td><input name="move_chk[]" value="42,9,0"></td></tr></table>`;
  const newRow = `<table id="table_list"><tr><td></td><td></td><td></td><td></td>
    <td><a onclick="openWin(1,0,88,42,'0',0,0)">Test</a></td><td><input name="move_chk[]" value="42,88,0"></td></tr></table>`;
  const client = {
    ...browser((form) => {
      if (form.method === "getMessagePaging") return "";
      if (form.method === "getRecieveMessageList") return phase === 1 ? oldRow : newRow;
      if (form.method === "getRecieveMessage") {
        sentUserIdxs.push(form.user_idx);
        if (detailFirst) {
          detailFirst = false;
          return response("", { status: () => 302 });
        }
        return `<div id="u002_contents"><form name="form_detail">
          <input id="MSG_REQ_IDX" value="42"><input id="SEND_USER_IDX" value="${form.user_idx}">
          <div class="def_block_cnt">Body</div></form></div>`;
      }
      return "";
    }),
    hoppiiSessionId: async () => null,
  };
  const result = await getHoppiiItem({ cacheDir, item_id: id, profileDir: cacheDir }, {
    getAccountStatus,
    launchBrowser: async () => client,
    fetchMessages: (b, params) => fetchHoppiiMessages(b, params),
    fetchMessageDetail: (b, params) => fetchHoppiiMessageDetail(b, {
      ...params,
      ensureLogin: async () => { phase = 2; },
    }),
  });
  assert.deepEqual(sentUserIdxs, ["9", "88"]);
  assert.equal(result.read_state_changed, null);
  assert.ok(warning(result, "HOPPII_READ_STATE_MAY_HAVE_CHANGED"));

  // Single auth-status read per checkScope (list call with 0 relogins: 1 before + 2 after = 3 reads, NOT 6)
  statusReads = 0;
  await listHoppiiItems({ cacheDir, source: "messages", profileDir: cacheDir }, {
    getAccountStatus,
    launchBrowser: async () => ({ ...browser(({ method }) => method === "getMessagePaging" ? "" : row(42)), hoppiiSessionId: async () => "single-read-sess" }),
    fetchMessages: (b, params) => fetchHoppiiMessages(b, params),
  });
  assert.equal(statusReads, 3);
});

test("R4: same-session relogin on page 2 preserves pre-page-1 snapshot and never rolls back concurrent read update", async t => {
  const cacheDir = temp(t);
  const getAccountStatus = () => ({ webclass: { configured: true, username: "synthetic-vault-user", backend: "oci_vault" } });
  const sameSess = "same-sess-r4";
  const sameScope = resolveHoppiiCacheScope({ profileDir: cacheDir, sessionId: sameSess, getAccountStatus });
  const keyR4 = { source: "messages", folder: "inbox", range: "all", max_pages: 10 };
  await writeHoppiiCache(cacheDir, "list", sameScope, keyR4, listing({ html: row(42, "0") }), { ttlMs: 60_000 });
  let p2Hit = false;
  const client = {
    ...browser(async ({ method, page }) => {
      if (method === "getMessagePaging") {
        if (page === "2" && !p2Hit) {
          p2Hit = true;
          await markItemReadInCachedLists(cacheDir, sameScope, id, { source: "messages", folder: "inbox" });
          return response("", { status: () => 302 });
        }
        return '<a href="getData(a,b,c,2)">2</a>';
      }
      return page === "1" ? row(42, "0") : row(43, "0");
    }),
    hoppiiSessionId: async () => sameSess,
  };
  const res = await listHoppiiItems({ cacheDir, source: "messages", profileDir: cacheDir, refresh: true }, {
    getAccountStatus,
    launchBrowser: async () => client,
    fetchMessages: (b, params) => fetchHoppiiMessages(b, {
      ...params,
      ensureLogin: async () => {},
    }),
  });
  assert.equal(res.items.find(i => i.item_id === id).is_read, true);
  assert.equal((await readHoppiiCache(cacheDir, "list", sameScope, keyR4)).value.items.find(i => i.item_id === id).is_read, true);
});

test("R5: post-dispatch detail re-lookup failure after session rotation preserves read_state_may_have_changed", async t => {
  const cacheDir = temp(t);
  const getAccountStatus = () => ({ webclass: { configured: true, username: "synthetic-vault-user", backend: "oci_vault" } });
  let sess = "r5-session-1";
  let detailFirst = true;
  const client = {
    ...browser((form) => {
      if (form.method === "getMessagePaging") return "";
      if (form.method === "getRecieveMessageList") return sess === "r5-session-1" ? row(42) : row(999);
      if (form.method === "getRecieveMessage") {
        if (detailFirst) {
          detailFirst = false;
          return response("", { status: () => 302 });
        }
        return message();
      }
      return "";
    }),
    hoppiiSessionId: async () => sess,
  };
  await assert.rejects(
    getHoppiiItem({ cacheDir, item_id: id, profileDir: cacheDir }, {
      getAccountStatus,
      launchBrowser: async () => client,
      fetchMessages: (b, params) => fetchHoppiiMessages(b, params),
      fetchMessageDetail: (b, params) => fetchHoppiiMessageDetail(b, {
        ...params,
        ensureLogin: async () => { sess = "r5-session-2"; },
      }),
    }),
    err => err.code === "ITEM_NOT_FOUND" && err.details.read_state_may_have_changed === true &&
      err.details.warning_code === "HOPPII_READ_STATE_MAY_HAVE_CHANGED"
  );
});

test("R6: joiner does not adopt a failure from a leader that re-authenticated or rotated session", async t => {
  const cacheDir = temp(t);
  const getAccountStatus = () => ({ webclass: { configured: true, username: "synthetic-vault-user", backend: "oci_vault" } });
  const leaderStarted = Promise.withResolvers();
  const releaseLeader = Promise.withResolvers();
  let calls = 0;
  let leaderSess = "r6-session-1";
  const joinerSess = "r6-session-1";
  const run = (isLeader) => listHoppiiItems({ cacheDir, source: "messages", profileDir: cacheDir, refresh: true }, {
    getAccountStatus,
    launchBrowser: async () => ({
      ...browser(({ method }) => method === "getMessagePaging" ? "" : row(602)),
      hoppiiSessionId: async () => (isLeader ? leaderSess : joinerSess),
    }),
    fetchMessages: async (b, params) => {
      calls++;
      if (isLeader) {
        leaderStarted.resolve();
        await releaseLeader.promise;
        leaderSess = "r6-session-2";
        await params.onRelogin?.();
        throw new UniversityFetchError("HOPPII_HTTP_ERROR", "Leader failed after relogin.");
      }
      return fetchHoppiiMessages(b, params);
    },
  });
  const pLeader = run(true);
  await leaderStarted.promise;
  const pJoiner = run(false);
  releaseLeader.resolve();
  await assert.rejects(pLeader, { code: "HOPPII_HTTP_ERROR" });
  const joinerResult = await pJoiner;
  assert.equal(calls, 2);
  assert.equal(joinerResult.items[0].native_id, "602");
});

test("R7: same-partition unrelated read update (updated=0) does not force refresh:true to return stale cache", async t => {
  const cacheDir = temp(t);
  await listHoppiiItems({ cacheDir, source: "messages" }, deps({ fetchMessages: async () => listing({ html: row(41) }) }));
  const msgStarted = Promise.withResolvers();
  const releaseMsg = Promise.withResolvers();
  const refreshed = listHoppiiItems({ cacheDir, source: "messages", refresh: true }, deps({
    fetchMessages: async () => {
      msgStarted.resolve();
      await releaseMsg.promise;
      return listing({ html: row(42) });
    },
  }));
  await msgStarted.promise;
  // Unrelated item 999 in the SAME partition (messages/inbox) -> updated: 0
  const syncRes = await markItemReadInCachedLists(cacheDir, scopeId, "hoppii:msg:999", { source: "messages", folder: "inbox" });
  assert.equal(syncRes.updated, 0);
  releaseMsg.resolve();
  const result = await refreshed;
  assert.equal(result.coverage[0].cache, "miss");
  assert.equal(result.items[0].native_id, "42");
});

test("R8: bulletin openWin accepts space before '(' and validates 2nd arg across all openWin calls in the card", () => {
  const spacedOk = parseNoticeListHtml(`
    <table class="def_table_info">
      <tr><th class="th_name">Office</th><th class="th_date">2026/04/01</th><th class="th_date">2026/05/01</th></tr>
      <tr><td></td><td></td><td class="td_left">
        <h3><span id="VIEW_HISTORY_1">未読</span><a href="javascript:openWin (12345 , 1);">Notice</a></h3>
        <p class="def_p">Preview <a onclick="openWin (12345, 1); return false;">More</a></p>
      </td></tr>
    </table>`);
  assert.equal(spacedOk.items.length, 1);
  assert.deepEqual(spacedOk.warnings, []);

  const badSecondCall = parseNoticeListHtml(`
    <table class="def_table_info">
      <tr><th class="th_name">Office</th><th class="th_date">2026/04/01</th><th class="th_date">2026/05/01</th></tr>
      <tr><td></td><td></td><td class="td_left">
        <h3><span id="VIEW_HISTORY_1">未読</span><a href="javascript:openWin(12345, 1);">Notice</a></h3>
        <p class="def_p">Preview <a onclick="openWin(12345, 'bogus'); return false;">More</a></p>
      </td></tr>
    </table>`);
  assert.equal(badSecondCall.items.length, 0);
  assert.ok(warning(badSecondCall, "HOPPII_BULLETIN_CARD_PARSE_ERROR"));
});

test("N1: spaced relative URL paths, mixed URLs, and shared redactText/publicResult sessionId/sig are redacted even after decoding", () => {
  const spacedRel = "https://portal.example/go?next=%2Fmy%20file%3Fsig%3DSYNTHETIC_SIG_1";
  const spacedMixed = "https://portal.example/go?next=" + encodeURIComponent("/my folder/doc.pdf?sig=SYNTHETIC_SIG_2&to=https://inner.example/x?sessionId=INNER_SESS_1");
  const protoSpaced = "https://portal.example/go?next=" + encodeURIComponent("//user:pass@cdn.example/my file?sig=SYNTHETIC_SIG_3#session-id=FRAG_SESS_1");
  for (const raw of [spacedRel, spacedMixed, protoSpaced]) {
    const clean = sanitizeLinkUrl(raw);
    const decoded = decodeURIComponent(decodeURIComponent(clean));
    for (const leak of ["SYNTHETIC_SIG_1", "SYNTHETIC_SIG_2", "SYNTHETIC_SIG_3", "INNER_SESS_1", "FRAG_SESS_1", "user:pass"]) {
      assert.equal(clean.includes(leak), false, `encoded leak: ${leak}`);
      assert.equal(decoded.includes(leak), false, `decoded leak: ${leak}`);
    }
  }
  const sharedText = redactText("sessionId=S1 session_id=S2 session-id=S3 https://a.example/p?sig=S4&design=KEEP_DESIGN");
  for (const leak of ["S1", "S2", "S3", "S4"]) {
    assert.equal(sharedText.includes(leak), false, `redactText leaked: ${leak}`);
  }
  assert.equal(sharedText.includes("KEEP_DESIGN"), true);

  const sharedPub = JSON.stringify(publicResult({
    sessionId: "PUB_S1", session_id: "PUB_S2", "session-id": "PUB_S3", sig: "PUB_S4",
    nested: "sessionId=PUB_S5",
  }));
  for (const leak of ["PUB_S1", "PUB_S2", "PUB_S3", "PUB_S4", "PUB_S5"]) {
    assert.equal(sharedPub.includes(leak), false, `publicResult leaked: ${leak}`);
  }
});

test("N2: failed ensureLogin in source=all never returns stale prior-source results when session mutated or is unverifiable", async t => {
  const cacheDir = temp(t);
  const getAccountStatus = () => ({ webclass: { configured: true, username: "synthetic-vault-user", backend: "oci_vault" } });

  // Case 1: ensureLogin mutates PHPSESSID from S1 -> S2 and then throws before onRelogin runs
  let sess = "n2-session-1";
  const client1 = {
    ...browser(({ method }) => {
      if (method === "getMessagePaging") return "";
      if (method === "getRecieveMessageList") return row(101);
      if (method === "getNoticeList") return response("", { status: () => 302 });
      return "";
    }),
    hoppiiSessionId: async () => sess,
  };
  await assert.rejects(
    listHoppiiItems({ cacheDir, source: "all", profileDir: cacheDir }, {
      getAccountStatus,
      launchBrowser: async () => client1,
      fetchMessages: (b, params) => fetchHoppiiMessages(b, params),
      fetchBulletin: (b, params) => fetchHoppiiBulletin(b, {
        ...params,
        ensureLogin: async () => {
          sess = "n2-session-2";
          throw new UniversityFetchError("SESSION_REQUIRED", "Login failed after session mutation.");
        },
      }),
    }),
    { code: "HOPPII_ACCOUNT_CHANGED" }
  );

  // Case 2: sessionId is null (unverifiable) and ensureLogin fails on bulletin after messages succeeded
  const client2 = {
    ...browser(({ method }) => {
      if (method === "getMessagePaging") return "";
      if (method === "getRecieveMessageList") return row(102);
      if (method === "getNoticeList") return response("", { status: () => 302 });
      return "";
    }),
    hoppiiSessionId: async () => null,
  };
  await assert.rejects(
    listHoppiiItems({ cacheDir, source: "all", profileDir: cacheDir }, {
      getAccountStatus,
      launchBrowser: async () => client2,
      fetchMessages: (b, params) => fetchHoppiiMessages(b, params),
      fetchBulletin: (b, params) => fetchHoppiiBulletin(b, {
        ...params,
        ensureLogin: async () => {
          throw new UniversityFetchError("SESSION_REQUIRED", "Login failed with null session.");
        },
      }),
    }),
    { code: "HOPPII_ACCOUNT_CHANGED" }
  );
});
