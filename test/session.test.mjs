import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import { fetchItems } from "../src/layers/fetch.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildDateSectionMap,
  extractSessionNumberFromTitle,
  extractSessionNumberFromSection,
  resolveSessionSubfolder,
  buildResolvedItem,
} from "../src/index.mjs";

const SAMPLE_VALID_PDF = fs.readFileSync(new URL("./fixtures/one-page.pdf", import.meta.url));

test("extractSessionNumberFromTitle parses explicit lecture patterns and ignores cross-course or 00 prefixes", () => {
  assert.equal(extractSessionNumberFromTitle("L09 _講義資料（スライド）"), 9);
  assert.equal(extractSessionNumberFromTitle("Notebooks (L08)"), 8);
  assert.equal(extractSessionNumberFromTitle("課題提出にあたっての補足事項_L07"), 7);
  assert.equal(extractSessionNumberFromTitle("第7回 演習（グラフの基礎概念(2)追加分）"), 7);
  assert.equal(extractSessionNumberFromTitle("第１０回 講義資料"), 10);
  assert.equal(extractSessionNumberFromTitle("9回目授業資料"), 9);
  assert.equal(extractSessionNumberFromTitle("01_資料"), 1);
  assert.equal(extractSessionNumberFromTitle("08_課題"), 8);
  assert.equal(extractSessionNumberFromTitle("02チェックシート"), 2);
  assert.equal(extractSessionNumberFromTitle("10授業の要点"), 10);
  assert.equal(extractSessionNumberFromTitle("01-データの表現と処理"), 1);
  assert.equal(extractSessionNumberFromTitle("講義スライド09"), 9);
  assert.equal(extractSessionNumberFromTitle("講義ノート01"), 1);
  assert.equal(extractSessionNumberFromTitle("復習問題11解答"), 11);
  assert.equal(extractSessionNumberFromTitle("New logic-10-id-name.pdf"), 10);

  // Must NOT match 00 (guidance), cross-course P2-L06, or past exams / reports
  assert.equal(extractSessionNumberFromTitle("00_資料"), null);
  assert.equal(extractSessionNumberFromTitle("00-導入"), null);
  assert.equal(extractSessionNumberFromTitle("(2022年度以前)P2-L06 ファイル操作 資料"), null);
  assert.equal(extractSessionNumberFromTitle("(2023年度以降) P2 L01 ファイル操作"), null);
  assert.equal(extractSessionNumberFromTitle("模擬実習2-Lr4"), null);
  assert.equal(extractSessionNumberFromTitle("令和5年度_期末試験_問題用紙"), null);
  assert.equal(extractSessionNumberFromTitle("レポート課題_1"), null);
  assert.equal(extractSessionNumberFromTitle("TEDTALK資料"), null);
});

test("extractSessionNumberFromSection parses Moodle/WebClass sections and YYYYMMDD date maps", () => {
  assert.equal(extractSessionNumberFromSection("L05:ファイル処理と例外処理"), 5);
  assert.equal(extractSessionNumberFromSection("第9回[11/19]多次元確率変数と線形回帰【オンデマンド】"), 9);
  assert.equal(extractSessionNumberFromSection("第1回 (CS:2026/09/18, DM:2026/09/21)"), 1);
  assert.equal(extractSessionNumberFromSection("第2回授業 9月30日"), 2);
  assert.equal(extractSessionNumberFromSection("5回目授業 10月21日"), 5);
  assert.equal(extractSessionNumberFromSection("01. データの表現と処理"), 1);
  assert.equal(extractSessionNumberFromSection("15. ソフトウェア開発技法"), 15);

  // Non-session sections and 00
  assert.equal(extractSessionNumberFromSection("00. 導入"), null);
  assert.equal(extractSessionNumberFromSection("一般 すべてを折りたたむ すべてを展開する"), null);
  assert.equal(extractSessionNumberFromSection("過去問・模範解答など"), null);
  assert.equal(extractSessionNumberFromSection("お知らせ"), null);
  assert.equal(extractSessionNumberFromSection("ミニインターネットの構成(Linux)"), null);

  // WebClass YYYYMMDD chronological date groups
  const dateMap = buildDateSectionMap([
    { section: "20261001" },
    { section: "20260924" },
    { section: "20261008" },
    { section: "お知らせ" },
  ]);
  assert.equal(extractSessionNumberFromSection("20260924", { dateSectionMap: dateMap }), 1);
  assert.equal(extractSessionNumberFromSection("20261001", { dateSectionMap: dateMap }), 2);
  assert.equal(extractSessionNumberFromSection("20261008", { dateSectionMap: dateMap }), 3);
  assert.equal(extractSessionNumberFromSection("20261015", { sectionSessionNumber: 4 }), 4);
});

