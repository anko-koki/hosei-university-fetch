import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  auditedRequest,
  authorizeRequest,
  createAudit,
  isAlwaysForbiddenUrl,
} from "../src/core/safety.mjs";
import {
  buildHoppiiItemId,
  parseHoppiiItemId,
  parseMessagePaging,
  parseMessageListHtml,
  parseMessageDetailHtml,
  parseNoticePaging,
  parseNoticeListHtml,
  parseNoticeDetailHtml,
  looksLikeLoginPage,
  sanitizeLinkUrl,
  resolveHoppiiCacheScope,
  markItemReadInCachedLists,
  fetchHoppiiMessages,
  fetchHoppiiBulletin,
  fetchHoppiiMessageDetail,
  fetchHoppiiBulletinDetail,
  toPublicHoppiiItem,
} from "../src/sources/hoppii.mjs";
import { listHoppiiItems, getHoppiiItem } from "../src/layers/hoppii.mjs";
import { createMcpHandler, MCP_TOOLS } from "../src/mcp/server.mjs";
import { SafetyViolationError, SessionRequiredError, UniversityFetchError } from "../src/core/schema.mjs";

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL("../bin/university-fetch.mjs", import.meta.url));

// --- Anonymized synthetic fixtures (zero personal or live student data) ---

const SYNTHETIC_MESSAGE_LIST_PAGE1 = `
<table id="table_list" class="def_table_msg">
  <tr>
    <th class="th_nobg th_icn"></th>
    <th class="th_nobg"></th>
    <th class="th_width1">緊急</th>
    <th class="th_width1">締切</th>
    <th class="th_title">件名</th>
    <th class="th_cate">発信者所属</th>
    <th class="th_name">発信者</th>
    <th class="th_width1">送信日</th>
    <th class="th_width1">開封日</th>
    <th class="th_width1">添付</th>
    <th class="th_width1">操作</th>
  </tr>
  <tr>
    <td class="kimura2def_bg_gray_icn"></td>
    <td class="td_nowrap">
      <img src="../common/img/user1.gif" alt="学生">
      <img id="icn_open0" src="../common/img/mail_cls_icn.gif" alt="未開封">
    </td>
    <td><img src="../common/img/msg_high_icn.gif" alt="緊急"></td>
    <td>2026/12/30</td>
    <td class="td_left">
      <a href="javascript:void(0);" onclick="openWin(' 0 ', ' 0 ', ' 9000000000001 ', ' 500001 ', ' 0 ', ' 12 ', ' 0 ');Glayer.show(); return false;">
        Sample Course Notice Alpha
      </a>
    </td>
    <td class="td_left">Sample Department A</td>
    <td class="td_left">Instructor Example</td>
    <td class="td_date">2026/12/24</td>
    <td id="td_open0" class="td_date">-</td>
    <td><img src="/portal/common/img/clip_icn.gif" alt="添付"></td>
    <td><input type="checkbox" name="move_chk[]" value="500001,9000000000001,0"></td>
  </tr>
  <tr>
    <td class="kimura2def_bg_gray_icn"></td>
    <td class="td_nowrap">
      <img src="../common/img/user1.gif" alt="学生">
      <img id="icn_open1" src="../common/img/mail_opn_icn.gif" alt="開封済み">
    </td>
    <td></td>
    <td>-</td>
    <td class="td_left">
      <a href="javascript:void(0);" onclick="openWin(1, 0, 9000000000001, 500002, 1, 0, 0);Glayer.show(); return false;">
        Sample System Receipt Beta
      </a>
    </td>
    <td class="td_left">Portal System</td>
    <td class="td_left">System Bot</td>
    <td class="td_date">2026/12/20</td>
    <td id="td_open1" class="td_date">2026/12/21</td>
    <td>-</td>
    <td><input type="checkbox" name="move_chk[]" value="500002,9000000000001,1"></td>
  </tr>
  <tr>
    <td class="kimura2def_bg_gray_icn"></td>
    <td></td><td></td><td></td>
    <td class="td_left"><a href="javascript:void(0);" onclick="broken()">Malformed Row</a></td>
    <td>Dept</td><td>Sender</td><td>2026/12/19</td><td>-</td><td>-</td><td></td>
  </tr>
</table>`;

const SYNTHETIC_SENT_MESSAGE_LIST = `
<table id="table_list" class="def_table_msg">
  <tr>
    <th></th><th></th><th>緊急</th><th>締切</th><th>件名</th><th>宛先</th><th>送信日</th><th>添付</th><th>操作</th>
  </tr>
  <tr>
    <td></td><td></td><td></td><td>-</td>
    <td class="td_left">
      <a href="javascript:void(0);" onclick="openWin(0, 1, 9000000000001, 500001, 0, 0, 0); return false;">
        Sent Copy Sharing Same ID
      </a>
    </td>
    <td class="td_left">Recipient Example</td>
    <td class="td_date">2026/12/25</td>
    <td>-</td>
    <td><input type="checkbox" name="move_chk[]" value="500001,9000000000001,0"></td>
  </tr>
</table>`;

