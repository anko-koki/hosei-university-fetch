import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  normalizeUrl,
  extractWebClassCourseCode,
  extractMoodleCourseId,
  buildStableItemId,
  assertReadOnlyNavigationUrl,
  SafetyViolationError,
  loadLedger,
  isAlreadyFetched,
  resolveItems,
  fetchItems,
  UniversityFetchError,
} from "../src/index.mjs";
import {
  cleanWebClassCourseName,
  mapWebClassKindHint,
  normalizeWebClassRawItems,
} from "../src/sources/webclass.mjs";
import {
  mapMoodleModnameToKind,
  normalizeMoodleRawItems,
  parseMoodleCourseState,
} from "../src/sources/moodle.mjs";

test("normalizeUrl strips acs_ and sorts remaining query params", () => {
  const a = normalizeUrl(
    "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1011_2_portal_sample/login?acs_=aaaaaaaa&b=2&a=1#top"
  );
  const b = normalizeUrl(
    "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1011_2_portal_sample/login?a=1&acs_=ffffffff&b=2"
  );
  assert.equal(a, "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1011_2_portal_sample/login?a=1&b=2");
  assert.equal(a, b);
});

test("extractWebClassCourseCode extracts Hosei course code from URL", () => {
  assert.equal(
    extractWebClassCourseCode(
      "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1011_2_portal_sample/login?acs_=aaaaaaaa"
    ),
    "C1011"
  );
  assert.equal(
    extractWebClassCourseCode(
      "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1012_2_portal_sample/login"
    ),
    "C1012"
  );
});

test("extractMoodleCourseId extracts numeric id", () => {
  assert.equal(
    extractMoodleCourseId("https://cms.cis.k.hosei.ac.jp/course/view.php?id=1234"),
    "1234"
  );
  assert.equal(extractMoodleCourseId("/course/view.php?id=502&section=2"), "502");
  for (const url of ["https://example.org/course/view.php?id=502", "/mod/assign/view.php?id=502",
    "/course/view.php?id=502&id=99", "/course/view.php?id=502%26section%3D2", "/course/view.php?id=xyz"]) {
    assert.equal(extractMoodleCourseId(url), "");
  }
});

test("buildStableItemId is deterministic across different acs_ tokens", () => {
  const id1 = buildStableItemId({
    source: "webclass",
    courseCode: "C1011",
    normalizedUrl:
      "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=abc&acs_=11111111",
    title: "第10回 講義資料",
    section: "2026-11-26",
    kindHint: "file",
  });
  const id2 = buildStableItemId({
    source: "webclass",
    courseCode: "C1011",
    normalizedUrl:
      "https://lms2025.hosei.ac.jp/webclass/do_contents.php?acs_=99999999&set_contents_id=abc",
    title: "第10回 講義資料",
    section: "2026-11-26",
    kindHint: "file",
  });
  assert.equal(id1, id2);
  assert.match(id1, /^wc:C1011:[0-9a-f]{12}$/);
});

test("assertReadOnlyNavigationUrl allows LMS read pages and blocks mutating paths", () => {
  assert.doesNotThrow(() =>
    assertReadOnlyNavigationUrl("https://hoppii2025.hosei.ac.jp/portal/")
  );
  assert.doesNotThrow(() =>
    assertReadOnlyNavigationUrl("https://lms2025.hosei.ac.jp/webclass/course.php/26_C1011/login")
  );
  assert.doesNotThrow(() =>
    assertReadOnlyNavigationUrl("https://cms.cis.k.hosei.ac.jp/course/view.php?id=100")
  );

  assert.throws(
    () => assertReadOnlyNavigationUrl("https://cms.cis.k.hosei.ac.jp/mod/quiz/startattempt.php?cmid=1"),
    SafetyViolationError
  );
  assert.throws(
    () => assertReadOnlyNavigationUrl("https://cms.cis.k.hosei.ac.jp/mod/forum/post.php?forum=1"),
    SafetyViolationError
  );
  assert.throws(
    () => assertReadOnlyNavigationUrl("https://example.com/"),
    SafetyViolationError
  );
});

