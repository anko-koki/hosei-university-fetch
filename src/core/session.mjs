const NON_SESSION_RESOLVED_TYPES = new Set([
  "assignment_info",
  "forum_info",
  "quiz_info",
]);

const NON_SESSION_SECTION_RE =
  /過去問|模範解答|試験対策|お知らせ|一般|講義について|オンデマンドシステム|単位振替|TOEIC/i;

const MIN_SESSION = 1;
const MAX_SESSION = 30;

function validSession(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MIN_SESSION || n > MAX_SESSION) return null;
  return n;
}

/**
 * Build a chronological 1-based session map for WebClass YYYYMMDD date sections.
 * Example: ["20260924", "20261001", "20261008"] -> Map { "20260924" => 1, "20261001" => 2, "20261008" => 3 }
 */
export function buildDateSectionMap(items = []) {
  const dates = new Set();
  for (const item of items) {
    const sec = String(item?.section || "").normalize("NFKC").trim();
    if (/^20\d{6}$/.test(sec)) {
      dates.add(sec);
    }
  }
  const sorted = Array.from(dates).sort();
  const map = new Map();
  for (let i = 0; i < sorted.length; i++) {
    map.set(sorted[i], i + 1);
  }
  return map;
}

/**
 * Priority 1: Extract an explicit session number from an item title.
 * Returns a positive integer (1..30) or null if not unambiguously identifiable.
 */
export function extractSessionNumberFromTitle(title = "") {
  const raw = String(title || "").normalize("NFKC").trim();
  if (!raw) return null;

  // Strip cross-course lecture references like "P2-L06", "P2 L01", "入門2-Lr4"
  const cleaned = raw.replace(/(?:P[12]|入門\d)[-_\s]*L[a-z]?\d+/gi, " ");

  // 1. Explicit Japanese "第N回"
  const mDai = cleaned.match(/第\s*0*(\d+)\s*回/);
  if (mDai) return validSession(mDai[1]);

  // 2. Explicit Japanese "N回目"
  const mKaime = cleaned.match(/(?:^|[\s_\-(（【])0*(\d+)\s*回目/);
  if (mKaime) return validSession(mKaime[1]);

  // 3. Explicit "L01" / "L9" / "(L08)" / "_L07" (not "Lr4")
  const mL = cleaned.match(/(?:^|[\s_\-(（【])L0*(\d+)(?=$|[\s_\-:：)）】.\u3000-\u9FFF])/i);
  if (mL) return validSession(mL[1]);

  // 4. WebClass numeric prefix patterns: "01_資料", "08_課題", "01授業の要点", "02チェックシート", "08補足資料"
  const mWcPrefix = cleaned.match(
    /^0*(\d+)(?:_(?:資料|課題)|(?:授業の要点|チェックシート|補足資料))/
  );
  if (mWcPrefix) return validSession(mWcPrefix[1]);

  // 5. Moodle numbered topic prefix: "01-データの表現と処理" (00-導入 returns null via validSession)
  const mDashPrefix = cleaned.match(/^0*(\d+)-[^\d]/);
  if (mDashPrefix) return validSession(mDashPrefix[1]);

  // 6. Named lecture material number: "講義スライド01", "講義ノート09", "復習問題11解答", "講義動画09", "講義映像01a"
  const mNamed = cleaned.match(
    /(?:講義スライド|講義ノート|復習問題|講義動画|講義映像)\s*0*(\d+)/
  );
  if (mNamed) return validSession(mNamed[1]);

  // 7. Course-specific explicit prefix: "logic-09-id-name.pdf"
  const mLogic = cleaned.match(/(?:^|[\s_\-])logic-0*(\d+)(?=$|[\s_\-.])/i);
  if (mLogic) return validSession(mLogic[1]);

  return null;
}

/**
 * Priority 2: Extract a session number from a Moodle section name or WebClass group name.
 * Supports YYYYMMDD WebClass date sections when dateSectionMap or sectionSessionNumber is supplied.
 */
export function extractSessionNumberFromSection(
  section = "",
  { dateSectionMap = null, sectionSessionNumber = null } = {}
) {
  const norm = String(section || "").normalize("NFKC").trim();
  if (!norm || NON_SESSION_SECTION_RE.test(norm)) return null;

  // 1. "第N回"
  const mDai = norm.match(/第\s*0*(\d+)\s*回/);
  if (mDai) return validSession(mDai[1]);

  // 2. "N回目"
  const mKaime = norm.match(/^0*(\d+)\s*回目/);
  if (mKaime) return validSession(mKaime[1]);

  // 3. "L01:..." / "L09 ..."
  const mL = norm.match(/(?:^|[\s_\-(（【])L0*(\d+)(?=$|[\s_\-:：)）】.\u3000-\u9FFF])/i);
  if (mL) return validSession(mL[1]);

  // 4. Numbered section "01. データの表現と処理" (00. 導入 returns null)
  const mNumDot = norm.match(/^0*(\d+)\.\s+/);
  if (mNumDot) return validSession(mNumDot[1]);

  // 5. WebClass YYYYMMDD date section
  if (/^20\d{6}$/.test(norm)) {
    if (dateSectionMap && typeof dateSectionMap.get === "function") {
      const mapped = dateSectionMap.get(norm);
      if (mapped !== undefined) return validSession(mapped);
    }
    if (sectionSessionNumber !== null && sectionSessionNumber !== undefined) {
      return validSession(sectionSessionNumber);
    }
  }

  return null;
}

/**
 * Determine the unified session subfolder name ("第◯回", no zero-padding) for a resolved item.
 * Returns { session_number: number|null, subfolder: string|null, source: string }.
 *
 * Non-session types (assignment_info, forum_info, quiz_info) always remain at course root.
 * Items whose session cannot be unambiguously determined fall back to course root (subfolder: null).
 */
export function resolveSessionSubfolder(item = {}, { dateSectionMap = null } = {}) {
  const resolvedType = String(item?.resolved_type || "").trim();
  if (NON_SESSION_RESOLVED_TYPES.has(resolvedType)) {
    return { session_number: null, subfolder: null, source: "non_session_type" };
  }

  // Priority 1: Explicit pattern in item title
  const fromTitle = extractSessionNumberFromTitle(item?.title || "");
  if (fromTitle !== null) {
    return {
      session_number: fromTitle,
      subfolder: `第${fromTitle}回`,
      source: "title",
    };
  }

  // Priority 2: Section info (Moodle section name or WebClass date/session group)
  const fromSection = extractSessionNumberFromSection(item?.section || "", {
    dateSectionMap,
    sectionSessionNumber: item?.metadata?.section_session_number ?? null,
  });
  if (fromSection !== null) {
    return {
      session_number: fromSection,
      subfolder: `第${fromSection}回`,
      source: "section",
    };
  }

  return { session_number: null, subfolder: null, source: "none" };
}