const SYNTHETIC_MESSAGE_DETAIL = `
<div id="u002_contents">
  <form id="form_detail" name="form_detail" action="./messageDialogDetail.php" method="post">
    <h2 class="def_block_h2 def_bg_color">
      <span>Sample Course Notice Alpha</span>
      <span class="def_display_block def_margin_tb_02 def_date">
        [発信者]
        <span>Sample Department A Instructor Example</span>
        2026/12/24 09:15:30
      </span>
      <div id="atesaki">
        <span class="def_display_block">[宛先指定] Example Recipient Group</span>
      </div>
    </h2>
    <div class="def_block_info">
      重要度：高 |
      <strong class="def_clip_icn">添付ファイル：</strong>
      <strong>handout-sample.pdf</strong>
      <input id="attach_file1" type="button" value="保存" onclick="location.href='getAttachedData.php?idx=500001&no=1'">
    </div>
    <div class="def_block_cnt def_margin_tb_1">
      <p class="def_margin_b_1">
        Line one of synthetic notice.<br><br>
        Reference link: <a href="https://user:topsecret@example.edu/sample?token=tok123&view=1">Course Guide</a><br>
        Mention of https://idp.hosei.ac.jp/openam/ and /portal/login/login.php in prose.<br>
        <a href="getAttachedData.php?idx=500001&no=1">handout-sample.pdf</a>
      </p>
      <p class="def_margin_b_1">Second paragraph must not be dropped.</p>
    </div>
    <input type="hidden" id="MSG_REQ_IDX" value="500001">
    <input type="hidden" id="MES_REQ_IDX" value="500001">
    <input type="hidden" id="SEND_USER_IDX" value="9000000000001">
    <input type="hidden" id="SUBJECT" value="Sample Course Notice Alpha">
    <input type="hidden" id="RECV_NAME" value="Instructor Example">
    <input type="hidden" id="MESSAGE" value="Fallback hidden text">
    <input type="hidden" id="WORK_MEMO" value="Synthetic memo">
    <input type="hidden" id="CATEGORY_CD" value="12">
    <input type="hidden" id="ATTACH_FILE_NAME1" value="handout-sample.pdf">
    <input type="hidden" id="ATTACH_FILE_NAME2" value="appendix-sample.txt">
  </form>
</div>`;

const SYNTHETIC_BULLETIN_LIST = `
<table class="def_table_info">
  <tbody>
    <tr>
      <th class="th_nobg"><span class="def_urgent_icn"></span></th>
      <th class="th_nobg"></th>
      <th class="th_name">Academic Affairs Office</th>
      <th class="th_width1 th_date"><strong class="def_padding_r_05">開始日</strong>2026.12.24 13:44:00</th>
      <th class="th_width1 th_date"><strong class="def_padding_r_05">終了日</strong>2027.02.07 23:59:00</th>
      <th></th>
    </tr>
    <tr style="background-color: bisque;">
      <td class="td_top"><img src="../common/img/msg_high_icn.gif" alt=""></td>
      <td class="td_top"><img src="/portal/common/img/clip_icn.gif" alt="添付"></td>
      <td class="td_left" colspan="4">
        <h3>
          <span id="VIEW_HISTORY_70001" class="def_color_red">[未読]</span>
          <a href="javascript:openWin( 70001 , 1);">Synthetic Urgent Bulletin</a>
          (学部・大学院等のお知らせ)
        </h3>
        <p class="def_p" style="height:26px; overflow:hidden;">
          Preview first line.<br>Preview second line.
          <a href="javascript:void(0);" onclick="openWin(70001,1);Glayer.show(); return false;">続きはこちら</a>
        </p>
        <p style="float:left;">・・・続く</p>
        <p><a href="javascript:void(0);" onclick="changeNotice_u008(70001,1,'save',1);return false;">一時保存</a></p>
      </td>
    </tr>
  </tbody>
</table>
<table class="def_table_info">
  <tbody>
    <tr style="background-color: beige;">
      <th class="th_nobg"></th>
      <th class="th_nobg"></th>
      <th class="th_name">Student Support Office</th>
      <th class="th_width1 th_date"><strong>開始日</strong>2026.10.01 10:00:00</th>
      <th class="th_width1 th_date"><strong>終了日</strong>2027.03.31 23:59:00</th>
      <th></th>
    </tr>
    <tr style="background-color: beige;">
      <td class="td_top"><img src="../common/img/msg_low_icn.gif" alt=""></td>
      <td class="td_top"></td>
      <td class="td_left" colspan="4">
        <h3>
          <a href="javascript:openWin( 70002 , 2);">Synthetic Already Read Bulletin</a>
          (各種システムのお知らせ)
        </h3>
        <p class="def_p" style="height:26px; overflow:hidden;">Short notice text.</p>
        <p style="float:left;"></p>
        <p><a href="javascript:void(0);" onclick="changeNotice_u008(70002,2,'save',1);return false;">一時保存</a></p>
      </td>
    </tr>
  </tbody>
</table>`;

const SYNTHETIC_BULLETIN_DETAIL = `
<div id="u008_contents">
  <form name="form_detail" action="">
    <h2 id="src1_subject" class="def_block_h2 def_bg_color">
      Synthetic Already Read Bulletin
      <span class="def_display_block def_margin_tb_02 def_date">
        開始日:2026.10.01 10:00:00 終了日:2027.03.31 23:59:00 Student Support Office<br>
      </span>
    </h2>
    <div class="def_block_info">
      <span class="def_urgent_icn"></span>
      重要度：<img src="../common/img/msg_low_icn.gif" alt="">
      <strong class="def_clip_icn">添付ファイル：</strong>
      <strong>schedule-sample.pdf</strong>
      <input id="attach_file1" type="button" value="保存" onclick="location.href='getAttachedData.php?idx=70002&no=1'">
    </div>
    <div class="def_block_cnt def_margin_tb_1">
      <p id="src1_body" class="def_margin_b_1">
        Full synthetic bulletin body.<br><br>
        Portal reference: <a href="https://example.edu/bulletin-info?sesskey=abc123&page=2" target="_blank">Info Page</a><br>
        <a href="getAttachedData.php?idx=70002&no=1">schedule-sample.pdf</a>
      </p>
    </div>
    <input type="button" value="一時保存" onclick="changeNotice_u008(70002,1,'save',4);return false;">
    <input type="hidden" id="src1" value="Full synthetic bulletin body.">
    <input type="hidden" id="src2" value="Previous revision text.">
    <input type="hidden" id="SCHEDULER_SUBJECT" value="Synthetic Already Read Bulletin">
    <input type="hidden" id="SCHEDULER_BODY" value="Full synthetic bulletin body.">
  </form>
</div>`;