test("ledger loads missing file safely and detects fetched items when present", () => {
  const missing = loadLedger("/nonexistent/path/manifest.json");
  assert.equal(missing.exists, false);
  assert.equal(isAlreadyFetched(missing, "wc:C1011:1234567890ab"), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-test-"));
  const manifestPath = path.join(tmpDir, "manifest.json");
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      version: 1,
      entries: {
        "wc:C1011:1234567890ab": { item_id: "wc:C1011:1234567890ab" },
      },
    })
  );
  const loaded = loadLedger(manifestPath);
  assert.equal(loaded.exists, true);
  assert.equal(isAlreadyFetched(loaded, "wc:C1011:1234567890ab"), true);
  assert.equal(isAlreadyFetched(loaded, "wc:C1011:000000000000"), false);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("WebClass and Moodle normalizers preserve warnings for incomplete items", () => {
  assert.equal(
    cleanWebClassCourseName("» 模擬講義入門 (2026-秋学期-水2) 締切が近い課題があります。"),
    "模擬講義入門 (2026-秋学期-水2)"
  );
  assert.equal(mapWebClassKindHint("資料"), "file");
  assert.equal(mapWebClassKindHint("レポート"), "assignment");
  assert.equal(mapMoodleModnameToKind("resource"), "file");
  assert.equal(mapMoodleModnameToKind("label"), "label");

  const wcRes = normalizeWebClassRawItems(
    [
      {
        section: "第1回",
        title: "配布資料",
        href: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?id=1&acs_=aaaa",
        category: "資料",
        availability: "2026/10/01 ~",
      },
      {
        section: "第1回",
        title: "期間外テスト",
        href: "",
        category: "テスト",
        availability: "終了",
      },
    ],
    { courseCode: "C1011", courseName: "模擬数学１", ledger: null }
  );
  assert.equal(wcRes.items.length, 2);
  assert.equal(wcRes.warnings.length, 1);
  assert.equal(wcRes.warnings[0].code, "WEBCLASS_ITEM_MISSING_URL");

  const mdRes = normalizeMoodleRawItems(
    [
      { section: "第1回", modname: "label", title: "見出し", href: "", availability: "" },
      { section: "第1回", modname: "assign", title: "課題1", href: "", availability: "制限あり" },
    ],
    { courseCode: "42", courseName: "模擬実習3", ledger: null }
  );
  assert.equal(mdRes.items.length, 2);
  assert.equal(mdRes.items[0].kind_hint, "label");
  assert.equal(mdRes.warnings.length, 1);
  assert.equal(mdRes.warnings[0].code, "MOODLE_ACTIVITY_MISSING_URL");
});

test("WebClass corrects expired item titles and URLs while keeping their legacy ledger keys", () => {
  const history = {
    title: "利用回数 2",
    href: "https://lms2025.hosei.ac.jp/webclass/course.php/test/contents/123/history",
  };
  const options = { courseCode: "C1023", courseName: "模擬講義入門" };
  const legacyRow = { ...history, section: "第1回", category: "レポート" };
  const legacy = normalizeWebClassRawItems([legacyRow], options).items[0];
  const ledger = { entries: { [legacy.item_id]: { resolved_type: "assignment_info" } } };

  const { items, warnings } = normalizeWebClassRawItems([
    { ...legacyRow, title: "logic-01-id-name.pdf", href: "", legacyHistory: history },
  ], { ...options, ledger });

  assert.equal(items[0].title, "logic-01-id-name.pdf");
  assert.equal(items[0].url, "");
  assert.equal(items[0].item_id, legacy.item_id);
  assert.equal(items[0].already_fetched, true);
  assert.equal(warnings[0].code, "WEBCLASS_ITEM_MISSING_URL");
});