test("resolveSessionSubfolder applies priority order, keeps non-session types at root, and falls back safely", () => {
  // Priority 1 (title) beats Priority 2 (WebClass date section) for Linear Algebra checksheets
  assert.deepEqual(
    resolveSessionSubfolder({
      title: "02チェックシート",
      section: "20260924",
      resolved_type: "single_file",
      metadata: { section_session_number: 1 },
    }),
    { session_number: 2, subfolder: "第2回", source: "title" }
  );

  // Cross-course reference in title falls through to Moodle section L05
  assert.deepEqual(
    resolveSessionSubfolder({
      title: "(2022年度以前)P2-L06 ファイル操作 資料",
      section: "L05:ファイル処理と例外処理",
      resolved_type: "single_file",
    }),
    { session_number: 5, subfolder: "第5回", source: "section" }
  );

  // WebClass TEDTALK資料 (no number in title) uses section 第2回授業 9月30日
  assert.deepEqual(
    resolveSessionSubfolder({
      title: "TEDTALK資料",
      section: "第2回授業 9月30日",
      resolved_type: "multi_file",
    }),
    { session_number: 2, subfolder: "第2回", source: "section" }
  );

  // Non-session resolved types stay at course root even if section/title has a session number
  for (const rt of ["assignment_info", "forum_info", "quiz_info"]) {
    assert.deepEqual(
      resolveSessionSubfolder({
        title: "L08課題(ABクラス)",
        section: "L08: Jupyter Notebook",
        resolved_type: rt,
      }),
      { session_number: null, subfolder: null, source: "non_session_type" }
    );
  }

  // Fallback to course root when session cannot be determined
  assert.deepEqual(
    resolveSessionSubfolder({
      title: "ノードの構成",
      section: "ミニインターネットの構成(Linux)",
      resolved_type: "single_file",
    }),
    { session_number: null, subfolder: null, source: "none" }
  );
});

test("fetchItems saves session materials into <course>/第◯回/ and non-session/unknown items into <course>/", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-session-fetch-"));
  const manifestPath = path.join(tmpDir, "manifest.json");
  const destRoot = path.join(tmpDir, "resume");
  fs.mkdirSync(destRoot, { recursive: true });

  const mockDownloader = async (url) => ({
    buffer: SAMPLE_VALID_PDF,
    contentType: "application/pdf",
    finalUrl: url,
  });

  const resolved = [
    buildResolvedItem({
      item_id: "md:503:slide09",
      source: "moodle",
      course_code: "503",
      course_name: "模擬調査1(教員乙)-2026",
      section: "第9回[11/19]多次元確率変数と線形回帰【オンデマンド】",
      title: "講義スライド09",
      resolved_type: "single_file",
      artifacts: [
        {
          name: "模擬調査１_09.pdf",
          url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/1/stat09.pdf",
          mime_hint: "application/pdf",
        },
      ],
    }),
    buildResolvedItem({
      item_id: "md:503:assign09",
      source: "moodle",
      course_code: "503",
      course_name: "模擬調査1(教員乙)-2026",
      section: "第9回[11/19]多次元確率変数と線形回帰【オンデマンド】",
      title: "課題09",
      resolved_type: "assignment_info",
      artifacts: [
        {
          name: "課題09_assignment_info.md",
          url: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=999",
          mime_hint: "text/markdown",
          inline_content: "# 課題09\n",
        },
      ],
    }),
    buildResolvedItem({
      item_id: "md:506:router1",
      source: "moodle",
      course_code: "506",
      course_name: "模擬共同制作(教員甲)-2026",
      section: "ミニインターネットの構成(Linux)",
      title: "ノードの構成",
      resolved_type: "single_file",
      artifacts: [
        {
          name: "Linux-router-1.pdf",
          url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/2/Linux-router-1.pdf",
          mime_hint: "application/pdf",
        },
      ],
    }),
  ];

  const res = await fetchItems({
    resolvedItems: resolved,
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot,
    actor: "test-suite",
    downloader: mockDownloader,
  });

  assert.equal(res.summary.success, 3);
  const byId = Object.fromEntries(res.results.map((r) => [r.item_id, r]));

  assert.equal(
    byId["md:503:slide09"].artifacts[0].path,
    path.join(destRoot, "模擬調査1", "第9回", "模擬調査１_09.pdf")
  );
  assert.equal(
    byId["md:503:assign09"].artifacts[0].path,
    path.join(destRoot, "模擬調査1", "課題09_assignment_info.md")
  );
  assert.equal(
    byId["md:506:router1"].artifacts[0].path,
    path.join(destRoot, "教員甲模擬共同制作", "Linux-router-1.pdf")
  );

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