test("Hoppii item_id helpers build/parse stable numeric IDs and reject non-string or malformed inputs (L4)", () => {
  assert.equal(buildHoppiiItemId("messages", "500001"), "hoppii:msg:500001");
  assert.equal(buildHoppiiItemId("bulletin", 70001), "hoppii:bulletin:70001");
  assert.deepEqual(parseHoppiiItemId("hoppii:msg:500001"), { source: "messages", native_id: "500001" });
  assert.deepEqual(parseHoppiiItemId("hoppii:bulletin:70001"), { source: "bulletin", native_id: "70001" });
  assert.equal(parseHoppiiItemId("hoppii:msg:abc"), null);
  assert.equal(parseHoppiiItemId(["hoppii:msg:500001"]), null);
  assert.equal(parseHoppiiItemId({ toString: () => "hoppii:msg:500001" }), null);
  assert.throws(() => buildHoppiiItemId("messages", "../1"), /Invalid Hoppii native ID/);
  assert.throws(() => buildHoppiiItemId("messages", ["500001"]), /Invalid Hoppii native ID/);
});

test("parseMessageListHtml handles quoted args, read-state contradiction/missing (H1), sent recipients (L3), and empty vs unrecognized HTML (M9)", () => {
  const { items, warnings } = parseMessageListHtml(SYNTHETIC_MESSAGE_LIST_PAGE1, { folder: "inbox", range: "3months", maxPages: 15 });
  assert.equal(items.length, 2);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "HOPPII_MESSAGE_ROW_PARSE_ERROR");

  const unread = items[0];
  assert.equal(unread.item_id, "hoppii:msg:500001");
  assert.equal(unread.is_read, false);
  assert.equal(unread.urgent, true);
  assert.equal(unread.deadline, "2026-12-30");
  assert.equal(unread.sent_date, "2026-12-24");
  assert.equal(unread.opened_date, null);
  assert.equal(unread.category_code, "12");
  assert.equal(unread.category, "授業担当教員のお知らせ");
  assert.equal(unread.has_attachment, true);
  assert.deepEqual(unread.detail_args, { item_id: "hoppii:msg:500001", message_range: "3months", max_pages: 15 });
  assert.equal(unread._detail_params.user_idx, "9000000000001");
  assert.equal("_detail_params" in toPublicHoppiiItem(unread), false);

  // H1: contradictory signals (openDiv=0 + openedDate present) and missing signals -> is_read: null + warning
  const edgeRowsHtml = `
    <table id="table_list">
      <tr><th></th><th></th><th>緊急</th><th>締切</th><th>件名</th><th>発信者所属</th><th>発信者</th><th>送信日</th><th>開封日</th><th>添付</th><th>操作</th></tr>
      <tr>
        <td></td><td><img id="icn_open0" src="../common/img/mail_cls_icn.gif" alt="未開封"></td>
        <td></td><td>-</td>
        <td><a onclick="openWin(0,0,9000000000001,500010,0,0,0)">Contradictory Row</a></td>
        <td>Dept</td><td>Sender</td><td>2026/12/24</td><td>2026/12/25</td><td>-</td><td></td>
      </tr>
      <tr>
        <td></td><td></td><td></td><td>-</td>
        <td><a onclick="openWin(1,0,9000000000001,500011,'',0,0)">Missing Status Row</a></td>
        <td>Dept</td><td>Sender</td><td>2026/12/24</td><td>-</td><td>-</td><td></td>
      </tr>
    </table>`;
  const edge = parseMessageListHtml(edgeRowsHtml, { folder: "inbox" });
  assert.equal(edge.items.length, 2);
  assert.equal(edge.items[0].is_read, null);
  assert.equal(edge.items[1].is_read, null);
  assert.equal(edge.warnings.filter((w) => w.code === "HOPPII_MESSAGE_READ_STATE_UNKNOWN").length, 2);

  // L3: sent folder puts 宛先 into recipients, not sender, and keeps is_read: null
  const sent = parseMessageListHtml(SYNTHETIC_SENT_MESSAGE_LIST, { folder: "sent" });
  assert.equal(sent.items.length, 1);
  assert.equal(sent.items[0].sender, null);
  assert.equal(sent.items[0].recipients, "Recipient Example");
  assert.equal(sent.items[0].is_read, null);
  assert.equal(sent.warnings.length, 0);

  // M9: empty HTTP 200 and "10件" without #table_list are unrecognized; explicit "メッセージはありません" or "0件" is valid empty
  assert.equal(parseMessageListHtml("").warnings[0]?.code, "HOPPII_MESSAGE_LIST_UNRECOGNIZED");
  assert.equal(parseMessageListHtml("<div>10件</div>").warnings[0]?.code, "HOPPII_MESSAGE_LIST_UNRECOGNIZED");
  assert.equal(parseMessageListHtml("<div>メッセージはありません</div>").warnings.length, 0);
  assert.equal(parseMessageListHtml("<div>合計 0件</div>").warnings.length, 0);
});

test("parseMessageDetailHtml verifies IDs (M2), extracts multi-paragraph bodies, redacts links (M12), and handles empty-string fallbacks (L3)", () => {
  const detail = parseMessageDetailHtml(SYNTHETIC_MESSAGE_DETAIL, {
    item_id: "hoppii:msg:500001",
    native_id: "500001",
    folder: "inbox",
    expectedUserIdx: "9000000000001",
    listItem: { sender: "", sender_affiliation: "", sent_date: "2026-12-24" },
  });
  assert.equal(detail.title, "Sample Course Notice Alpha");
  assert.equal(detail.sender, "Instructor Example"); // L3: "" did not block fallback
  assert.equal(detail.sent_at, "2026-12-24T09:15:30+09:00");
  assert.equal(detail.recipients, "Example Recipient Group");
  assert.equal(detail.priority, "high");
  assert.equal(detail.work_memo, "Synthetic memo");
  assert.match(detail.body_text, /Line one of synthetic notice\./);
  assert.match(detail.body_text, /Second paragraph must not be dropped\./);
  assert.equal(detail.attachments.length, 2);
  // M12: credentials and secret query tokens redacted before persistence
  assert.deepEqual(detail.links, [
    { text: "Course Guide", url: "https://example.edu/sample?token=[REDACTED]&view=1" },
  ]);
  assert.equal(detail.links[0].url.includes("topsecret"), false);
  assert.equal(detail.links[0].url.includes("tok123"), false);

  // M2: ID mismatch and user_idx mismatch reject
  assert.throws(
    () =>
      parseMessageDetailHtml(SYNTHETIC_MESSAGE_DETAIL, {
        item_id: "hoppii:msg:999999",
        native_id: "999999",
        folder: "inbox",
      }),
    (err) => err.code === "HOPPII_DETAIL_MISMATCH"
  );
  assert.throws(
    () =>
      parseMessageDetailHtml(SYNTHETIC_MESSAGE_DETAIL, {
        item_id: "hoppii:msg:500001",
        native_id: "500001",
        folder: "inbox",
        expectedUserIdx: "9000000000099",
      }),
    (err) => err.code === "HOPPII_DETAIL_MISMATCH"
  );
  // M2: missing form or body container rejects
  assert.throws(
    () => parseMessageDetailHtml('<div id="u002_contents"></div>', { item_id: "hoppii:msg:1", native_id: "1" }),
    (err) => err.code === "HOPPII_DETAIL_PARSE_ERROR"
  );
});

