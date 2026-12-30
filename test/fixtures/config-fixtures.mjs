import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

// Each test file runs in its own process. CLI subprocesses inherit the same fixture.
export const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-config-"));
after(() => fs.rmSync(configDir, { recursive: true, force: true }));
for (const key of Object.keys(process.env)) {
  if (key.startsWith("UNIVERSITY_FETCH_") || ["HOPPI_VPN_SOCKET_PATH", "OCI_VAULT_ID", "XDG_CACHE_HOME"].includes(key)) {
    delete process.env[key];
  }
}
process.env.UNIVERSITY_FETCH_CONFIG_DIR = configDir;
process.env.UNIVERSITY_FETCH_CACHE_DIR = path.join(configDir, "cache");
process.env.UNIVERSITY_FETCH_RUNTIME_CONFIG = write("runtime", {});

function write(name, data) {
  const file = path.join(configDir, name + ".json");
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}

const course = (folder, keys, names = [], canonical_code) => ({ folder, keys, names: [folder, ...names], canonical_code });
export const fixtureMapPath = write("course-folders", {
  version: 1, base_dir: path.join(configDir, "Documents", "materials"),
  courses: [
    course("模擬数学１", ["webclass:C1011"]),
    course("模擬実習3", ["moodle:501", "webclass:C1012"], ["模擬実習3-2026"]),
    course("模擬解析1", ["webclass:C1013"]),
    course("模擬演習2", ["webclass:C1014", "moodle:502"], ["模擬演習2-2026"]),
    course("模擬講義入門", ["webclass:C1023", "site:C1023"]),
    course("模擬調査1", ["webclass:C1015", "moodle:503"], ["模擬調査1(教員乙)-2026"]),
    course("サンプルシステム１", ["moodle:504"], ["サンプルシステム1-2026"]),
    course("サンプルシステム2", ["webclass:C1016", "moodle:505"], ["サンプルシステム2-2026"]),
    course("模擬科学", ["webclass:C1017"]),
    course("教員甲模擬共同制作", ["webclass:C1088", "moodle:506"], ["模擬共同制作（教員甲）", "模擬共同制作(教員甲)-2026", "模擬共同制作"], "C1089"),
    course("サンプル集中B", ["webclass:C1020"]),
    course("模擬技術", ["moodle:507"], ["模擬技術-2026", "集中演習（模擬技術）"]),
    course("模擬表現２", ["webclass:C1018"]),
  ],
});
export const fixtureSitesPath = write("course-sites", {
  courses: [{ course_code: "C1023", course_name: "模擬講義入門", course_url: "https://courses.example.test/sample-course/", parser: "logic-schedule" }],
});

function slot(course_code, course_name, weekday, period, syllabus_id, faculty_room) {
  return { course_code, course_name, weekday, period, syllabus_id, faculty_room };
}
export const fixtureTimetablePath = write("timetable", {
  year: 2026, term: "fall", default_faculty_code: "AK",
  calendar: {
    url: "https://calendar.example.test/", periods: [["2026-10-01", "2026-12-23"]],
    no_classes: ["2026-11-11"], makeup_days: ["2026-11-13"],
  },
  faculty_timetable_url: "https://calendar.example.test/rooms.pdf",
  classes: [
    slot("C1013", "模擬解析1", 2, 1, 9100001, "R101"),
    slot("C1012", "模擬実習3", 2, 2, 9100002, "模擬ラボ"),
    slot("C1017", "模擬科学", 2, 3, 9100003, "R101"),
    slot("C1023", "模擬講義入門", 3, 2, 9100004, "R101"),
    slot("C1018", "模擬表現2", 3, 3, 9100005, "R305"),
    slot("C1015", "模擬調査1", 4, 2, 9100006, "R204"),
    slot("C1011", "模擬数学1", 4, 3, 9100010),
    slot("C1014", "模擬演習2", 1, 4, 9100011),
    slot("C1019", "模擬理解2", 1, 5, 9100012),
    slot("C1016", "サンプルシステム2", 5, 1, undefined, "R204"),
    slot("C1089", "模擬共同制作", 5, 3, 9100007),
    { course_code: "C1020", course_name: "サンプル集中B", syllabus_id: 9100008, syllabus_faculty: "ACOPDS", intensive: true },
    { course_code: "C1021", course_name: "集中演習（模擬技術）", syllabus_id: 9100009, intensive: true },
  ],
  overrides: [{ course_code: "C1016", from: "2026-11-20", weekday: 5, period: 1, room: "R308", evidence: "テスト用の教室変更" }],
});