test("Moodle URL-less activities stay unfetched and can be picked up after publication", () => {
  const options = { courseCode: "503", courseName: "模擬調査1" };
  const activity = { section: "第11回", modname: "resource", title: "復習問題11" };
  const listItem = (entry, ledger) => normalizeMoodleRawItems([entry], { ...options, ledger }).items[0];
  const pendingId = listItem(activity).item_id;
  const ledger = { entries: { [pendingId]: { resolved_type: "external_url", artifacts: [] } } };
  assert.equal(listItem(activity, ledger).already_fetched, false);

  ledger.entries[pendingId] = { status: "unavailable" };
  assert.equal(isAlreadyFetched(ledger, pendingId), false);
  assert.equal(listItem(activity, ledger).fetch_status, "unavailable");

  const published = listItem({
    ...activity,
    href: "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=123",
  }, ledger);
  assert.notEqual(published.item_id, pendingId);
  assert.equal(published.already_fetched, false);
  assert.equal(published.fetch_status, undefined);
});

test("Layer 2 and Layer 3 validate required arguments", async () => {
  await assert.rejects(() => resolveItems(), (err) => {
    assert.ok(err instanceof UniversityFetchError);
    assert.equal(err.code, "INVALID_ARGUMENT");
    return true;
  });
  await assert.rejects(() => fetchItems(), (err) => {
    assert.ok(err instanceof UniversityFetchError);
    assert.equal(err.code, "INVALID_ARGUMENT");
    return true;
  });
});

test("parseMoodleCourseState matches DOM normalizer item_ids and hides restricted URLs", () => {
  const state = {
    section: [
      { id: "9001", title: "Unit01:サンプル導入", cmlist: ["9101", "9102"] },
    ],
    cm: [
      {
        id: "9101",
        anchor: "module-9101",
        name: "Unit01-サンプル資料",
        module: "resource",
        url: "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=9101",
        uservisible: true,
        hascmrestrictions: false,
      },
      {
        id: "9102",
        anchor: "module-9102",
        name: "サンプル課題1(sample_task01.txt)　サンプル組",
        module: "assign",
        url: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=9102",
        uservisible: false,
        hascmrestrictions: true,
      },
    ],
  };

  const fromState = parseMoodleCourseState(state, {
    courseCode: "501",
    courseName: "模擬実習3-2026",
    ledger: null,
  });
  const fromDom = normalizeMoodleRawItems(
    [
      {
        section: "Unit01:サンプル導入",
        modname: "resource",
        title: "Unit01-サンプル資料",
        href: "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=9101",
        availability: "",
      },
      {
        section: "Unit01:サンプル導入",
        modname: "assign",
        title: "サンプル課題1(sample_task01.txt) サンプル組",
        href: "",
        availability: "制限あり",
      },
    ],
    {
      courseCode: "501",
      courseName: "模擬実習3-2026",
      ledger: null,
    }
  );

  assert.equal(fromState.items.length, 2);
  assert.equal(fromState.items[0].item_id, fromDom.items[0].item_id);
  assert.equal(fromState.items[1].item_id, fromDom.items[1].item_id);
  assert.equal(fromState.items[1].url, "");
  assert.equal(fromState.items[0].url, "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=9101");
});

test("linked items repeated in different sections have distinct, stable IDs on both LMSs", () => {
  const options = { courseCode: "C1011", courseName: "科目", ledger: { entries: {} } };
  for (const normalize of [normalizeWebClassRawItems, normalizeMoodleRawItems]) {
    const rows = ["1", "2", "1"].map(section => ({
      section, title: "資料", href: "https://example.test/material", category: "資料", modname: "resource",
    }));
    const ids = entries => normalize(entries, options).items.map(item => item.item_id);
    const actual = ids(rows);
    assert.equal(new Set(actual).size, 3);
    assert.equal(actual[0], ids(rows.slice(1))[0]);
    assert.deepEqual(actual, ids(rows));
  }
});