test("parseNoticeListHtml and parseNoticeDetailHtml reject missing/conflicting card structure (H2), verify detail IDs (M2), and sanitize links (M12)", () => {
  const { items, warnings } = parseNoticeListHtml(SYNTHETIC_BULLETIN_LIST, { scope: "active" });
  assert.equal(warnings.length, 0);
  assert.equal(items.length, 2);
  assert.equal(items[0].is_read, false);
  assert.equal(items[1].is_read, true);

  // H2: broken card missing h3/td.td_left or with conflicting IDs is NOT misclassified as is_read: true
  const brokenCardsHtml = `
    <table class="def_table_info">
      <tr><th>header</th></tr>
      <tr><td><a onclick="changeNotice_u008(70088,1,'save',1)">Missing H3</a></td></tr>
    </table>
    <table class="def_table_info">
      <tr><th class="th_name">Office</th><th class="th_date">開始日 2026.12.24 10:00:00</th><th class="th_date">終了日 2027.01.01 00:00:00</th></tr>
      <tr>
        <td></td><td></td>
        <td class="td_left">
          <h3><a href="javascript:openWin(70091,1);">Conflict Card</a></h3>
          <p><a onclick="changeNotice_u008(70092,1,'save',1)">一時保存</a></p>
        </td>
      </tr>
    </table>`;
  const broken = parseNoticeListHtml(brokenCardsHtml);
  assert.equal(broken.items.length, 0);
  assert.equal(broken.warnings.filter((w) => w.code === "HOPPII_BULLETIN_CARD_PARSE_ERROR").length, 2);

  // M9: empty HTTP 200 and "100件" without cards are unrecognized; Hoppii's NOTICE_IDX empty marker and explicit 0-item text are valid empty
  assert.equal(parseNoticeListHtml("").warnings[0]?.code, "HOPPII_BULLETIN_LIST_UNRECOGNIZED");
  assert.equal(parseNoticeListHtml("<div>100件</div>").warnings[0]?.code, "HOPPII_BULLETIN_LIST_UNRECOGNIZED");
  assert.equal(parseNoticeListHtml("<div>お知らせはありません</div>").warnings.length, 0);
  assert.equal(parseNoticeListHtml('<input type="hidden" name="NOTICE_IDX" id="NOTICE_IDX" value="">', { scope: "saved" }).warnings.length, 0);

  // Detail parsing + link sanitization + ID verification
  const detail = parseNoticeDetailHtml(SYNTHETIC_BULLETIN_DETAIL, {
    item_id: "hoppii:bulletin:70002",
    native_id: "70002",
    scope: "active",
    listItem: items[1],
  });
  assert.equal(detail.has_revision, true);
  assert.equal(detail.attachments.length, 1);
  assert.deepEqual(detail.links, [
    { text: "Info Page", url: "https://example.edu/bulletin-info?sesskey=[REDACTED]&page=2" },
  ]);
  assert.throws(
    () =>
      parseNoticeDetailHtml(SYNTHETIC_BULLETIN_DETAIL, {
        item_id: "hoppii:bulletin:70999",
        native_id: "70999",
        scope: "active",
      }),
    (err) => err.code === "HOPPII_DETAIL_MISMATCH"
  );
  assert.throws(
    () =>
      parseNoticeDetailHtml('<div id="u008_contents"><h2 id="src1_subject">Empty</h2><p id="src1_body"></p></div>', {
        item_id: "hoppii:bulletin:70002",
        native_id: "70002",
      }),
    (err) => err.code === "HOPPII_DETAIL_PARSE_ERROR"
  );
});

test("looksLikeLoginPage ignores IdP/Shibboleth mentions in real content and detects actual login pages (M11)", () => {
  assert.equal(looksLikeLoginPage(SYNTHETIC_MESSAGE_DETAIL), false);
  assert.equal(looksLikeLoginPage(SYNTHETIC_BULLETIN_LIST), false);
  assert.equal(looksLikeLoginPage('<form action="https://idp.hosei.ac.jp/openam/XUI/"><input id="idToken1"></form>'), true);
  assert.equal(looksLikeLoginPage('<meta http-equiv="refresh" content="0;url=https://idp.hosei.ac.jp/idp/profile/SAML2/Redirect/SSO">'), true);
});

test("Paging parsers ignore non-page numbers and preserve unknown totalPages (M8)", () => {
  assert.deepEqual(
    parseMessagePaging('全 250 件 <img src="../common/img/page_lx.gif" /> 1 <a href="javascript:getData(a,b,c,2,d,e)"><img src="../common/img/page_r.gif" /></a>'),
    { hasNext: true, maxPage: 2 }
  );
  assert.deepEqual(
    parseNoticePaging('<a href="javascript:next()"><img src="../common/img/page_r.gif" /></a>'),
    { totalCount: null, totalPages: null, hasNext: true }
  );
});

test("Hoppii route guard enforces strict list/detail parameter validation and blocks mutating endpoints (Info 5, L4)", () => {
  for (const forbidden of [
    "https://hoppii2025.hosei.ac.jp/portal/u008/changeNoticeDetailStatus.php?notice_idx=1&mode=save",
    "https://hoppii2025.hosei.ac.jp/portal/u008/sendNotice.php?m=del&id=1",
    "https://hoppii2025.hosei.ac.jp/portal/u002/messageNewFolder.php",
    "https://hoppii2025.hosei.ac.jp/portal/u002/messageDelFolder.php",
    "https://hoppii2025.hosei.ac.jp/portal/u009/scheduleFormDialog.php?rel=1",
    "https://hoppii2025.hosei.ac.jp/portal/logout.php",
  ]) {
    assert.equal(isAlwaysForbiddenUrl(forbidden), true);
  }

  const audit = createAudit();
  authorizeRequest(
    audit,
    "https://hoppii2025.hosei.ac.jp/portal/u002/getRecieveMessageList.php",
    "POST",
    "method=getRecieveMessageList&ku_id=&user_idx=&folder_id=0&filter_string=&category_cd=&msg_open_div=&msg_field=1&page=1&sendsect=&sendname=&thread_mode=&page_disp=100&tree_prev_type=0&schedule_date=2026-01-01&schedule_date_period=month",
    { hoppiiRead: "list" }
  );
  authorizeRequest(
    audit,
    "https://hoppii2025.hosei.ac.jp/portal/u008/getNoticeList.php",
    "POST",
    "method=getNoticeList&type=99&cate=&gadget=0&history=1&keyword=&year=2026&page=1&save=1&m=save&list=3",
    { hoppiiRead: "list" }
  );

  // Invalid list parameter values/combinations, duplicate keys, reverse scope, foreign host
  const blockedCases = [
    ["https://hoppii2025.hosei.ac.jp/portal/u002/getRecieveMessage.php", "method=getRecieveMessage&user_idx=9000000000001&msg_idx=500001&msg_get_all=0", { hoppiiRead: "list" }],
    ["https://hoppii2025.hosei.ac.jp/portal/u008/getNoticeList.php", "method=getNoticeList&type=99&list=1", { hoppiiRead: "detail" }],
    ["https://hoppii2025.hosei.ac.jp/portal/u002/getRecieveMessageList.php", "method=getRecieveMessageList&folder_id=999&page=1", { hoppiiRead: "list" }],
    ["https://hoppii2025.hosei.ac.jp/portal/u002/getRecieveMessageList.php", "method=getRecieveMessageList&folder_id=0&page=1&page=2", { hoppiiRead: "list" }],
    ["https://hoppii2025.hosei.ac.jp/portal/u008/getNoticeList.php", "method=getNoticeList&type=99&save=1&list=2", { hoppiiRead: "list" }],
    ["https://hoppii2025.hosei.ac.jp/portal/u008/getNoticeList.php", "method=getNoticeList&type=99&m=save&list=3", { hoppiiRead: "list" }],
    ["https://example.org/portal/u008/getNoticeList.php", "method=getNoticeList&type=99&list=1", { hoppiiRead: "list" }],
    ["https://hoppii2025.hosei.ac.jp/portal/u008/getNoticeList.php", "method=getNoticeList&type=99&list=1", {}],
  ];
  for (const [url, body, scope] of blockedCases) {
    assert.throws(() => authorizeRequest(audit, url, "POST", body, scope), SafetyViolationError);
  }
});

test("Real auditedRequest integration covers detail POSTs, 302 retry, empty mid-page warning (M8), and saved bulletin scope (M10)", async () => {
  const audit = createAudit();
  let loggedIn = false;
  let loginCalls = 0;
  const recordedPosts = [];

  const mockContextRequest = {
    post: async (url, { data }) => {
      recordedPosts.push({ url, data });
      if (!loggedIn) {
        return {
          status: () => 302,
          headers: () => ({ location: "https://idp.hosei.ac.jp/idp/profile/SAML2/Redirect/SSO" }),
          text: async () => "",
          dispose: async () => {},
        };
      }
      const form = new URLSearchParams(data);
      if (url.endsWith("getRecieveMessage.php")) {
        return { status: () => 200, headers: () => ({}), text: async () => SYNTHETIC_MESSAGE_DETAIL, dispose: async () => {} };
      }
      if (url.endsWith("getNoticeDetailBody.php")) {
        return { status: () => 200, headers: () => ({}), text: async () => SYNTHETIC_BULLETIN_DETAIL, dispose: async () => {} };
      }
      if (url.endsWith("getMessagePaging.php")) {
        return {
          status: () => 200,
          headers: () => ({}),
          text: async () => `1 <a href="javascript:getData(a,b,c,${Number(form.get("page")) + 1},d,e)"><img src="../common/img/page_r.gif" /></a>`,
          dispose: async () => {},
        };
      }
      if (url.endsWith("getRecieveMessageList.php")) {
        const html = form.get("page") === "1" ? SYNTHETIC_MESSAGE_LIST_PAGE1 : '<table id="table_list"><tr><th>件名</th></tr></table>';
        return { status: () => 200, headers: () => ({}), text: async () => html, dispose: async () => {} };
      }
      if (url.endsWith("getNoticeList.php")) {
        return { status: () => 200, headers: () => ({}), text: async () => SYNTHETIC_BULLETIN_LIST, dispose: async () => {} };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  };

  const browser = {
    withPage: async (fn) => fn({}),
    hoppiiListRequest: auditedRequest(mockContextRequest, audit, { hoppiiRead: "list" }),
    hoppiiDetailRequest: auditedRequest(mockContextRequest, audit, { hoppiiRead: "detail" }),
  };

  const ensureLogin = async () => {
    loginCalls++;
    loggedIn = true;
  };

  // M8: mid-page empty when paging says hasNext -> HOPPII_PAGINATION_INCOMPLETE
  const msgRes = await fetchHoppiiMessages(browser, { maxPages: 3, ensureLogin });
  assert.equal(loginCalls, 1);
  assert.equal(msgRes.truncated, true);
  assert.ok(msgRes.warnings.some((w) => w.code === "HOPPII_PAGINATION_INCOMPLETE"));

  // M10: saved bulletin paginates getNoticeList.php directly without calling getNoticePaging.php
  recordedPosts.length = 0;
  const savedRes = await fetchHoppiiBulletin(browser, { scope: "saved", year: 2026, maxPages: 3, ensureLogin });
  assert.equal(savedRes.items.length, 2);
  assert.equal(savedRes.truncated, false);
  assert.equal(recordedPosts.some((p) => p.url.includes("getNoticePaging.php")), false);
  assert.match(recordedPosts[0].data, /save=1&m=save&list=3/);

  // Real detail POST via auditedRequest for message & saved bulletin (history=1)
  loggedIn = false;
  const msgDet = await fetchHoppiiMessageDetail(browser, {
    item_id: "hoppii:msg:500001",
    native_id: "500001",
    folder: "inbox",
    user_idx: "9000000000001",
    ensureLogin,
  });
  assert.equal(msgDet.reloggedIn, true);
  assert.equal(msgDet.detail.item_id, "hoppii:msg:500001");

  recordedPosts.length = 0;
  const savedDet = await fetchHoppiiBulletinDetail(browser, {
    item_id: "hoppii:bulletin:70002",
    native_id: "70002",
    scope: "saved",
    ensureLogin,
  });
  assert.equal(savedDet.detail.item_id, "hoppii:bulletin:70002");
  assert.match(recordedPosts[0].data, /history=1/);
  assert.equal(audit.mutating_requests_attempted, 0);
});

test("Cache isolates profiles/users (H4), rejects corrupt/symlink/permissive files (M7, L1), sweeps expired files (L2), redacts secrets on disk (M12), and prevents refresh race (M5)", async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-hoppii-iso-"));
  fs.chmodSync(cacheDir, 0o700);
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

  const fakeBrowser = { close: async () => {} };
  let fetchCount = 0;
  let currentNow = 1_700_000_000_000;

  const makeDeps = (identity, titlePrefix) => ({
    launchBrowser: async () => fakeBrowser,
    now: () => currentNow,
    accountIdentity: identity,
    fetchMessages: async () => {
      fetchCount++;
      const parsed = parseMessageListHtml(SYNTHETIC_MESSAGE_LIST_PAGE1);
      parsed.items[0].title = `${titlePrefix}-msg`;
      return {
        source: "messages", folder: "inbox", range: "all",
        items: parsed.items, count: parsed.items.length, unread_count: 1, unknown_read_count: 0,
        pages_fetched: 1, total_pages: 1, truncated: false, warnings: [],
      };
    },
    fetchMessageDetail: async (_browser, args) => {
      fetchCount++;
      return {
        detail: parseMessageDetailHtml(SYNTHETIC_MESSAGE_DETAIL, { ...args, expectedUserIdx: args.user_idx }),
        reloggedIn: false,
      };
    },
  });

  // H4: Profile A and Profile B must NOT share list cache
  const a1 = await listHoppiiItems(
    { source: "messages", profileDir: "/tmp/profile-A", cacheDir },
    makeDeps({ backend: "oci_vault", username: "userA" }, "A")
  );
  const b1 = await listHoppiiItems(
    { source: "messages", profileDir: "/tmp/profile-B", cacheDir },
    makeDeps({ backend: "oci_vault", username: "userB" }, "B")
  );
  assert.equal(fetchCount, 2);
  assert.equal(a1.items[0].title, "A-msg");
  assert.equal(b1.items[0].title, "B-msg");

  // M12: Detail cache file on disk must not contain credentials or raw token
  await getHoppiiItem(
    { item_id: "hoppii:msg:500001", profileDir: "/tmp/profile-A", cacheDir },
    makeDeps({ backend: "oci_vault", username: "userA" }, "A")
  );
  const detailFiles = fs.readdirSync(cacheDir).filter((f) => f.startsWith("detail-"));
  assert.equal(detailFiles.length, 1);
  const rawDisk = fs.readFileSync(path.join(cacheDir, detailFiles[0]), "utf8");
  assert.equal(rawDisk.includes("topsecret"), false);
  assert.equal(rawDisk.includes("tok123"), false);

  // M7: Corrupt detail cache (wrong item_id) is rejected & cleaned up
  const detailPath = path.join(cacheDir, detailFiles[0]);
  const tampered = JSON.parse(rawDisk);
  tampered.value.item_id = "hoppii:msg:999999";
  fs.writeFileSync(detailPath, JSON.stringify(tampered), { mode: 0o600 });
  const beforeCalls = fetchCount;
  const refetched = await getHoppiiItem(
    { item_id: "hoppii:msg:500001", profileDir: "/tmp/profile-A", cacheDir },
    makeDeps({ backend: "oci_vault", username: "userA" }, "A")
  );
  assert.equal(fetchCount, beforeCalls + 1);
  assert.equal(refetched.item.item_id, "hoppii:msg:500001");

  // L1: Permissive cache file (0644) is rejected on read
  fs.chmodSync(detailPath, 0o644);
  const beforePermCalls = fetchCount;
  await getHoppiiItem(
    { item_id: "hoppii:msg:500001", profileDir: "/tmp/profile-A", cacheDir },
    makeDeps({ backend: "oci_vault", username: "userA" }, "A")
  );
  assert.equal(fetchCount, beforePermCalls + 1);
  assert.equal(fs.statSync(detailPath).mode & 0o777, 0o600);

  // L2: Expired cache files are automatically swept on write
  currentNow += 48 * 60 * 60 * 1000;
  await listHoppiiItems(
    { source: "messages", profileDir: "/tmp/profile-A", cacheDir },
    makeDeps({ backend: "oci_vault", username: "userA" }, "A-fresh")
  );
  const remaining = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json"));
  assert.equal(remaining.length, 1); // old B list and expired A detail were swept!

  // M5: Slow non-refresh fetch must not overwrite a newer refresh fetch
  const started = Promise.withResolvers();
  const slow = Promise.withResolvers();
  let callNum = 0;
  const raceDeps = {
    launchBrowser: async () => fakeBrowser,
    now: () => currentNow,
    accountIdentity: { backend: "oci_vault", username: "raceUser" },
    fetchMessages: async () => {
      callNum++;
      const parsed = parseMessageListHtml(SYNTHETIC_MESSAGE_LIST_PAGE1);
      if (callNum === 1) {
        started.resolve();
        await slow.promise;
        parsed.items[0].title = "OLD-SLOW";
      } else {
        parsed.items[0].title = "NEW-REFRESH";
      }
      return {
        source: "messages", folder: "inbox", range: "all",
        items: parsed.items, count: parsed.items.length, unread_count: 1, unknown_read_count: 0,
        pages_fetched: 1, total_pages: 1, truncated: false, warnings: [],
      };
    },
  };
  const slowPromise = listHoppiiItems({ source: "messages", profileDir: "/tmp/race", cacheDir }, raceDeps);
  await started.promise;
  const fastRefresh = await listHoppiiItems({ source: "messages", refresh: true, profileDir: "/tmp/race", cacheDir }, raceDeps);
  assert.equal(fastRefresh.items[0].title, "NEW-REFRESH");
  slow.resolve();
  await slowPromise;
  const afterRace = await listHoppiiItems({ source: "messages", profileDir: "/tmp/race", cacheDir }, raceDeps);
  assert.equal(afterRace.items[0].title, "NEW-REFRESH");
});

test("getHoppiiItem always fetches details, reports read_state_changed honestly, coalesces cold reads (M5), protects sent/draft (H5), handles deep pages (M1), and flags post-POST errors (M3)", async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-hoppii-det-"));
  fs.chmodSync(cacheDir, 0o700);
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

  const fakeBrowser = { close: async () => {} };
  const identity = { backend: "oci_vault", username: "student1" };
  let detailCalls = 0;

  const deps = {
    launchBrowser: async () => fakeBrowser,
    accountIdentity: identity,
    fetchMessages: async (_browser, { folder = "inbox" }) => {
      if (folder === "sent") {
        const parsed = parseMessageListHtml(SYNTHETIC_SENT_MESSAGE_LIST, { folder: "sent" });
        return {
          source: "messages", folder: "sent", range: "all",
          items: parsed.items, count: parsed.items.length, unread_count: null, unknown_read_count: 0,
          pages_fetched: 1, total_pages: 1, truncated: false, warnings: [],
        };
      }
      const parsed = parseMessageListHtml(SYNTHETIC_MESSAGE_LIST_PAGE1, { folder });
      return {
        source: "messages", folder, range: "all",
        items: parsed.items, count: parsed.items.length, unread_count: 1, unknown_read_count: 0,
        pages_fetched: 1, total_pages: 1, truncated: false, warnings: [],
      };
    },
    fetchMessageDetail: async (_browser, args) => {
      detailCalls++;
      args.onDispatched?.({ reloggedIn: false });
      return {
        detail: parseMessageDetailHtml(SYNTHETIC_MESSAGE_DETAIL, { ...args, expectedUserIdx: args.user_idx }),
        reloggedIn: false,
      };
    },
  };

  // Seed BOTH inbox and sent caches (same item_id hoppii:msg:500001)
  await listHoppiiItems({ source: "messages", message_folder: "inbox", profileDir: "/tmp/p1", cacheDir }, deps);
  await listHoppiiItems({ source: "messages", message_folder: "sent", profileDir: "/tmp/p1", cacheDir }, deps);

  // H5: Fetching sent detail must NOT mark inbox or sent list cache as read, and emits NO unknown-state warning
  const sentDet = await getHoppiiItem({ item_id: "hoppii:msg:500001", message_folder: "sent", profileDir: "/tmp/p1", cacheDir }, deps);
  assert.equal(sentDet.item.is_read, null);
  assert.equal(sentDet.read_state_changed, false);
  assert.equal(sentDet.read_state_source, "not_applicable");
  assert.equal(sentDet.warnings.some((w) => w.code === "HOPPII_READ_STATE_MAY_HAVE_CHANGED"), false);

  const inboxStillUnread = await listHoppiiItems({ source: "messages", message_folder: "inbox", profileDir: "/tmp/p1", cacheDir }, deps);
  assert.equal(inboxStillUnread.items.find((i) => i.item_id === "hoppii:msg:500001").is_read, false);
  const sentStillNull = await listHoppiiItems({ source: "messages", message_folder: "sent", profileDir: "/tmp/p1", cacheDir }, deps);
  assert.equal(sentStillNull.items.find((i) => i.item_id === "hoppii:msg:500001").is_read, null);

  // M5: Concurrent cold reads of unread inbox message coalesce into 1 detail POST & report read_state_changed honestly
  detailCalls = 0;
  const [d1, d2] = await Promise.all([
    getHoppiiItem({ item_id: "hoppii:msg:500001", profileDir: "/tmp/p1", cacheDir }, deps),
    getHoppiiItem({ item_id: "hoppii:msg:500001", profileDir: "/tmp/p1", cacheDir }, deps),
  ]);
  assert.equal(detailCalls, 1);
  for (const result of [d1, d2]) {
    assert.equal(result.read_state_changed, true);
    assert.equal(result.read_state_source, "cached_list");
    assert.ok(result.warnings.some(w => w.code === "HOPPII_MARKED_READ"));
    assert.ok(result.warnings.some(w => w.code === "HOPPII_READ_STATE_ESTIMATED"));
    assert.equal(result.item.item_id, "hoppii:msg:500001");
  }
  assert.deepEqual(d1.warnings, d2.warnings);

  // Inbox list cache was synchronized to is_read: true
  const inboxAfter = await listHoppiiItems({ source: "messages", message_folder: "inbox", profileDir: "/tmp/p1", cacheDir }, deps);
  assert.equal(inboxAfter.items.find((i) => i.item_id === "hoppii:msg:500001").is_read, true);

  // M6: Concurrent markItemReadInCachedLists updates for two items preserve both
  const scopeId = resolveHoppiiCacheScope({ profileDir: "/tmp/p1", accountIdentity: identity });
  const twoUnread = parseMessageListHtml(SYNTHETIC_MESSAGE_LIST_PAGE1);
  twoUnread.items[1].is_read = false;
  await listHoppiiItems({ source: "messages", refresh: true, profileDir: "/tmp/p1", cacheDir }, {
    ...deps,
    fetchMessages: async () => ({
      source: "messages", folder: "inbox", range: "all",
      items: twoUnread.items, count: 2, unread_count: 2, unknown_read_count: 0,
      pages_fetched: 1, total_pages: 1, truncated: false, warnings: [],
    }),
  });
  await Promise.all([
    markItemReadInCachedLists(cacheDir, scopeId, "hoppii:msg:500001", { source: "messages", folder: "inbox", openedDate: "2026-12-26" }),
    markItemReadInCachedLists(cacheDir, scopeId, "hoppii:msg:500002", { source: "messages", folder: "inbox", openedDate: "2026-12-26" }),
  ]);
  const bothRead = await listHoppiiItems({ source: "messages", profileDir: "/tmp/p1", cacheDir }, deps);
  assert.equal(bothRead.counts.unread_messages, 0);

  // M1: Missing message on truncated lookup throws ITEM_LOOKUP_INCOMPLETE instead of ITEM_NOT_FOUND
  await assert.rejects(
    getHoppiiItem({ item_id: "hoppii:msg:509999", profileDir: "/tmp/p2", cacheDir }, {
      ...deps,
      fetchMessages: async () => ({
        source: "messages", folder: "inbox", range: "all",
        items: [], count: 0, unread_count: 0, unknown_read_count: 0,
        pages_fetched: 20, total_pages: 25, truncated: true, warnings: [],
      }),
    }),
    (err) => err.code === "ITEM_LOOKUP_INCOMPLETE"
  );

  // M3: Failure AFTER detail POST dispatch on unread item attaches read_state_may_have_changed and invalidates list cache
  await listHoppiiItems({ source: "messages", profileDir: "/tmp/p3", cacheDir }, deps);
  await assert.rejects(
    getHoppiiItem({ item_id: "hoppii:msg:500001", profileDir: "/tmp/p3", cacheDir }, {
      ...deps,
      fetchMessageDetail: async (_browser, args) => {
        args.onDispatched?.({ reloggedIn: false });
        throw new UniversityFetchError("HOPPII_DETAIL_PARSE_ERROR", "Broken HTML after POST");
      },
    }),
    (err) => err.code === "HOPPII_DETAIL_PARSE_ERROR" && err.details.read_state_may_have_changed === true
  );
  // List cache for /tmp/p3 was invalidated so next listHoppiiItems fetches live (cache !== "hit")
  const p3After = await listHoppiiItems({ source: "messages", profileDir: "/tmp/p3", cacheDir }, deps);
  assert.equal(p3After.coverage[0].cache, "miss");
});

test("MCP server and CLI enforce strict runtime validation and boolean flags (H3, L4, L5)", async () => {
  const listTool = MCP_TOOLS.find((t) => t.name === "list_hoppii_items");
  const getTool = MCP_TOOLS.find((t) => t.name === "get_hoppii_item");
  assert.ok(listTool && getTool);
  assert.equal("allow_mark_read" in getTool.inputSchema.properties, false);
  assert.ok("message_range" in getTool.inputSchema.properties);
  assert.ok("max_pages" in getTool.inputSchema.properties);

  const { handleMessage } = createMcpHandler();
  // L4: Real handler rejects array coercion & disallowed keys
  for (const [name, args] of [
    ["list_hoppii_items", { message_folder: ["inbox"] }],
    ["list_hoppii_items", { source: ["messages"] }],
    ["list_hoppii_items", { cacheDir: "/tmp/evil" }],
    ["get_hoppii_item", { item_id: ["hoppii:msg:500001"] }],
    ["get_hoppii_item", { item_id: "hoppii:msg:500001", allow_mark_read: true }],
  ]) {
    const res = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    assert.equal(res.result.isError, true);
    assert.equal(JSON.parse(res.result.content[0].text).error.code, "INVALID_ARGUMENT");
  }

  // H3: CLI rejects --allow-mark-read and non-boolean --refresh, and parses --refresh=false without flipping to true
  const runCli = async (cliArgs) => {
    try {
      const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...cliArgs]);
      return { code: 0, payload: JSON.parse(stdout) };
    } catch (err) {
      return { code: err.code, payload: JSON.parse(err.stdout) };
    }
  };

  const badRefresh = await runCli(["list-hoppii-items", "--refresh=invalid"]);
  assert.equal(badRefresh.code, 1);
  assert.equal(badRefresh.payload.error.code, "INVALID_ARGUMENT");

  const removedFlag = await runCli(["get-hoppii-item", "--item-id", "hoppii:msg:500001", "--allow-mark-read=false"]);
  assert.equal(removedFlag.code, 1);
  assert.equal(removedFlag.payload.error.code, "INVALID_ARGUMENT");

  // --refresh=false passes boolean validation (then fails on invalid --source before network!)
  const falseRefresh = await runCli(["list-hoppii-items", "--refresh=false", "--source", "bogus"]);
  assert.equal(falseRefresh.code, 1);
  assert.match(falseRefresh.payload.error.message, /Invalid source: bogus/);

  // --refresh false (space-separated) also parses cleanly as boolean false
  const spaceFalseRefresh = await runCli(["list-hoppii-items", "--refresh", "false", "--source", "bogus"]);
  assert.equal(spaceFalseRefresh.code, 1);
  assert.match(spaceFalseRefresh.payload.error.message, /Invalid source: bogus/);

  // --headed false (space-separated) parses cleanly as boolean false (then fails on invalid --source before network!)
  const spaceFalseHeaded = await runCli(["list-hoppii-items", "--headed", "false", "--source", "bogus"]);
  assert.equal(spaceFalseHeaded.code, 1);
  assert.match(spaceFalseHeaded.payload.error.message, /Invalid source: bogus/);

  // --headed nope is rejected as INVALID_ARGUMENT
  const badHeaded = await runCli(["list-hoppii-items", "--headed", "nope"]);
  assert.equal(badHeaded.code, 1);
  assert.equal(badHeaded.payload.error.code, "INVALID_ARGUMENT");

  // sanitizeLinkUrl strips userinfo & secrets cleanly
  assert.equal(
    sanitizeLinkUrl("https://alice:pw@example.org/p?access_token=xyz&a=1", "https://hoppii2025.hosei.ac.jp/portal/"),
    "https://example.org/p?access_token=[REDACTED]&a=1"
  );
});
