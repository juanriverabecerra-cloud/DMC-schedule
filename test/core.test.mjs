// Synthetic data only: the repository is public, so no real schedules or names here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMatcher, splitName, sameName } from "../public/core/names.js";
import { createModel } from "../public/core/model.js";
import { hoursReport } from "../public/core/hours.js";
import { dayGaps } from "../public/core/gaps.js";
import { buildIcs } from "../public/core/ics.js";
import { upsertPerson } from "../lib/people.js";
import { setDaily, canonicalizeDaily } from "../lib/dataset.js";

const people = [
  { id: "doe-jane", last: "Doe", first: "Jane", preferred: "Jane", cls: "CA-1" },
  { id: "lee-sam", last: "Lee", first: "Sam", preferred: "Sam", cls: "CA-1" },
  { id: "leed-ana", last: "Leed", first: "Ana", preferred: "Ana", cls: "CA-2" },
  { id: "garcia-lopez-maria", last: "Garcia-Lopez", first: "Maria", preferred: "Maria", cls: "CA-2" },
  { id: "van-tran-kim", last: "Van Tran", first: "Kim", preferred: "Kim", cls: "CA-3" },
  { id: "ortiz-paul", last: "Ortiz", first: "Paul", preferred: "Paul", cls: "CA-3" },
];

test("name matching handles typos, initials, two-word surnames and near-duplicates", () => {
  const match = createMatcher(people);
  assert.equal(match("Lee"), "lee-sam");
  assert.equal(match("Leed"), "leed-ana");
  assert.equal(match("Garcia"), "garcia-lopez-maria");
  assert.equal(match("Garsia"), "garcia-lopez-maria");
  assert.equal(match("KVT"), "van-tran-kim");
  assert.equal(match("Van Tran"), "van-tran-kim");
  assert.equal(match("X"), null);
  assert.equal(match("Outside Resident"), null);
});

test("registry merges spelling variants of the same resident", () => {
  const reg = [];
  const a = upsertPerson(reg, "Smith, Alexandra (Alex)", { cls: "CA-1" });
  const b = upsertPerson(reg, "Smith, Alex", { cls: "CA-2", authoritative: true });
  assert.equal(reg.length, 1);
  assert.equal(a.person.id, b.person.id);
  assert.equal(reg[0].preferred, "Alex");
  assert.equal(reg[0].cls, "CA-2");
  assert.ok(sameName(splitName("Ruiz Perez, Juan"), splitName("Ruiz, Juan Carlos")));
});

function dataset() {
  const rows = {
    "doe-jane": { rotation: "Basic Anesthesia", next: "OPSC", days: { 2: { t: "BA" }, 3: { t: "BA", f: "00FF00" }, 6: { t: "BA", f: "C9DAF8" }, 7: {}, 8: { t: "H2" } } },
    "lee-sam": { rotation: "VA", days: { 1: { t: "NF" }, 2: { t: "NF" }, 3: { t: "NF" }, 7: { t: "H1" }, 9: { t: "PC", b: 1 } } },
    "leed-ana": { rotation: "Cardiac", days: { 2: { t: "HC", f: "FF00FF" }, 3: { t: "Vac" }, 4: { f: "FAE2D5" } } },
    "ortiz-paul": { rotation: "Elective", days: { 1: { t: "10-7" }, 2: { t: "10-7" } } },
    "van-tran-kim": { rotation: "PAT", days: { 3: { t: "PAT" }, 4: { t: "Vac" }, 5: { t: "Vac" } } },
    "garcia-lopez-maria": { rotation: "Neuro", days: { 5: { t: "PAT", b: 1 } } },
  };
  return {
    people,
    months: { "2026-11": { rows, days: 30, coverage: { PAT: { 6: "1" } } } },
    rotations: { "doe-jane": { "2026-12": "OPSC" } },
    daily: {},
    directory: { people: { "lee-sam": { phone: "313-555-0101" } }, places: [] },
    settings: {},
  };
}

test("day resolution reads codes and fill colors", () => {
  const m = createModel(dataset());
  const late = m.day("doe-jane", "2026-11-03");
  assert.equal(late.late, true);
  assert.deepEqual([late.shifts[0].start, late.shifts[0].end], [360, 1080]);
  const fri = m.day("doe-jane", "2026-11-06");
  assert.equal(fri.call, "24");
  assert.equal(fri.shifts[0].end - fri.shifts[0].start, 24 * 60);
  assert.equal(m.day("doe-jane", "2026-11-07").status, "off");
  assert.equal(m.day("doe-jane", "2026-11-08").call, "H2");
  assert.equal(m.day("doe-jane", "2026-11-04").status, "work"); // blank weekday = regular rotation day
  assert.equal(m.day("lee-sam", "2026-11-09").status, "postcall");
  assert.equal(m.day("leed-ana", "2026-11-02").cardiac, true);
  assert.equal(m.day("leed-ana", "2026-11-04").status, "vacation"); // peach block next to "Vac"
  assert.equal(m.day("ortiz-paul", "2026-11-01").call, "10-7");
  assert.equal(m.rotationFor("doe-jane", "2026-12"), "OPSC");
  assert.equal(m.day("doe-jane", "2026-12-02").status, "planned");
});

test("the CA-3 10-7 is an overnight shift, 10p to 7a, at Harper", async () => {
  const { busyReason } = await import("../public/core/daysoff.js");
  const { sheetConcerns } = await import("../public/core/alerts.js");
  const ds = dataset();
  const m = createModel(ds);
  const d = m.day("ortiz-paul", "2026-11-02");
  assert.deepEqual(d.shifts.map((s) => [s.start, s.end]), [[1320, 1860]]); // 10p, 7a the next morning
  assert.equal(d.label, "CA-3 10p–7a");
  assert.equal(d.site, "harper");
  assert.equal(sheetConcerns(d), false); // asleep when the OR sheet comes out at 2p
  assert.equal(m.day("ortiz-paul", "2026-11-03").status, "postcall"); // a blank weekday after it is the morning off
  assert.equal(busyReason(m, "ortiz-paul", "2026-11-03"), "Post-call");
});

test("tonight lists night float, seniors and cardiac call", () => {
  const t = createModel(dataset()).tonight("2026-11-02");
  assert.deepEqual(t.night.map((d) => d.pid), ["lee-sam"]);
  assert.deepEqual(t.senior.map((d) => d.pid), ["ortiz-paul"]);
  assert.deepEqual(t.cardiac.map((d) => d.pid), ["leed-ana"]);
});

test("daily sheet roles: rooms, JA by initials, breaks, CRNA rooms", () => {
  const ds = dataset();
  setDaily(ds, "2026-11-02", {
    rooms: [
      { or: "5", surgeon: "Surgeon A", time: "8:00", cases: "2", mda: "Attending A", staff: "Doe/Leed", ja: "KVT", breaks: "Garcia" },
      { or: "6", surgeon: "Surgeon B", time: "9:00", cases: "1", mda: "Attending B", staff: "X" },
    ],
    night: ["Lee"],
  });
  const m = createModel(ds);
  const doe = m.day("doe-jane", "2026-11-02");
  assert.equal(doe.roles[0].kind, "room");
  assert.equal(doe.roles[0].with[0].id, "leed-ana");
  assert.equal(m.day("van-tran-kim", "2026-11-02").roles[0].kind, "ja");
  assert.equal(m.day("garcia-lopez-maria", "2026-11-02").roles.find((r) => r.kind === "breaks").rooms[0].or, "5");
  assert.equal(m.day("lee-sam", "2026-11-02").roles[0].kind, "night"); // night float, on the sheet's night coverage
  assert.equal(m.daily("2026-11-02").rooms[1].crna, true);
  assert.equal(m.daily("2026-11-02").unmatched.length, 0);
  assert.equal(m.people.some((p) => m.day(p.id, "2026-11-02").conflict), false);
});

test("when the OR sheet and the call sheet disagree, the day says both", async () => {
  const { whereLine, sheetConcerns } = await import("../public/core/alerts.js");
  const { conflictLine, headline } = await import("../public/core/model.js");
  const ds = dataset();
  // 11/3: Leed is on vacation, Ortiz is off after the 10p–7a, Lee is on night float.
  setDaily(ds, "2026-11-03", {
    rooms: [{ or: "5", surgeon: "Surgeon A", time: "8:00", cases: "2", mda: "Quill", staff: "Doe/Leed", ja: "PO", breaks: "Lee" }],
    opsc: { residents: ["Van Tran"] },
  });
  // 11/6: a Friday. The night list is Thursday's, copied: Lee isn't on nights.
  setDaily(ds, "2026-11-06", { rooms: [{ or: "5", surgeon: "Surgeon A", staff: "Doe" }], night: ["Lee"] });
  const m = createModel(ds);
  const leed = m.day("leed-ana", "2026-11-03");
  assert.equal(leed.status, "vacation");
  assert.equal(leed.conflict.kind, "status");
  assert.deepEqual(leed.roles, []); // the day stays the call sheet's...
  assert.equal(headline(leed), "Vacation · OR sheet says OR 5 · Quill"); // ...with the OR sheet's place beside it
  assert.match(whereLine(leed), /OR sheet has you at OR 5 · Quill, but the call sheet has you on vacation\. Check with the board runner/);
  assert.equal(sheetConcerns(leed), true); // put in a room on vacation: they hear about it
  assert.match(conflictLine(leed, { you: false }), /has them at OR 5 · Quill, but the call sheet has them on vacation\.$/);
  assert.equal(m.day("ortiz-paul", "2026-11-03").conflict.call, "post-call");
  assert.equal(m.day("lee-sam", "2026-11-03").conflict.call, "night float");
  // A list copied from the day before (OPSC) on a working day isn't a conflict about status...
  const kvt = m.day("van-tran-kim", "2026-11-03");
  assert.equal(kvt.conflict, undefined);
  // ...and the room's partner keeps their room.
  assert.equal(m.day("doe-jane", "2026-11-03").roles[0].kind, "room");
  // Friday's night list names someone off nights: noted, and not on their day.
  const fri = m.day("lee-sam", "2026-11-06");
  assert.equal(fri.conflict.kind, "night");
  assert.equal(fri.roles.some((r) => r.kind === "night"), false);
  assert.ok(!/night coverage/.test(whereLine(fri)));
});

test("hours: merges overlapping shifts and flags long stretches", () => {
  const m = createModel(dataset());
  const rep = hoursReport(m, "doe-jane", "2026-11-01", "2026-11-07");
  const week = rep.weeks.find((w) => w.start === "2026-11-01");
  // Mon 12 + Tue 12 (late) + Wed 12 + Thu 12 + Fri 24 (6a Fri - 6a Sat, all inside the week)
  assert.equal(Math.round(week.hours), 72);
  assert.ok(rep.intervals.some((iv) => iv.end - iv.start === 24 * 60));
});

test("gaps: staffing rules, sheet coverage rows", () => {
  const m = createModel(dataset());
  const fri = dayGaps(m, "2026-11-06");
  assert.ok(fri.some((g) => g.kind === "sheet" && /PAT/.test(g.title)));
  assert.ok(fri.some((g) => g.kind === "staffing" && /Friday 24-hr call: 1 of 2/.test(g.title)));
});

test("calendar feed is valid iCalendar with folded lines", () => {
  const m = createModel(dataset());
  const ics = buildIcs(m, "doe-jane", { from: "2026-11-01", to: "2026-12-31" });
  assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\n"));
  assert.ok(ics.trimEnd().endsWith("END:VCALENDAR"));
  assert.ok(ics.includes("DTSTART;TZID=America/Detroit:20261103T060000"));
  assert.ok(ics.includes("DTEND;TZID=America/Detroit:20261107T060000"));
  assert.ok(ics.includes("SUMMARY:Rotation: OPSC"));
  for (const line of ics.split("\r\n")) assert.ok(new TextEncoder().encode(line).length <= 75, line);
});

test("\"PAT\" in a name cell becomes that day's PAT resident", () => {
  const ds = dataset();
  // 11/3: the call sheet has Van Tran on PAT; the sheet's PAT box is empty.
  setDaily(ds, "2026-11-03", { rooms: [{ or: "5", surgeon: "Surgeon A", staff: "Doe", breaks: "PAT" }] });
  // 11/5: Van Tran is on vacation and Garcia-Lopez covers PAT (bold on the call sheet).
  setDaily(ds, "2026-11-05", { rooms: [{ or: "7", surgeon: "Surgeon B", staff: "Lee", breaks: "PAT" }] });
  const m = createModel(ds);
  assert.equal(m.daily("2026-11-03").rooms[0].breakIds[0].id, "van-tran-kim");
  assert.equal(m.daily("2026-11-05").rooms[0].breakIds[0].id, "garcia-lopez-maria");
  assert.equal(m.day("garcia-lopez-maria", "2026-11-05").roles[0].kind, "breaks");
});

test("the sheet's own PAT box wins over the call sheet", () => {
  const ds = dataset();
  setDaily(ds, "2026-11-03", { rooms: [{ or: "5", staff: "Doe", breaks: "PAT" }], pat: ["Ortiz"] });
  assert.equal(createModel(ds).daily("2026-11-03").rooms[0].breakIds[0].id, "ortiz-paul");
});

test("saved sheets use reference-list spelling and report what changed", () => {
  const ds = dataset();
  const { daily, changes } = setDaily(ds, "2026-11-03", {
    rooms: [{ or: "5", surgeon: "Surgeon A", staff: "Garsia/Leed", ja: "PO", breaks: "PAT" }, { or: "6", staff: "X" }],
    ob: { mda: "Attending C", residents: ["Outside Resident"] },
  });
  assert.equal(daily.rooms[0].staff, "Garcia-Lopez/Leed");
  assert.equal(daily.rooms[0].ja, "Ortiz");
  assert.equal(daily.rooms[0].breaks, "Van Tran");
  assert.equal(daily.rooms[1].staff, "X");
  assert.deepEqual(daily.ob.residents, ["Outside Resident"]);
  assert.deepEqual(changes.map((c) => `${c.from}>${c.to}`).sort(), ["Garsia>Garcia-Lopez", "PAT>Van Tran", "PO>Ortiz"]);
});

test("PAT resident pulled for breaks stays in PAT", () => {
  const ds = dataset();
  setDaily(ds, "2026-11-03", { rooms: [{ or: "5", surgeon: "Surgeon A", staff: "Doe", breaks: "PAT" }], pat: ["Van Tran"] });
  const m = createModel(ds);
  const d = m.day("van-tran-kim", "2026-11-03");
  assert.equal(d.alsoBreaks, true);
  assert.equal(d.roles[0].kind, "pat");
  assert.equal(m.boardGroup(d), "PAT");
  assert.match(headline(d), /^PAT clinic · breaks OR 5$/);
});

import { parseDirectoryText, buildDirectory, dialDigits } from "../public/core/directory.js";
import { headline, eventClasses } from "../public/core/model.js";

const DIR_TEXT = `## Dialing
Ext 5xxxx = 313-555-xxxx
## Residents
Doe, Jane | 313-555-0101 | Pager 7001
Leed, Ana | 313-555-0102
New, Intern | Pager 80001 | PGY-1
Nobody, Here | 313-555-0199
## Anesthesiologists — Harper
Smith, Alex | Cisco 313-555-0201 | Cell 248-555-0202
Vance, Raj | Cisco 313-555-0203
## Anesthesiologists — Sinai-Grace
Vance, Mira | Cisco 313-555-0204
## Harper OR rooms
OR 5 | Ext 51234
OR 18 | Ext 31234
## OPSC rooms
OPSC OR 2 | 555-0300
## Anesthesia lines
Resident board runner | 313-555-0400
On-call fellow | Pager 9999`;

test("directory: parsing, extensions, rooms, residents and attendings", () => {
  const parsed = parseDirectoryText(DIR_TEXT);
  assert.equal(parsed.warnings.length, 0);
  const added = [];
  const built = buildDirectory(parsed, people, { upsert: (name, cls) => { if (!cls) return null; added.push(`${name}|${cls}`); return "new-intern"; } });
  assert.deepEqual(added, ["New, Intern|PGY-1"]);
  assert.deepEqual(built.unmatched, ["Nobody, Here"]);
  assert.equal(built.people["doe-jane"].numbers[1].kind, "pager");
  const ds = { ...dataset(), directory: built };
  const m = createModel(ds);
  const dir = m.dir;
  assert.equal(m.phone("doe-jane"), "3135550101");
  assert.equal(dir.dial(dir.room(5).numbers[0]), "3135551234");
  assert.equal(dir.dial(dir.room(18).numbers[0]), null); // no rule for 3xxxx
  assert.equal(dir.dial(dir.opscRoom(2).numbers[0]), "3135550300"); // 7 digits get 313
  assert.equal(dir.staff("Vance").name, "Vance, Raj"); // the Harper list wins on a Harper sheet
  assert.equal(dir.staff("Vance", { site: "sinai" }).name, "Vance, Mira");
  assert.equal(dir.staff("Smyth").name, "Smith, Alex");
  assert.equal(dialDigits({ kind: "pager", value: "9999" }, built.dialing), null);
  assert.deepEqual(dir.search("board").map((c) => c.name), ["Resident board runner"]);
  assert.deepEqual(dir.search("1234").map((c) => c.name), ["OR 5", "OR 18"]);
});

test("CA-1 obstetrics is the 11 to 9 rotation: Monday to Friday, 11a-9p", async () => {
  const { normCode, rotationCode } = await import("../public/core/codes.js");
  assert.equal(rotationCode("11 to 9"), "11-9");
  assert.equal(rotationCode("11a-9p"), "11-9");
  assert.equal(normCode("11 to 9"), "11-9");
  assert.equal(normCode("9-Nov"), "11-9"); // Excel's date version of "11-9"
  const ds = {
    people,
    months: { "2026-11": { days: 30, rows: {
      "doe-jane": { rotation: "Obstetrics", days: { 2: {}, 3: { t: "OB" }, 4: { t: "11 to 9" }, 7: {} } },
      "leed-ana": { rotation: "Obstetrics", days: { 2: { t: "OB" } } },
    } } },
    rotations: { "lee-sam": { "2026-12": "Obstetrics" } },
    daily: {}, settings: {},
  };
  const model = createModel(ds);
  for (const date of ["2026-11-02", "2026-11-03", "2026-11-04"]) {
    const d = model.day("doe-jane", date);
    assert.equal(d.code, "11-9", date);
    assert.equal(d.label, "11 to 9");
    assert.equal(d.site, "hutzel");
    assert.deepEqual([d.shifts[0].start, d.shifts[0].end], [660, 1260]);
  }
  assert.equal(model.day("doe-jane", "2026-11-07").status, "off"); // Saturday
  assert.equal(model.rotationFor("doe-jane", "2026-11"), "11 to 9");
  assert.equal(model.rotationFor("lee-sam", "2026-12"), "11 to 9"); // planned month, before the call sheet
  const ca2 = model.day("leed-ana", "2026-11-02");
  assert.equal(ca2.code, "OB"); // CA-2 OB is unchanged
  assert.equal(model.rotationFor("leed-ana", "2026-11"), "Obstetrics");
  const t = model.tonight("2026-11-02");
  assert.deepEqual(t.elevenNine.map((d) => d.pid), ["doe-jane"]);
  assert.deepEqual(t.ob.map((d) => d.pid), ["leed-ana"]);
});

test("directory keeps Cisco phones and personal mobiles apart", async () => {
  const { numberText, parseNumber } = await import("../public/core/directory.js");
  assert.equal(parseNumber("Cell 248-555-0202").label, "Mobile"); // "Cell" and "Mobile" are one kind
  assert.equal(parseNumber("cisco 313-555-0201").label, "Cisco");
  const text = `## Residents
Doe, Jane | Cisco 313-555-0101 | Pager 7001
## Resident mobiles
Doe, Jane | 248-555-0111
Leed, Ana | Mobile 248-555-0112 | Cisco 313-555-0102
## Anesthesiologists — Harper
Smith, Alex | Cisco 313-555-0201
## Anesthesiologists — Harper mobiles
Smith, Alex | 248-555-0202`;
  const built = buildDirectory(parseDirectoryText(text), people);
  assert.deepEqual(built.people["doe-jane"].numbers.map((n) => `${n.label} ${n.value}`), ["Cisco 3135550101", "Pager 7001", "Mobile 2485550111"]);
  assert.equal(built.staff.length, 1); // listed twice, one attending
  assert.deepEqual(built.staff[0].numbers.map((n) => n.label), ["Cisco", "Mobile"]);
  const m = createModel({ ...dataset(), directory: built });
  const ana = m.dir.resident("leed-ana");
  assert.equal(ana.primary.label, "Mobile"); // the mobile is called first
  assert.equal(m.dir.resident("doe-jane").primary.label, "Mobile"); // even when Cisco is listed first
  assert.deepEqual(m.dir.resident("doe-jane").numbers.map((n) => n.label), ["Mobile", "Cisco", "Pager"]);
  assert.equal(m.dir.primary(built.staff[0].numbers).label, "Mobile");
  assert.deepEqual(m.dir.inCallOrder(built.staff[0].numbers).map((n) => n.label), ["Mobile", "Cisco"]); // the default comes first on screen too
  assert.equal(ana.work.label, "Cisco"); // calendar feeds keep to the work phone
  assert.equal(m.dir.workPhone(built.staff[0].numbers).label, "Cisco");
  assert.equal(ana.mobile.value, "2485550112");
  assert.equal(m.phone("leed-ana"), "2485550112");
  assert.equal(numberText(ana.cisco), "Cisco (313) 555-0102");
  assert.equal(numberText(ana.mobile), "Mobile (248) 555-0112");
  assert.deepEqual(m.dir.search("mobile").map((c) => c.name).sort(), ["Ana Leed", "Jane Doe", "Smith, Alex"].sort());
});

const LOGGED_ROWS = [
  ["Rotation on 11/1/2026 ROTATION - PRG-2"],
  ["M", "11/2/2026 6:00 AM", "11/2/2026 4:00 PM", "10", "Rotation Daily Duties & Assignments", "Res", "Res", "11/5/2026 7:51 AM"],
  ["Tu", "11/3/2026 6:00 AM", "11/3/2026 5:30 PM", "11.5", "Rotation Daily Duties & Assignments", "Res", "Res", "Never - See Details"],
  ["W", "11/4/2026 6:00 AM", "11/4/2026 2:30 PM", "8.5", "Rotation Daily Duties & Assignments", "Res", "Res", "Never - See Details"],
  ["Th", "11/5/2026 8:00 AM", "11/5/2026 6:00 PM", "10", "Conference/Didactics", "Res", "Res", "Never - See Details"],
  ["F", "11/6/2026 6:00 PM", "11/7/2026 6:00 AM", "12", "Rotation Daily Duties & Assignments", "Res", "Res", "Never - See Details"],
  ["52"], ["52.00"], ["Export To Excel"],
];

test("logged hours: reads the page however it was copied, and checks the total", async () => {
  const { parseLoggedHours, mergeEntries } = await import("../public/core/logged.js");
  const copies = [
    LOGGED_ROWS.map((r) => r.join("\t")).join("\n"), // the table's tabs survive
    LOGGED_ROWS.flat().join("\n"), // each cell on its own line, as phones tend to copy
    LOGGED_ROWS.flat().join(" "), // one long line
  ];
  for (const copy of copies) {
    const p = parseLoggedHours(copy);
    assert.equal(p.entries.length, 5);
    assert.equal(p.summed, 52);
    assert.equal(p.total, 52);
    assert.equal(p.entries[3].type, "Conference/Didactics");
    assert.equal(p.entries[0].type, "Rotation Daily Duties & Assignments");
    assert.deepEqual([p.entries[4].date, p.entries[4].start, p.entries[4].endDate, p.entries[4].end], ["2026-11-06", 1080, "2026-11-07", 360]);
  }
  assert.equal(parseLoggedHours("Nothing useful here 10/21/2026 7:51 AM").entries.length, 0);

  const first = parseLoggedHours(copies[0]).entries;
  const fixed = parseLoggedHours("M 11/2/2026 6:00 AM 11/2/2026 3:00 PM 9 Rotation").entries;
  const merged = mergeEntries(first, fixed);
  assert.equal(merged.length, 5);
  assert.equal(merged[0].hours, 9); // a corrected day carries through
  const older = parseLoggedHours("M 10/5/2026 6:00 AM 10/5/2026 4:00 PM 10 Rotation").entries;
  assert.equal(mergeEntries(first, older).length, 6); // an older file adds to the record
  const newer = parseLoggedHours("M 12/7/2026 6:00 AM 12/7/2026 4:00 PM 10 Rotation").entries;
  assert.equal(mergeEntries(first, newer).length, 6); // so does a newer one
  const spread = parseLoggedHours(`M 11/2/2026 6:00 AM 11/2/2026 3:00 PM 9 Rotation
F 11/6/2026 6:00 AM 11/6/2026 3:00 PM 9 Rotation`).entries;
  assert.equal(mergeEntries(first, spread).length, 5); // days between the file's first and last stay
  assert.equal(mergeEntries(mergeEntries(first, older), older).length, 6); // the same file twice changes nothing
});

test("logged hours: copies saved by other apps, two entries starting together, and gaps between files", async () => {
  const { parseLoggedHours, mergeRanges, rangesOf, monthlyHistory, actualHours } = await import("../public/core/logged.js");
  // Seconds, a two-digit year, a 24-hour clock, a comma after the date: all the same rows.
  const p = parseLoggedHours(`M\t11/2/26 6:00:00 AM\t11/2/26 4:30:00 PM\t10.5\tRotation Daily Duties
Tu\t11/3/2026, 18:00\t11/4/2026, 06:00\t12\tCall
W\t11/4/2026 6:00 a.m.\t11/4/2026 7:00 a.m.\t1\tConference/Didactics
W\t11/4/2026 6:00 AM\t11/4/2026 2:00 PM\t8\tRotation Daily Duties
W\t11/4/2026 6:00 AM\t11/4/2026 2:00 PM\t8\tRotation Daily Duties
\t\t\t\t1,031.50`);
  assert.deepEqual(p.entries.map((e) => [e.date, e.start, e.endDate, e.end, e.hours]), [
    ["2026-11-02", 360, "2026-11-02", 990, 10.5],
    ["2026-11-03", 1080, "2026-11-04", 360, 12],
    ["2026-11-04", 360, "2026-11-04", 420, 1], // a conference that starts with the shift still counts
    ["2026-11-04", 360, "2026-11-04", 840, 8], // and the same row twice counts once
  ]);
  assert.equal(p.total, 1031.5); // a total written with a comma

  // Two files a month apart: the month between is unknown, not a month off.
  assert.deepEqual(mergeRanges([["2026-10-01", "2026-10-10"]], [["2026-10-11", "2026-10-20"]], [["2026-12-01", "2026-12-05"]]), [["2026-10-01", "2026-10-20"], ["2026-12-01", "2026-12-05"]]);
  assert.deepEqual(rangesOf([{ date: "2026-10-01" }, { date: "2026-10-09" }]), [["2026-10-01", "2026-10-09"]]); // saved before spans were kept
  const ds = fairnessDataset();
  const m = createModel(ds);
  const day = (date, hours) => ({ date, start: 360, endDate: date, end: 360 + hours * 60, hours, type: "Rotation Daily Duties", rotation: "ANES-OR-HAR" });
  const entries = [day("2026-10-05", 10), day("2026-10-06", 10), day("2026-12-01", 11)];
  const actual = actualHours(m, "c", entries, [["2026-10-05", "2026-10-09"], ["2026-12-01", "2026-12-02"]]);
  assert.equal(actual.covers("2026-10-08"), true); // inside a file with no entry: not worked
  assert.equal(actual.covers("2026-11-10"), false); // between files: estimated
  assert.equal(actualHours(m, "c", entries).covers("2026-11-10"), true); // without spans, as before

  // The whole record, month by month.
  const months = monthlyHistory([...entries, { ...day("2026-10-07", 24), type: "Vacation" }], [["2026-10-05", "2026-10-11"], ["2026-12-01", "2026-12-07"]]);
  assert.deepEqual(months.map((x) => [x.month, x.hours, x.days, x.away, x.covered]), [["2026-12", 11, 1, 0, 7], ["2026-10", 20, 2, 1, 7]]);
  assert.equal(months[1].perWeek, null); // six days at work isn't enough to call a week
});

test("logged hours: the export file, vacation, rotations and years with no call sheet", async () => {
  const { parseLoggedHours, compareLogged, hoursByRotation, actualHours } = await import("../public/core/logged.js");
  const row = (w, a, b, hrs, type) => `<tr data-log-id="1" data-sel="0"><td data-chk="1"></td><td data-wkday="1" style="mso-number-format:0\\.00;">${w}</td><td data-sdate="1">${a}</td><td data-edate="1">${b}</td><td data-hrs="1">${hrs}</td><td data-dt="1">${type}</td><td data-src="1">Res</td><td data-apr="1">Res</td><td data-chkdate="1">&nbsp;</td></tr>`;
  const html = `<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML//EN"><html><head><style>td { color: red }</style></head><body><table><thead><tr><th>Start</th><th>End</th></tr></thead><tbody>
<tr><td colspan="9">Rotation on 7/1/2025 WARDS-A - PRG-1</td></tr>
${row("Su", "7/6/2025 7:00 AM", "7/7/2025 7:30 AM", "24.5", "Call")}
${row("W", "7/9/2025 6:00 AM", "7/9/2025 6:00 PM", "12", "Rotation Daily Duties &amp; Assignments")}
${row("Th", "7/10/2025 12:00 AM", "7/11/2025 12:00 AM", "24", "Vacation")}
<tr><td colspan="9">Rotation on 7/14/2025 CLINIC-B - PRG-1</td></tr>
${row("M", "7/14/2025 8:00 AM", "7/14/2025 5:00 PM", "9", "Rotation Daily Duties &amp; Assignments")}
</tbody><tfoot><tr><td>&nbsp;</td><td>69.50</td><td>&nbsp;</td></tr></tfoot></table></body></html>`;
  const p = parseLoggedHours(html);
  assert.equal(p.entries.length, 4);
  assert.equal(p.total, 69.5); // the page's total includes vacation
  assert.equal(p.summed, 69.5);
  assert.equal(p.worked, 45.5); // work doesn't
  assert.equal(p.entries[1].type, "Rotation Daily Duties & Assignments");
  assert.deepEqual(p.entries.map((e) => e.rotation), ["WARDS-A", "WARDS-A", "WARDS-A", "CLINIC-B"]);

  const m = createModel(fairnessDataset()); // this resident has no call sheet in 2025
  const cmp = compareLogged(m, "c", p.entries);
  assert.equal(cmp.noSheet, 2);
  assert.deepEqual(cmp.offDays, []); // no sheet isn't the same as a day off
  assert.deepEqual(cmp.rows.map((r) => [r.label, r.days, r.avg]), [["24-hr call", 1, 24.5]]); // a logged 24 counts anyway

  const wards = hoursByRotation(p.entries).find((r) => r.name === "WARDS-A");
  assert.equal(wards.hours, 36.5); // vacation isn't work

  const actual = actualHours(m, "c", p.entries);
  const week = hoursReport(m, "c", "2025-07-06", "2025-07-12", { actual }).weeks.find((w) => w.start === "2025-07-06");
  assert.equal(week.known, true); // logged days need no call sheet
  assert.equal(week.hours, 36.5);
  assert.equal(week.away, 1);
});

test("logged hours replace the estimate, and your averages shape what's ahead", async () => {
  const { actualHours, compareLogged, outlook, parseLoggedHours } = await import("../public/core/logged.js");
  const ds = fairnessDataset();
  const rows = ds.months["2026-11"].rows;
  for (const day of [2, 3, 4, 5, 9, 10, 11, 12]) rows.c.days[day] = { t: "BA" };
  const m = createModel(ds);
  const text = `M 11/2/2026 6:00 AM 11/2/2026 4:00 PM 10 Rotation Daily Duties
Tu 11/3/2026 6:00 AM 11/3/2026 4:00 PM 10 Rotation Daily Duties
W 11/4/2026 6:00 AM 11/4/2026 4:00 PM 10 Rotation Daily Duties
Th 11/5/2026 8:00 AM 11/5/2026 6:00 PM 10 Conference/Didactics
Sa 11/7/2026 6:00 AM 11/7/2026 2:00 PM 8 Rotation Daily Duties`;
  const { entries } = parseLoggedHours(text);
  const cmp = compareLogged(m, "c", entries);
  assert.equal(cmp.conference, 1); // counted in hours, not in the rotation's average
  assert.deepEqual(cmp.offDays, ["2026-11-07"]); // the sheet shows Saturday off
  assert.deepEqual(cmp.rows.map((r) => [r.label, r.days, r.avg, r.estAvg, r.diff]), [["Basic Anesthesia", 3, 10, 12, -2]]);

  const actual = actualHours(m, "c", entries);
  assert.deepEqual([actual.first, actual.last], ["2026-11-02", "2026-11-07"]);
  assert.equal(actual.learned["rot:Basic Anesthesia"], 10);

  const estimate = hoursReport(m, "c", "2026-11-01", "2026-11-14");
  const real = hoursReport(m, "c", "2026-11-01", "2026-11-14", { actual });
  const week = (rep, start) => rep.weeks.find((w) => w.start === start);
  assert.equal(week(estimate, "2026-11-01").hours, 60); // five 12-hour days on the schedule
  assert.equal(week(real, "2026-11-01").hours, 48); // 10 + 10 + 10 + 10 + 8 as logged; Friday wasn't
  assert.equal(week(estimate, "2026-11-08").hours, 60);
  assert.equal(week(real, "2026-11-08").hours, 50); // the same five days at your 10-hour average
  const view = outlook(real, "2026-11-07", actual);
  assert.equal(view.allLogged, false); // under four weeks logged, so the average leans on estimates
  assert.equal(actual.expected(m.day("d", "2026-11-02")), null); // too few days to guess at a new rotation

  const more = parseLoggedHours(`${text}
M 11/9/2026 6:00 AM 11/9/2026 4:00 PM 10 Rotation Daily Duties
Tu 11/10/2026 6:00 AM 11/10/2026 4:00 PM 10 Rotation Daily Duties
W 11/11/2026 6:00 AM 11/11/2026 4:00 PM 10 Rotation Daily Duties`).entries;
  const later = actualHours(m, "c", more);
  assert.equal(later.usual, 10);
  assert.equal(later.expected(m.day("d", "2026-11-02")), 10); // a new rotation starts from your usual day
});

test("anesthesia techs are one list for every room, and 3xxxx extensions dial", () => {
  const text = `## Dialing
Ext 3xxxx = 313-993-xxxx
## Harper OR rooms
OR 17 | Ext 30001
## Anesthesia techs
Alex | Cisco 313-555-0301
Sam | Cisco 313-555-0302
## Pharmacy
Pharmacy OR | Ext 30002 | Open 6a to 2:15p
## Harper units
2 Maple North | 313-555-0303 | Rooms 2201-2220`;
  const built = buildDirectory(parseDirectoryText(text), people);
  const m = createModel({ ...dataset(), directory: built });
  assert.deepEqual(m.dir.techs().map((t) => t.name), ["Alex", "Sam"]);
  assert.deepEqual(m.dir.search("tech").map((c) => c.name), ["Alex", "Sam"]);
  assert.equal(m.dir.dial(m.dir.room("17").numbers[0]), "3139930001");
  const pharmacy = m.dir.place(/^pharmacy or/i);
  assert.deepEqual(pharmacy.notes, ["Open 6a to 2:15p"]);
  assert.deepEqual(m.dir.place(/^2 maple/i).notes, ["Rooms 2201-2220"]); // a room range is a note, not a number
});

const DIDACTICS = {
  month: "2026-11",
  location: "Main Auditorium",
  zoom: [{ key: "wednesday", label: "Wednesday Zoom", url: "https://example.zoom.us/j/111", phones: ["800-555-0100"], meetingId: "111 222 333", passcode: "4444" }],
  events: [
    { date: "2026-11-04", start: "06:00", end: "06:30", series: "wednesday", kind: "pbld", title: "Problem Based Learning Discussion (PBLD)", people: [{ name: "Dr. Lee", role: "faculty" }], zoom: "wednesday" },
    { date: "2026-11-04", start: "06:30", end: "07:30", series: "wednesday", kind: "grand-rounds", title: "Airway Fires", people: [{ name: "J. DOE", role: "presenter" }], zoom: "wednesday", cme: true },
    { date: "2026-11-03", start: "17:00", end: "18:00", series: "other", kind: "board-review", title: "Review", people: [{ name: "Leed", role: "presenter", topic: "Acid-base" }, { name: "Dr. Smith", role: "moderator" }], virtual: true },
    { date: "2026-11-06", start: "06:10", end: "06:45", series: "friday", kind: "mock-oral", title: "Mock Oral Board Examination", people: [{ name: "Dr. Smith", role: "examiner" }, { name: "Ortiz", role: "examinee", start: "06:00", end: "06:30" }, { name: "KVT", role: "examinee", start: "6:30am", end: "7:00am" }] },
    { date: "2026-11-25", start: "06:00", end: "07:30", series: "wednesday", kind: "none", title: "No Lecture" },
    { date: "2026-12-01", start: "06:00", kind: "lecture", title: "Wrong month" },
  ],
};

test("didactics: cleaning, roster names, assignments, conflicts and the calendar", async () => {
  const { setDidactics } = await import("../lib/dataset.js");
  const { zoomTelHref, eventHeadline, residentsOf, relevantTo, parseClock } = await import("../public/core/didactics.js");
  assert.equal(parseClock("5:00 PM"), 1020);
  assert.equal(parseClock("6:30am"), 390);
  const ds = { ...dataset() };
  const { didactics, changes } = setDidactics(ds, "2026-11", DIDACTICS);
  assert.equal(didactics.events.length, 5); // December row dropped
  assert.deepEqual(changes.map((c) => `${c.from}>${c.to}`).sort(), ["J. DOE>Doe", "KVT>Van Tran"]);
  const m = createModel(ds);
  const D = m.didactics;
  const wed = D.on("2026-11-04");
  assert.equal(eventHeadline(wed[0]), "PBLD · Dr. Lee");
  assert.equal(wed[0].people[0].pid, null); // "Dr. Lee" is faculty, not resident Lee
  assert.equal(eventHeadline(wed[1]), "Grand Rounds: Airway Fires");
  assert.equal(wed[1].place, "Main Auditorium");
  assert.equal(D.on("2026-11-03")[0].place, "Virtual (Zoom)");
  const mock = D.on("2026-11-06")[0];
  assert.deepEqual(residentsOf(mock).map((p) => [p.pid, p.start]), [["ortiz-paul", 360], ["van-tran-kim", 390]]);
  assert.equal(relevantTo(mock, "ortiz-paul"), true);
  assert.equal(relevantTo(mock, "doe-jane"), false); // mock orals only for those examined
  assert.deepEqual(D.forPerson("doe-jane", "2026-11-01", "2026-11-30").map((a) => [a.event.date, a.role]), [["2026-11-04", "presenter"]]);
  assert.equal(D.conflict("leed-ana", "2026-11-03", 1020), "You're on vacation that day");
  assert.equal(zoomTelHref(wed[0].zoomLink), "tel:+18005550100,,111222333%23,,,,*4444%23");
  assert.equal(D.upcoming("2026-11-25", 0).length, 0); // the cancelled week is skipped

  const ics = buildIcs(m, "doe-jane", { from: "2026-11-01", to: "2026-11-30" });
  assert.match(ics, /SUMMARY:You present: Grand Rounds: Airway Fires/);
  assert.match(ics, /SUMMARY:PBLD · Dr. Lee/);
  assert.match(ics, /URL:https:\/\/example.zoom.us\/j\/111/);
  assert.doesNotMatch(ics, /Mock orals/);
  assert.match(buildIcs(m, "ortiz-paul", { from: "2026-11-01", to: "2026-11-30" }), /SUMMARY:Your mock oral · Dr. Smith/);
  assert.doesNotMatch(buildIcs(m, "doe-jane", { from: "2026-11-01", to: "2026-11-30", didactics: false }), /Airway Fires/);

  // Saving the stored month again (as the editor does) keeps everything, slots included.
  const before = JSON.stringify(ds.didactics["2026-11"].events);
  setDidactics(ds, "2026-11", ds.didactics["2026-11"]);
  assert.equal(JSON.stringify(ds.didactics["2026-11"].events), before);
});

test("didactics reader sends the PDF to Claude and returns the parsed schedule", async () => {
  const { readDidacticsPdf } = await import("../lib/didactics-parse.js");
  let sent;
  const client = { beta: { messages: { stream: (params) => { sent = params; return { finalMessage: async () => ({ stop_reason: "end_turn", model: "claude-opus-5-5", usage: {}, parsed_output: DIDACTICS }) }; } } } };
  const out = await readDidacticsPdf({ bytes: new Uint8Array([37, 80, 68, 70]), today: "2026-11-05", residents: [{ last: "Doe", name: "Jane Doe", cls: "CA-1" }], client });
  assert.equal(out.didactics.month, "2026-11");
  assert.equal(sent.model, "claude-opus-5-5");
  assert.equal(sent.output_config.format.type, "json_schema");
  const [doc, text] = sent.messages[0].content;
  assert.deepEqual([doc.type, doc.source.type, doc.source.media_type, doc.source.data], ["document", "base64", "application/pdf", "JVBERg=="]);
  assert.match(text.text, /Doe: Jane Doe, CA-1/);
});

test("people who left: directory cleanup and removing someone", async () => {
  const { setDirectory, removePerson } = await import("../lib/dataset.js");
  const ds = { ...dataset(), people: people.map((p) => ({ ...p })), log: [] };
  // An intern added from an older card, with no schedule anywhere.
  setDirectory(ds, { text: "## Residents\nGone, Former | Pager 80001 | PGY-1\nDoe, Jane | Cisco 313-555-0101" });
  assert.ok(ds.people.some((p) => p.last === "Gone"));
  const s = setDirectory(ds, { text: "## Residents\nDoe, Jane | Cisco 313-555-0101" });
  assert.deepEqual(s.removed, ["Gone, Former"]);
  assert.ok(!ds.people.some((p) => p.last === "Gone"));
  assert.ok(ds.people.some((p) => p.id === "lee-sam")); // not listed, but on the call sheet: kept
  // Removing someone also drops their call-sheet rows, rotations and numbers.
  assert.equal(removePerson(ds, "doe-jane").id, "doe-jane");
  assert.equal(ds.months["2026-11"].rows["doe-jane"], undefined);
  assert.equal(ds.rotations["doe-jane"], undefined);
  assert.equal(ds.directory.people["doe-jane"], undefined);
  assert.equal(createModel(ds).person("doe-jane"), undefined);
  assert.equal(removePerson(ds, "nobody"), null);
});

// Sunday-Saturday in November 2026: the 1st is a Sunday.
function fairnessDataset() {
  const ca1 = (id, last) => ({ id, last, first: "Test", preferred: "Test", cls: "CA-1", canonical: `${last}, Test`, aliases: [] });
  const rows = {
    a: { rotation: "Basic Anesthesia", days: { 2: { t: "BA" }, 7: { t: "H1" }, 13: { t: "BA", f: "C9DAF8" }, 15: { t: "H2" }, 3: { t: "BA", f: "00FF00" } } },
    b: { rotation: "Basic Anesthesia", days: { 1: { t: "NF" }, 2: { t: "NF" }, 3: { t: "NF" }, 4: { t: "NF" }, 5: { t: "NF" }, 6: {} } },
    c: { rotation: "Basic Anesthesia", days: { 2: { t: "BA" } } },
    d: { rotation: "Obstetrics", days: { 2: { t: "11-9" } } },
    e: { rotation: "Elective - Jeopardy", days: { 2: { t: "ELECT-J" } } },
    f: { rotation: "Basic Anesthesia", days: { 9: { f: "FFCFB3" }, 10: { f: "FFCFB3" }, 11: { f: "FFCFB3" }, 12: { f: "FFCFB3" } } },
  };
  return {
    people: ["a", "b", "c", "d", "e", "f"].map((id) => ca1(id, `Res${id.toUpperCase()}`)),
    months: { "2026-11": { rows, days: 30 } },
    daily: {}, settings: {}, rotations: {}, directory: { people: {}, places: [] },
  };
}

test("reading call sheets: colors by family, Friday markers, and the day off after nights", async () => {
  const { fillFamily, normCode } = await import("../public/core/codes.js");
  assert.equal(fillFamily("FFCFB3"), "off");
  assert.equal(fillFamily("A4C2F4"), "call24");
  assert.equal(fillFamily("11EE11"), "late");
  assert.equal(fillFamily("F3F3F3"), null);
  assert.equal(normCode("BA1"), "BA");
  assert.equal(normCode("OB1"), "OB1"); // its own code
  assert.equal(normCode("PEDS"), "CHM");
  const m = createModel(fairnessDataset());
  assert.equal(m.day("b", "2026-11-06").status, "postcall"); // blank Friday after nights
  assert.equal(m.day("a", "2026-11-13").call, "24");
  assert.equal(m.day("f", "2026-11-10").status, "vacation"); // a peach block with nothing written
});

test("fairness: weighted shifts, fair share, grades and who can cover", async () => {
  const { residentLoad, fairnessReport, coverOptions, gradeOf, weightsOf, dayItems, DEFAULT_WEIGHTS } = await import("../public/core/fairness.js");
  const { setFairness } = await import("../lib/dataset.js");
  const ds = fairnessDataset();
  const m = createModel(ds);
  const period = { from: "2026-11-01", to: "2026-11-30" };
  // A Saturday 24 is worth more than a Friday 24.
  assert.ok(DEFAULT_WEIGHTS.sat24 > DEFAULT_WEIGHTS.fri24);
  const a = residentLoad(m, "a", period.from, period.to);
  assert.deepEqual(a.counts, { sat24: 1, fri24: 1, h2sun: 1, late: 1, stack: 2 });
  assert.equal(a.points, 10 + 6 + 6 + 1 + 2 * 2);
  assert.equal(residentLoad(m, "b", period.from, period.to).points, 12.5); // five nights
  // Time on a no-call rotation doesn't count as available.
  assert.equal(residentLoad(m, "d", period.from, period.to).eligible, 0);
  const rep = fairnessReport(m, period);
  const row = (id) => rep.classes[0].rows.find((r) => r.pid === id);
  assert.ok(Math.abs(rep.classes[0].rows.reduce((s, r) => s + r.balance, 0)) < 1e-9); // balances net to zero
  assert.ok(row("a").balance > 0 && row("c").balance < 0);
  assert.equal(row("d").load, null); // nothing to compare
  assert.equal(gradeOf(0.05), "A");
  assert.equal(gradeOf(0.6), "F");
  // Sick on Saturday: backup first, people on nights or no-call rotations left out with a reason.
  const c = coverOptions(m, "a", "2026-11-07", { report: rep });
  assert.equal(c.shift.key, "sat24");
  assert.equal(c.options[0].pid, "e");
  assert.equal(c.options[0].backup, true);
  assert.match(c.blocked.find((b) => b.pid === "d").why, /takes no call/);
  // Nights earlier in the week don't block a Saturday: the ACGME limit is the 4-week average.
  assert.equal(c.options.find((o) => o.pid === "b").projected, 78);
  // Editing the points changes the score; bad values are ignored.
  setFairness(ds, { weights: { sat24: 20, late: "x" } });
  const m2 = createModel(ds);
  assert.equal(weightsOf(m2).sat24, 20);
  assert.equal(weightsOf(m2).late, 1);
  assert.deepEqual(dayItems(m2.day("a", "2026-11-07"), weightsOf(m2)), [{ key: "sat24", pts: 20 }]);
});

test("someone only on older sheets leaves the roster but keeps their history", async () => {
  const { mergeCallWorkbook } = await import("../lib/dataset.js");
  assert.equal(typeof mergeCallWorkbook, "function");
  const ds = fairnessDataset();
  ds.months["2026-10"] = { rows: { z: { rotation: "VA", days: { 5: { t: "VA" } } } }, days: 31 };
  ds.people.push({ id: "z", last: "ResZ", first: "Test", preferred: "Test", cls: "CA-1", former: true, canonical: "ResZ, Test", aliases: [] });
  const m = createModel(ds);
  assert.ok(!m.people.some((p) => p.id === "z"));
  assert.ok(!m.roster("2026-11-02").some((d) => d.pid === "z"));
  assert.equal(m.person("z").last, "ResZ");
  assert.equal(m.day("z", "2026-10-05").code, "VA");
});

test("the jeopardy resident is first for any class; everyone else stays in their class", async () => {
  const { coverOptions } = await import("../public/core/fairness.js");
  const ds = fairnessDataset();
  ds.people.find((p) => p.id === "e").cls = "CA-3";
  ds.people.find((p) => p.id === "c").cls = "CA-2";
  const c = coverOptions(createModel(ds), "a", "2026-11-07");
  assert.equal(c.options[0].pid, "e");
  assert.equal(c.options[0].cls, "CA-3");
  assert.ok(!c.options.some((o) => o.pid === "c")); // a CA-2 doesn't cover a CA-1
  const wide = coverOptions(createModel(ds), "a", "2026-11-07", { allClasses: true });
  assert.ok(wide.options.some((o) => o.pid === "c"));
});

test("a Friday late day scores on its own, because it runs into the weekend", async () => {
  const { dayItems, DEFAULT_WEIGHTS, WEIGHT_ROWS, COLUMNS } = await import("../public/core/fairness.js");
  const { SURVEY_ROWS } = await import("../public/core/survey.js");
  assert.ok(DEFAULT_WEIGHTS.lateFri > DEFAULT_WEIGHTS.late);
  const late = (dow) => ({ status: "work", late: true, dow, shifts: [], roles: [] });
  assert.deepEqual(dayItems(late(5), DEFAULT_WEIGHTS).map((i) => i.key), ["lateFri"]);
  assert.deepEqual(dayItems(late(4), DEFAULT_WEIGHTS).map((i) => i.key), ["late"]);
  assert.ok(SURVEY_ROWS.some(([key]) => key === "lateFri")); // residents rate it separately
  assert.ok(WEIGHT_ROWS.some(([key]) => key === "lateFri")); // admins can change it
  assert.deepEqual(COLUMNS.find(([key]) => key === "late")[2], ["late", "lateFri"]); // tables still show one Late column
});

test("reminders: one at a time, for residents who haven't done it, and Later comes back", async () => {
  const { nextReminder, pendingReminders, snoozeReminder } = await import("../public/core/reminders.js");
  const today = "2026-11-07";
  assert.deepEqual(pendingReminders({ cls: "CA-1" }), ["hours", "rate"]);
  assert.deepEqual(pendingReminders({ cls: "CA-1", hasHours: true }), ["rate"]);
  assert.deepEqual(pendingReminders({ cls: "CA-1", hasHours: true, hasRated: true }), []);
  assert.deepEqual(pendingReminders({ cls: "PGY-1" }), []);
  assert.deepEqual(pendingReminders({}), []); // nobody picked yet
  const both = ["hours", "rate"];
  assert.equal(nextReminder(both, {}, today), "hours");
  const later = snoozeReminder({}, "hours", today);
  assert.equal(later.hours, "2026-11-10");
  assert.equal(nextReminder(both, later, today), "rate"); // the other one takes its turn
  assert.equal(nextReminder(["hours"], later, "2026-11-09"), null);
  assert.equal(nextReminder(["hours"], later, "2026-11-10"), "hours"); // and it comes back
});

test("a breaks day is lighter and ends early; someone pulled from their post keeps their day", async () => {
  const { dayItems, DEFAULT_WEIGHTS } = await import("../public/core/fairness.js");
  const ds = fairnessDataset();
  ds.months["2026-11"].rows.c.rotation = "PAT";
  ds.months["2026-11"].rows.c.days[3] = { t: "PAT" };
  ds.months["2026-11"].rows.a.days[3] = { t: "BA" };
  ds.daily["2026-11-03"] = { date: "2026-11-03", rooms: [{ or: "1", staff: "X", ja: "", breaks: "ResA" }, { or: "2", staff: "X", ja: "", breaks: "PAT" }], opsc: {}, ob: {}, pat: [], night: [] };
  const m = createModel(ds);
  const giver = m.day("a", "2026-11-03");
  assert.equal(giver.breaksDay, true);
  assert.equal(giver.shifts[0].end, 900); // done by 3p
  assert.ok(DEFAULT_WEIGHTS.breaks < 0);
  assert.deepEqual(dayItems(giver, DEFAULT_WEIGHTS), [{ key: "breaks", pts: DEFAULT_WEIGHTS.breaks }]);
  const post = m.day("c", "2026-11-03");
  assert.equal(post.alsoBreaks, true);
  assert.deepEqual(dayItems(post, DEFAULT_WEIGHTS), [{ key: "breaks", pts: 0 }]); // counted, not scored
});

test("AP in the Breaks column means the most senior on Acute Pain who isn't on a call shift", () => {
  const ds = fairnessDataset();
  const cls = { a: "CA-1", c: "CA-2", e: "CA-3" };
  for (const p of ds.people) if (cls[p.id]) p.cls = cls[p.id];
  for (const id of Object.keys(cls)) {
    ds.months["2026-11"].rows[id].rotation = "Acute Pain";
    ds.months["2026-11"].rows[id].days[3] = { t: "AP" };
  }
  const sheet = { date: "2026-11-03", rooms: [{ or: "1", staff: "X", ja: "", breaks: "AP" }], opsc: {}, ob: {}, pat: [], night: [] };
  ds.daily["2026-11-03"] = sheet;
  let m = createModel(ds);
  assert.equal(m.day("e", "2026-11-03").alsoBreaks, true); // the CA-3 keeps their post
  assert.equal(m.day("a", "2026-11-03").roles.some((r) => r.kind === "breaks"), false);

  ds.months["2026-11"].rows.e.days[3] = { t: "10-7" };
  m = createModel(ds);
  assert.equal(m.day("e", "2026-11-03").call, "10-7");
  assert.equal(m.day("e", "2026-11-03").code, "AP");
  assert.equal(m.day("e", "2026-11-03").roles.some((r) => r.kind === "breaks"), false);
  assert.equal(m.day("c", "2026-11-03").alsoBreaks, true); // next most senior
});

test("after a 24: a blank day is post-call, and anything listed is flagged, not a 36-hour shift", () => {
  const ds = fairnessDataset();
  const days = { 6: { t: "BA", f: "C9DAF8" }, 7: { t: "SIM" } };
  ds.months["2026-11"].rows.c.days = days;
  ds.months["2026-11"].rows.f.days = { 1: { t: "H1" } };
  const m = createModel(ds);
  assert.equal(m.day("f", "2026-11-02").status, "postcall");
  const rep = hoursReport(m, "c", "2026-11-01", "2026-11-14");
  assert.ok(!rep.flags.some((f) => f.rule === "6.22"));
  assert.ok(rep.flags.some((f) => f.rule === "postcall" && /SIM/.test(f.text)));
});

test("ACGME: rolling limits use the 4-week window", () => {
  const ds = fairnessDataset();
  const week = {};
  // In-house call every other night for four weeks is over the every-third-night limit.
  for (let d = 1; d <= 28; d += 2) week[d] = { t: "H1" };
  ds.months["2026-11"].rows.c.days = week;
  const rep = hoursReport(createModel(ds), "c", "2026-11-01", "2026-11-30");
  assert.ok(rep.flags.some((f) => f.rule === "6.27" && f.level === "gap"));
  // A single heavy week is a warning, not a broken limit.
  assert.ok(rep.flags.filter((f) => f.rule === "week").every((f) => f.level === "warn"));
});

test("years stay apart: class comes from that year's list, rotators and interns aren't scored", async () => {
  const { fairnessReport, rosterOf, academicYears, yearRange } = await import("../public/core/fairness.js");
  const ds = fairnessDataset();
  ds.months["2026-06"] = { days: 30, rows: { a: { cls: "PGY-1", rotation: "", days: { 3: { t: "H" } } }, visitor: { cls: "CA-3", rotation: "Obstetrics", days: {} } } };
  ds.people.push({ id: "visitor", last: "Visitor", first: "Test", preferred: "Test", cls: "CA-3", former: true, canonical: "Visitor, Test", aliases: [] });
  ds.rosters = { 2026: { a: "CA-1", b: "CA-1", c: "CA-1" }, 2025: { b: "CA-3" } };
  const m = createModel(ds);
  assert.deepEqual(academicYears(m), [2026, 2025]);
  assert.equal(rosterOf(m, 2025).visitor, undefined);
  assert.equal(m.classAt("a", "2026-06"), "PGY-1");
  assert.equal(m.classAt("a", "2026-11"), "CA-1");
  assert.equal(fairnessReport(m, yearRange(m, "2026-11-06", 2026)).classes[0].rows.length, 3);
  assert.deepEqual(yearRange(m, "2026-11-06", 2025), { from: "2025-07-01", to: "2026-06-30" });
});

test("sheets write holidays and names many ways", async () => {
  const { sameName, splitName } = await import("../public/core/names.js");
  const { isHolidayText, normCode } = await import("../public/core/codes.js");
  assert.ok(sameName(splitName("Smith Jones, Alexander"), splitName("Smith, Alexandor")));
  assert.ok(!sameName(splitName("Smith, Adam"), splitName("Smith, Betty")));
  for (const t of ["HOLIDAY", "HOLIDA", "Holiday", "LABOR **  DAY **   HOL IDAY"]) assert.ok(isHolidayText(t), t);
  assert.ok(!isHolidayText("H1"));
  assert.equal(normCode("post call"), "PC");
  assert.equal(normCode("OSPC"), "OPSC");
  assert.equal(normCode("ITE-H1"), "H1");
  const ds = fairnessDataset();
  const rows = ds.months["2026-11"].rows;
  "HOLIDAY".split("").slice(0, 6).forEach((ch, i) => { rows["abcdef"[i]].days[26] = { t: ch }; });
  const m = createModel(ds);
  assert.ok(m.holidays("2026-11").has(26));
  assert.equal(m.day("a", "2026-11-26").status, "holiday");
});

test("minimums are typed in, saved and checked against the day", async () => {
  const { setFairness } = await import("../lib/dataset.js");
  const { serviceCoverage, shortOn } = await import("../public/core/fairness.js");
  const ds = fairnessDataset();
  ds.fairness = {};
  ds.log = [];
  setFairness(ds, { weights: { breaks: -2 } });
  setFairness(ds, { minimums: { Obstetrics: { "CA-1": "2", "CA-2": "" }, "Acute Pain": { "CA-1": "1" } } });
  assert.equal(ds.fairness.weights.breaks, -2); // saving one kind leaves the other alone
  assert.deepEqual(ds.fairness.minimums, { Obstetrics: { "CA-1": 2 }, "Acute Pain": { "CA-1": 1 } });
  const m = createModel(ds);
  assert.deepEqual(shortOn(m, "2026-11-02").map((x) => [x.group, x.have, x.min]), [["Obstetrics", 1, 2], ["Acute Pain", 0, 1]]);
  const row = serviceCoverage(m, "2026-11").services.find((x) => x.group === "Acute Pain");
  assert.equal(row.min, 1);
  assert.equal(row.zero.length, 20); // 21 weekdays, less Thanksgiving
});

test("shift ratings: combined only, and small groups stay hidden", async () => {
  const { cleanScores, summarizeSurvey, SURVEY_ROWS } = await import("../public/core/survey.js");
  assert.deepEqual(cleanScores({ fri24: "7", nope: 3, late: 99, nf: "", sat24: 12 }), { fri24: 7, late: 15, sat24: 12 });
  assert.equal(SURVEY_ROWS[0][0], "sat24"); // residents rate the Saturday 24 too; some find it worse than others
  assert.ok(!SURVEY_ROWS.some(([key]) => key === "stack"));
  assert.deepEqual(summarizeSurvey([8, 12, 14].map((sat24) => ({ cls: "CA-1", scores: { sat24 } }))).shifts.sat24, { n: 3, median: 12, low: 8, high: 14, classes: { "CA-1": 12 } });
  const res = summarizeSurvey([
    { cls: "CA-1", scores: { fri24: 4 } }, { cls: "CA-1", scores: { fri24: 6 } }, { cls: "CA-1", scores: { fri24: 8 } },
    { cls: "CA-3", scores: { fri24: 10 } }, { cls: "CA-2", scores: {} },
  ]);
  assert.equal(res.count, 4);
  assert.deepEqual(res.shifts.fri24, { n: 4, median: 7, low: 4, high: 10, classes: { "CA-1": 6 } });
  // One or two answers would be someone's own, so they stay hidden.
  assert.deepEqual(summarizeSurvey([{ cls: "CA-1", scores: { fri24: 4 } }, { cls: "CA-1", scores: { fri24: 6 } }]).shifts, {});
});

test("the weekly call pattern: 24s on Fri/Sat, 12s on Sat/Sun, nights Sun-Thu; anything else is flagged", async () => {
  const { dayItems, DEFAULT_WEIGHTS, WEIGHT_ROWS } = await import("../public/core/fairness.js");
  const { isFixedHoliday } = await import("../public/core/dates.js");
  const keys = WEIGHT_ROWS.map(([k]) => k);
  for (const gone of ["sun24", "wk24", "h2wk"]) assert.ok(!keys.includes(gone)); // shifts that don't exist
  const shift = (call, dow) => dayItems({ status: "work", call, dow, roles: [] }, DEFAULT_WEIGHTS)[0].key;
  assert.equal(shift("24", 5), "fri24");
  assert.equal(shift("H1", 6), "sat24");
  assert.equal(shift("H1", 0), "sat24"); // the Sunday of a holiday weekend counts like a Saturday
  assert.equal(shift("H2", 6), "h2sat");
  assert.equal(shift("H2", 1), "h2sun"); // a holiday Monday counts like a Sunday
  // Labor Day, Memorial Day, Thanksgiving and observed fixed holidays.
  assert.ok(isFixedHoliday("2026-09-07") && isFixedHoliday("2026-05-25") && isFixedHoliday("2026-11-26") && isFixedHoliday("2026-07-03"));
  assert.ok(!isFixedHoliday("2026-09-14") && !isFixedHoliday("2026-05-18"));
  // H1 typed on a Tuesday is flagged; on a holiday weekend it isn't.
  const ds = fairnessDataset();
  ds.months["2026-11"].rows.c.days[10] = { t: "H1" }; // Tuesday
  ds.months["2026-11"].rows.c.days[29] = { t: "H1" }; // Sunday after Thanksgiving week: not near a holiday
  ds.months["2026-11"].rows.c.days[27] = { t: "H2" }; // Friday after Thanksgiving: next to a holiday
  const m = createModel(ds);
  assert.equal(dayGaps(m, "2026-11-10").filter((g) => g.kind === "pattern").length, 1);
  assert.match(dayGaps(m, "2026-11-10").find((g) => g.kind === "pattern").title, /only runs Friday and Saturday/);
  assert.equal(dayGaps(m, "2026-11-29").filter((g) => g.kind === "pattern").length, 1);
  assert.equal(dayGaps(m, "2026-11-27").filter((g) => g.kind === "pattern").length, 0);
  assert.equal(m.day("c", "2026-11-26").status, "holiday"); // a blank Thanksgiving column
});

test("the alert says which day and where you are", async () => {
  const { dailyAlert, dayWord, shouldAlert } = await import("../public/core/alerts.js");
  assert.equal(dayWord("2026-11-10", "2026-11-09"), "Tomorrow's");
  assert.equal(dayWord("2026-11-09", "2026-11-09"), "Today's");
  assert.equal(dayWord("2026-11-16", "2026-11-13"), "Monday's"); // posted Friday for Monday
  assert.equal(shouldAlert("2026-11-08", "2026-11-09"), false); // never for a past day
  const ds = fairnessDataset();
  ds.daily["2026-11-02"] = { date: "2026-11-02", rooms: [{ or: "4", surgeon: "Surgeon", mda: "Quill/Sable", staff: "ResA", ja: "", breaks: "" }], opsc: {}, ob: {}, pat: [], night: [] };
  const m = createModel(ds);
  const a = dailyAlert(m, "2026-11-02", "a", "2026-11-01");
  // The MDAs, not the surgeon; no Egress tab, so no board runner line.
  assert.deepEqual(a, { title: "Tomorrow's OR schedule is posted", body: "You're in OR 4 with Quill and Sable.", url: "/#/day/2026-11-02", tag: "daily-2026-11-02" });
  assert.equal(dailyAlert(m, "2026-11-02", "b", "2026-11-01"), null); // on night float: the day's rooms aren't theirs
  assert.equal(dailyAlert(m, "2026-11-02", null, "2026-11-01").body, "Tap to see the rooms and who's where.");
});

test("reminders include alerts, for interns too, only where they can be turned on", async () => {
  const { pendingReminders } = await import("../public/core/reminders.js");
  assert.deepEqual(pendingReminders({ cls: "CA-2", hasHours: true, hasRated: true, alerts: "off" }), ["alerts"]);
  assert.deepEqual(pendingReminders({ cls: "PGY-1", alerts: "install" }), ["alerts"]);
  assert.deepEqual(pendingReminders({ cls: "PGY-1", alerts: "unsupported" }), []);
  assert.deepEqual(pendingReminders({ cls: "CA-1", alerts: "on" }), ["hours", "rate"]);
});

test("chiefs: burnout signals, next month's targets, and logged hours", async () => {
  const { burnoutWatch, planMonth, loggedSummary, loggedPerWeek, rotationHours, nudgeText } = await import("../public/core/chief.js");
  const { fairnessReport, DEFAULT_WEIGHTS } = await import("../public/core/fairness.js");
  // Resident a works every day for two weeks, with a Saturday 24 and a Sunday 12.
  const ds = fairnessDataset();
  for (let d = 1; d <= 21; d++) ds.months["2026-11"].rows.a.days[d] ||= { t: "BA" };
  ds.months["2026-11"].rows.a.days[14] = { t: "H1" };
  ds.months["2026-11"].rows.a.days[21] = { t: "H1" };
  ds.months["2026-11"].rows.a.days[22] = { t: "H2" };
  for (const id of ["c", "e", "f"]) for (let d = 2; d <= 20; d++) if (![7, 8, 14, 15].includes(d)) ds.months["2026-11"].rows[id].days[d] ||= { t: "BA" };
  ds.rotations = { d: { "2026-12": "Obstetrics" } }; // from the annual schedule
  const m = createModel(ds);
  const watch = burnoutWatch(m, "2026-11-22");
  const a = watch.find((w) => w.pid === "a");
  assert.equal(watch[0].pid, "a"); // the most worn down comes first
  assert.ok(a.signals.some((s) => /heavy calls/.test(s.text)));
  assert.ok(a.signals.some((s) => /days in a row/.test(s.text)));
  assert.ok(a.score >= 2);
  // Logged hours replace the estimate when they're current.
  const entries = [];
  for (let i = 0; i < 28; i++) entries.push({ date: addDaysT("2026-10-26", i), start: 360, endDate: addDaysT("2026-10-26", i), end: 1200, hours: 11, type: "Duty Hours", rotation: "TEST ROT" });
  const s = loggedSummary(entries, "2026-11-22");
  assert.equal(Math.round(s.avg4), 77);
  assert.equal(s.stale, false);
  assert.equal(Math.round(loggedPerWeek(entries, "2026-10-27", "2026-11-20")), 77);
  const withLogged = burnoutWatch(m, "2026-11-22", { shared: { c: entries } }).find((w) => w.pid === "c");
  assert.ok(withLogged.signals.some((x) => x.level === "high" && /logged/.test(x.text)));
  assert.deepEqual(rotationHours({ c: entries }).map((r) => [r.name, Math.round(r.median)]), [["TEST ROT", 77]]);
  // Next month: whoever is under their share should carry more, no-call rotations carry none.
  const rep = fairnessReport(m, { from: "2026-11-01", to: "2026-11-30" });
  const plan = planMonth(m, "2026-11-22", rep, { watch });
  assert.equal(plan.month, "2026-12");
  const rows = plan.classes[0].rows;
  const ra = rows.find((r) => r.pid === "a"), rc = rows.find((r) => r.pid === "c");
  assert.ok(ra.target < rc.target);
  assert.ok(ra.easy.length > 0); // flagged by the burnout watch
  assert.equal(rows.find((r) => r.pid === "d").callable, false); // Obstetrics
  assert.equal(nudgeText(10, DEFAULT_WEIGHTS), "About 1 Saturday 24 more than average");
  assert.equal(nudgeText(-6, DEFAULT_WEIGHTS), "About 1 Friday 24 fewer than average");
  assert.equal(nudgeText(1, DEFAULT_WEIGHTS), "About average");
});

function addDaysT(date, n) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

test("requests: shifts to swap, and the emails for a swap, a sick call and no-call days", async () => {
  const R = await import("../public/core/requests.js");
  const m = createModel(fairnessDataset());
  // Nights are one piece; a regular day isn't something to swap.
  assert.deepEqual(R.shiftBlock(m, "b", "2026-11-02"), { date: "2026-11-02", end: "2026-11-05", label: "Night float", kind: "NF" });
  assert.equal(R.shiftBlock(m, "c", "2026-11-02"), null);
  assert.deepEqual(R.upcomingShifts(m, "a", "2026-11-01").map((b) => [b.date, b.label]),
    [["2026-11-03", "Late day (until 6p)"], ["2026-11-07", "24-hr call (H1)"], ["2026-11-13", "24-hr call"], ["2026-11-15", "12-hr call (H2)"]]);
  assert.equal(R.lc("Night float"), "night float");
  assert.equal(R.lc("12-hr call (H2)"), "12-hr call (H2)");
  // A trade, agreed: both shifts in the email, to the schedule's inbox, signed by both.
  const req = { pid: "a", ...R.shiftBlock(m, "a", "2026-11-07"), agreed: { pid: "c", date: "2026-11-15", end: "2026-11-15", label: "12-hr call (H2)" } };
  const e = R.swapEmail(m, req);
  assert.equal(e.subject, "Call swap: ResA ↔ ResC, Sat 11/7 and Sun 11/15");
  assert.match(e.body, /• Sat, November 7, 24-hr call \(H1\): Test ResC will cover for Test ResA/);
  assert.match(e.body, /• Sun, November 15, 12-hr call \(H2\): Test ResA will cover for Test ResC/);
  assert.match(e.body, /have agreed to trade call/);
  assert.match(e.body, /Test ResA and Test ResC$/);
  const link = R.mailto(e.subject, e.body);
  assert.ok(link.startsWith("mailto:dmc.ane.sch@gmail.com?subject="));
  assert.ok(link.includes("%0D%0A")); // line breaks mail apps understand
  // Sick call: the Jeopardy resident is found and named in the email.
  assert.deepEqual(R.jeopardyOn(m, "2026-11-02").map((d) => d.pid), ["e"]);
  const sick = R.sickEmail(m, "a", "2026-11-03", { jeopardy: ["e"] });
  assert.equal(sick.subject, "Sick call: Test ResA, Tue 11/3");
  assert.match(sick.body, /I was scheduled for Late day \(until 6p\), Basic Anesthesia\./);
  assert.match(sick.body, /reached out to Test ResE \(Jeopardy\)/);
  assert.match(R.sickText(m, "a", "2026-11-03", "2026-11-02", "e"), /^Hi Test, I'm sick and can't work tomorrow \(Tue 11\/3\)\./);
  // No-call days: Friday to Sunday, each weekend split at the month's edges, reasons in the email.
  assert.deepEqual(R.weekendsOf("2026-11")[0].days, ["2026-11-01"]);
  assert.deepEqual(R.weekendsOf("2026-12")[0].days, ["2026-12-04", "2026-12-05", "2026-12-06"]);
  assert.equal(R.noCallMonth("2026-11-20"), "2026-12");
  const nc = R.noCallEmail(m, "a", "2026-12", { "2026-12-05": "Wedding", "2026-12-06": "Other", "2027-01-02": "Travel" }, "Out of state");
  assert.equal(nc.subject, "No-call request, December 2026: Test ResA (CA-1)");
  assert.match(nc.body, /• Sat, December 5: Wedding\n• Sun, December 6\n\nOut of state/);
  assert.ok(!nc.body.includes("January")); // only that month's days
  assert.match(R.noCallEmail(m, "a", "2026-12", {}).body, /don't have any no-call requests/);
});

test("a blank day after night float is off, even across the end of a month", () => {
  const person = { id: "a", last: "Ana", first: "T", preferred: "T", cls: "CA-1" };
  const model = createModel({ people: [person], daily: {}, settings: {}, directory: { people: {}, places: [] }, months: {
    "2026-04": { days: 30, rows: { a: { rotation: "Basic Anesthesia", days: { 30: { t: "NF" } } } } },
    "2026-05": { days: 31, rows: { a: { rotation: "Basic Anesthesia", days: { 4: { t: "BA" } } } } },
  } });
  assert.equal(model.day("a", "2026-05-01").status, "postcall");
});

test("saving a daily sheet keeps marks that aren't people", () => {
  const ds = { people, months: {}, daily: {}, settings: {}, directory: { people: {}, places: [] } };
  setDaily(ds, "2026-11-03", { rooms: [
    { or: "1", surgeon: "A", staff: "TBD", ja: "Same team" },
    { or: "2", surgeon: "B", staff: "Lee/X" },
    { or: "3", surgeon: "C", staff: "X" },
  ], night: ["Doe", "TBD"] });
  const saved = ds.daily["2026-11-03"];
  assert.equal(saved.rooms[0].staff, "TBD");
  assert.equal(saved.rooms[0].ja, "Same team");
  assert.equal(saved.rooms[1].staff, "Lee/X");
  assert.equal(saved.rooms[2].staff, "X");
  assert.deepEqual(saved.night, ["Doe", "TBD"]);
});

test("settings: a blank time falls back to the default instead of breaking every shift", async () => {
  const { setSettings } = await import("../lib/dataset.js");
  const ds = { settings: {}, log: [] };
  setSettings(ds, { dayHours: [null, 1080], lateEnd: null, codeHours: { PAT: [420, 960], BAD: [null, 5] }, staffing: [] });
  assert.equal(ds.settings.dayHours, undefined);
  assert.equal(ds.settings.lateEnd, undefined);
  assert.deepEqual(ds.settings.codeHours, { PAT: [420, 960] });
});

test("logged hours: fewer than four weeks gives no 4-week average, and sick days count as away", async () => {
  const { loggedSummary } = await import("../public/core/chief.js");
  const { actualHours } = await import("../public/core/logged.js");
  const day = (date, hours, type = "Clinical") => ({ date, start: 360, endDate: date, end: 1080, hours, type, rotation: "" });
  const week = ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06"].map((d) => day(d, 14));
  assert.equal(loggedSummary(week, "2026-11-06").avg4, null); // 70 hours in one week isn't 17.5 a week
  const month = Array.from({ length: 28 }, (_, i) => day(`2026-10-${String(i + 1).padStart(2, "0")}`, 10));
  assert.equal(Math.round(loggedSummary(month, "2026-10-28").avg4), 70);
  const model = createModel({ people, months: {}, daily: {}, settings: {}, directory: { people: {}, places: [] } });
  assert.ok(actualHours(model, "doe-jane", [...week, day("2026-11-09", 8, "Sick Leave")]).away.has("2026-11-09"));
});

test("alert wording reads properly inside a sentence", async () => {
  const { dayInSentence, dayWord } = await import("../public/core/alerts.js");
  assert.equal(dayInSentence("2026-11-09", "2026-11-08"), "tomorrow");
  assert.equal(dayInSentence("2026-11-16", "2026-11-13"), "Monday");
  assert.equal(dayWord("2026-11-09", "2026-11-08"), "Tomorrow's");
  assert.match(dayWord("2026-11-30", "2026-11-08"), /^The Mon 11\/30$/);
});

test("the fairness roster leaves out anyone an admin hid", async () => {
  const { rosterOf } = await import("../public/core/fairness.js");
  const hidden = people.map((p) => (p.id === "lee-sam" ? { ...p, hidden: true } : p));
  const model = createModel({ people: hidden, months: {}, daily: {}, settings: {}, directory: { people: {}, places: [] }, rosters: { 2026: { "doe-jane": "CA-1", "lee-sam": "CA-1" } } });
  assert.deepEqual(Object.keys(rosterOf(model, 2026)), ["doe-jane"]);
});

function weekendData() {
  // November 2026: Saturdays are the 7th, 14th, 21st and 28th.
  const rows = {
    a: { rotation: "Basic Anesthesia", days: { 6: { t: "BA", f: "C9DAF8" }, 14: { t: "H1" }, 22: { t: "H2" }, 27: { t: "Vac" }, 28: { t: "Vac" }, 29: { t: "Vac" }, 30: { t: "Vac" } } },
    b: { rotation: "Basic Anesthesia", days: { 8: { t: "NF" } } },
    c: { rotation: "Cardiac", days: { 7: { f: "FF00FF" }, 14: { t: "H2" } } },
    d: { rotation: "Obstetrics", days: { 21: { t: "H2" } } },
  };
  const person = (id) => ({ id, last: id.toUpperCase(), first: "T", preferred: "T", cls: "CA-1" });
  return { people: ["a", "b", "c", "d"].map(person), months: { "2026-11": { days: 30, rows } }, daily: {}, settings: {}, directory: { people: {}, places: [] } };
}

test("golden weekends: only both days truly free", async () => {
  const { weekendsFor, goldenSummary, busyReason } = await import("../public/core/daysoff.js");
  const model = createModel(weekendData());
  assert.equal(busyReason(model, "a", "2026-11-07"), "Post-call"); // the sheet leaves it blank after a Friday 24
  const list = weekendsFor(model, "a", "2026-11-01", "2026-11-30");
  assert.deepEqual(list.map((w) => [w.sat, w.golden]), [["2026-11-07", false], ["2026-11-14", false], ["2026-11-21", false], ["2026-11-28", true]]);
  assert.deepEqual(list[0].why, ["Sat: Post-call"]);
  assert.deepEqual(list[1].why, ["Sat: 24-hr call", "Sun: Post-call"]);
  assert.equal(list[3].vacation, true);
  assert.equal(weekendsFor(model, "b", "2026-11-07", "2026-11-08")[0].golden, false); // Sunday night float
  assert.equal(weekendsFor(model, "c", "2026-11-07", "2026-11-08")[0].golden, false); // cardiac home call
  const s = goldenSummary(model, "b", "2026-11-10");
  assert.equal(s.past, 0);
  assert.equal(s.next.sat, "2026-11-14");
  assert.equal(s.ahead, 3);
  assert.equal(weekendsFor(model, "b", "2026-12-01", "2026-12-31").length, 0); // no call sheet, no claim
});

test("off together: everyone free, whole weekends marked, and who's the one holding it up", async () => {
  const { sharedOff } = await import("../public/core/daysoff.js");
  const model = createModel(weekendData());
  const two = sharedOff(model, ["b", "d"], "2026-11-13", "2026-11-22");
  assert.deepEqual(two.runs.map((r) => [r.from, r.to, r.wholeWeekend]), [["2026-11-14", "2026-11-15", true], ["2026-11-22", "2026-11-22", false]]); // d works the 21st
  const three = sharedOff(model, ["a", "b", "c"], "2026-11-14", "2026-11-22");
  assert.deepEqual(three.runs.map((r) => r.from), ["2026-11-21"]);
  assert.deepEqual(three.almost.find((x) => x.date === "2026-11-22"), { date: "2026-11-22", pid: "a", why: "12-hr call" });
});

// A made-up year for the occasion rules: "a" is a CA-3, "b" a CA-1, "c" a CA-2.
function yearData() {
  const month = (days, rows) => ({ days, rows });
  const row = (rotation, days = {}) => ({ rotation, days });
  const span = (from, to, t) => Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [from + i, { t }]));
  return {
    people: [["a", "CA-3"], ["b", "CA-1"], ["c", "CA-2"]].map(([id, cls]) => ({ id, last: id.toUpperCase(), first: "Tess", preferred: "Tess", cls })),
    months: {
      // Saturday the 31st is the night the clocks go back (Sunday November 1, 2026).
      "2026-10": month(31, { a: row("Cardiac", { 31: { t: "H1" } }), b: row("Cardiac"), c: row("Vascular", span(1, 25, "H2")) }),
      // b: a first 24 on the 14th, vacation Wednesday 18th to Friday 20th. a: nights 15th to 19th.
      "2026-11": month(30, { a: row("Basic Anesthesia", { 7: { t: "H1" }, ...span(15, 19, "NF") }), b: row("Basic Anesthesia", { 14: { t: "H1" }, ...span(18, 20, "Vac") }), c: row("Vascular") }),
      "2027-01": month(31, { a: row("Pain", { 1: { t: "H1" } }), b: row("Pain"), c: row("Pain") }),
      "2027-06": month(30, { a: row("Pain", { 12: { t: "H2" } }), b: row("Pain"), c: row("Pain") }),
    },
    daily: {}, settings: {}, directory: { people: {}, places: [] },
  };
}

test("occasions: one line for the day, the most important one", async () => {
  const { occasion, dstSunday, graduationDay } = await import("../public/core/occasions.js");
  const model = createModel(yearData());
  const say = (pid, date, opts) => occasion(model, pid, date, opts)?.text ?? null;
  assert.equal(dstSunday(2026, "fall"), "2026-11-01");
  assert.equal(dstSunday(2027, "spring"), "2027-03-14");
  assert.equal(graduationDay("CA-1", "2026-11-26"), "2029-06-30");
  assert.equal(say("a", "2026-10-31"), "Clocks go back tonight: this call is 25 hours.");
  assert.equal(say("b", "2026-11-14"), "First 24 of the year tonight. You've got this.");
  assert.equal(say("a", "2026-11-07"), null, "not the first 24 any more");
  assert.equal(say("b", "2026-11-17"), "Last day before vacation. Enjoy it.");
  assert.equal(say("b", "2026-11-23"), "Welcome back.");
  assert.equal(say("a", "2026-11-20"), "Nights done. Your golden weekend starts now.");
  assert.equal(occasion(model, "a", "2026-11-20").style, "gold", "a golden Friday showers gold");
  assert.equal(say("b", "2026-11-02"), "First day of Basic Anesthesia.");
  assert.equal(say("b", "2026-10-16"), "Happy Ether Day: 180 years of anesthesia.");
  assert.equal(say("a", "2027-01-01"), "Happy New Year. Someone has to keep them asleep.");
  assert.equal(say("a", "2027-03-22"), "100 days to graduation.");
  assert.equal(say("a", "2027-06-12"), "Last call of residency.");
  const last = occasion(model, "a", "2027-06-30");
  assert.equal(last.text, "Last day of residency. Congratulations, Dr. A.");
  assert.ok(last.confetti);
  assert.equal(say("a", "2026-07-01"), "Final year. Make it count.");
  assert.equal(say("b", "2026-07-01"), "One year down. Welcome to anesthesia.");
  const ite = [{ name: "ITE", day: "2027-02-06", days: 0 }];
  assert.equal(say("b", "2027-02-06", { exams: ite, now: 8 * 60 }), "Good luck on the ITE today.");
  assert.equal(say("b", "2027-02-06", { exams: ite, now: 14 * 60 }), "ITE done. Go celebrate.");
  assert.equal(say("b", "2026-11-11", { exams: [{ name: "ITE", day: null, days: 100 }] }), "100 days to the ITE.");
  assert.equal(say("c", "2026-11-11"), null, "an ordinary Wednesday");
});

test("milestones: the 5th golden weekend, the 25th call, and ACGME's numbers moving", async () => {
  const { dayMilestones, acgmeNews, acgmeSnapshot } = await import("../public/core/occasions.js");
  const model = createModel(yearData());
  assert.deepEqual(dayMilestones(model, "b", "2026-10-31").map((m) => m.text), ["Your 5th golden weekend this year."]);
  assert.deepEqual(dayMilestones(model, "c", "2026-10-25").map((m) => [m.text, m.style]), [["Call number 25 this year.", "cannons"]]);
  assert.deepEqual(dayMilestones(model, "c", "2026-10-24"), []);

  const lines = [{ name: "Spinal", minimum: 40, total: 41 }, { name: "Epidural", minimum: 40, total: 1 }, { name: "Cardiac", minimum: 20, total: 10 }];
  assert.equal(acgmeNews(null, { lines, totals: {}, count: 101, waiting: 0 }), null, "the first look is only a starting line");
  const seen = { totals: { Spinal: 39, Epidural: 0, Cardiac: 9, "Cesarean Section": 0 }, count: 95, peak: 12 };
  const now = { ...acgmeSnapshot({ lines }, 101, 0, seen), lines, waiting: 0 };
  const news = acgmeNews(seen, now);
  assert.deepEqual(news.said, ["Spinal minimum met · 41 of 40", "First Epidural in ACGME", "Halfway to the Cardiac minimum · 10 of 20", "100 cases in ACGME", "All caught up with ACGME"]);
  assert.equal(news.quiet, false);
  assert.equal(news.style, "bang", "a minimum met is the big bang");
  const halfOnly = acgmeNews({ totals: { Cardiac: 9 }, count: 101, peak: 0 }, { lines: [lines[2]], totals: { Cardiac: 10 }, count: 101, waiting: 3 });
  assert.deepEqual([halfOnly.said, halfOnly.quiet], [["Halfway to the Cardiac minimum · 10 of 20"], true]);
  assert.equal(acgmeNews(now, now), null, "nothing new, nothing said");
});

test("holiday and party pictures: the right day, the right picture, none for work", async () => {
  const { holidayOf, eventPicture } = await import("../public/core/decor.js");
  const name = (d) => holidayOf(d)?.name || null;
  assert.equal(holidayOf("2026-12-25").emoji, "🎅");
  assert.equal(holidayOf("2027-01-01").emoji, "🎆");
  assert.equal(name("2026-11-26"), "Thanksgiving");
  assert.equal(name("2027-11-25"), "Thanksgiving");
  assert.equal(name("2027-05-31"), "Memorial Day");
  assert.equal(name("2027-09-06"), "Labor Day");
  assert.equal(name("2027-03-28"), "Easter");
  assert.equal(name("2028-04-16"), "Easter");
  assert.equal(name("2027-05-09"), "Mother's Day");
  assert.equal(name("2027-06-20"), "Father's Day");
  assert.equal(name("2026-11-27"), null);
  const pic = (title, kind = "social") => eventPicture({ title, kind });
  assert.equal(pic("Residents' Welcome Dinner"), "🍽️");
  assert.equal(pic("Anesthesia Residency Party"), "🎊");
  assert.equal(pic("Holiday Party"), "🎄");
  assert.equal(pic("Graduation Banquet"), "🎓");
  assert.equal(pic("Last Day of Recruitment Interviews Team Lunch", "other"), "🥪");
  assert.equal(pic("Spring Social"), "🎉");
  assert.equal(pic("City-Wide Grand Rounds", "lecture"), null);
  assert.equal(pic("November Duty Hours Logging Deadline", "deadline"), null);
  assert.equal(eventPicture({ title: "Holiday Party", kind: "social", cancelled: true }), null);
});

test("RSVPs: the deadline an email gives, a sensible one when it gives none, and what's owed", async () => {
  const { rsvpFor, rsvpsDue, rsvpAlertsFor } = await import("../public/core/rsvp.js");
  const today = "2026-11-26";
  const ev = (id, rest) => ({ id, title: "Event", date: "2026-12-12", kind: "social", note: "", rsvpBy: "", rsvpLink: "", ...rest });
  assert.deepEqual(rsvpFor(ev("a", { rsvpBy: "2026-11-29" }), today), { by: "2026-11-29", implied: false, left: 3, passed: false, link: "" });
  assert.equal(rsvpFor(ev("b", { rsvpNeeded: true }), today).by, "2026-12-05", "a week before the event");
  assert.equal(rsvpFor(ev("c", { date: "2026-11-30", note: "Please RSVP to the chiefs" }), today).by, "2026-11-29", "the day before, when a week is gone");
  assert.equal(rsvpFor(ev("d", { title: "Grand Rounds", kind: "lecture" }), today), null, "nothing asked");
  assert.equal(rsvpFor(ev("g", { title: "City-Wide Grand Rounds", kind: "lecture", rsvpLink: "https://example.com/register" }), today), null, "a lecture's sign-in link isn't an RSVP");
  assert.equal(rsvpFor(ev("i", { title: "Review Conference", kind: "conference", note: "register if not on call" }), today), null, "nor an optional registration");
  assert.equal(rsvpFor(ev("j", { title: "Review Conference", kind: "conference", rsvpNeeded: true }), today).implied, true, "unless the email says a reply is needed");
  assert.equal(rsvpFor(ev("k", { title: "Welcome Dinner", note: "Please RSVP to the chiefs" }), today).implied, true);
  assert.equal(rsvpFor(ev("h", { title: "Spring Social", rsvpLink: "https://example.com/rsvp" }), today).implied, true, "a party's link is");
  assert.equal(rsvpFor(ev("e", { rsvpBy: "2026-11-20" }), today).passed, true);
  assert.equal(rsvpFor(ev("f", { rsvpBy: "2026-11-29", cancelled: true }), today), null);
  const list = [ev("late", { rsvpBy: "2026-12-02" }), ev("soon", { rsvpBy: "2026-11-27" }), ev("far", { rsvpBy: "2026-12-20", date: "2026-12-30" }), ev("done", { rsvpBy: "2026-11-28" })];
  assert.deepEqual(rsvpsDue(list, today, { done: new Set(["done"]) }).map((x) => x.e.id), ["soon", "late"]);
  // Lock-screen reminders: 9a, three days out and on the last day.
  const alerts = (date, min) => rsvpAlertsFor([ev("x", { title: "Holiday Party", rsvpBy: "2026-11-29" })], "p", date, min).map((n) => n.payload.title);
  assert.deepEqual(alerts("2026-11-26", 9 * 60), ["RSVP for Holiday Party"]);
  assert.deepEqual(alerts("2026-11-27", 9 * 60), []);
  assert.deepEqual(alerts("2026-11-29", 9 * 60 + 30), ["Last day to RSVP: Holiday Party"]);
  assert.deepEqual(alerts("2026-11-29", 11 * 60), []);
});

test("exams: ITE for everyone, the rest by resident, and the call sheet's own day wins", async () => {
  const { examsFor, sheetMarks, windowLabel } = await import("../public/core/exams.js");
  const today = "2026-11-08";
  const person = (id, cls) => ({ id, last: id, first: "T", preferred: "T", cls });
  const rows = { a: { rotation: "Basic Anesthesia", days: {} }, b: { rotation: "Basic Anesthesia", days: { 13: { t: "BASIC" } } } };
  const model = createModel({ people: [person("a", "CA-1"), person("b", "CA-2"), person("c", "CA-3"), person("d", "CA-2"), person("i", "PGY-1")], months: { "2026-11": { days: 30, rows } }, daily: {}, settings: {}, directory: { people: {}, places: [] } });
  const kinds = (pid, plan) => examsFor(model, pid, plan, today).exams.map((e) => e.kind);
  assert.deepEqual(kinds("a"), ["ite", "basic"]);
  assert.equal(examsFor(model, "a", null, today).exams[1].from, "2027-06-04");
  assert.deepEqual(kinds("c"), ["ite", "advanced"]);
  assert.equal(examsFor(model, "c", null, today).exams[1].from, "2027-07-16"); // after graduating
  assert.deepEqual(kinds("d"), ["ite"]);
  assert.deepEqual(kinds("i"), ["ite"]);
  assert.deepEqual(kinds("d", { pid: "d", track: "basic" }), ["ite", "basic"]); // a retake is the resident's own choice
  assert.deepEqual(kinds("d", { pid: "someone-else", track: "basic" }), ["ite"]);
  assert.deepEqual(kinds("c", { pid: "c", track: "advanced", kind: "advanced", session: "2027-winter" }), ["advanced", "ite"]);
  assert.deepEqual(sheetMarks(model, "b", today), { basic: "2026-11-13" });
  const picked = examsFor(model, "a", { pid: "a", track: "basic", kind: "basic", session: "2027-summer", day: "2027-06-05" }, today).exams[1];
  assert.equal(picked.day, "2027-06-05");
  assert.equal(picked.days, 209);
  assert.equal(picked.source, "you");
  assert.equal(picked.registration, "Registration opens Feb 10, 2027");
  assert.match(picked.notes[0].text, /call sheet isn't out yet/);
  assert.equal(windowLabel("2027-02-04", "2027-02-08"), "Feb 4–8, 2027");
});

test("no-call scorecard: honored, missed, not counted and waiting", async () => {
  const { noCallScorecard, noCallOutcome } = await import("../public/core/nocall.js");
  const ds = weekendData();
  ds.rosters = {};
  const model = createModel(ds);
  assert.deepEqual(noCallOutcome(model, "a", "2026-11-07"), { result: "missed", why: "Post-call from a 24" });
  assert.deepEqual(noCallOutcome(model, "a", "2026-11-14"), { result: "missed", why: "24-hr call" });
  assert.equal(noCallOutcome(model, "a", "2026-11-28").result, "excluded"); // vacation
  assert.equal(noCallOutcome(model, "d", "2026-11-21").result, "excluded"); // rotation with no call
  assert.equal(noCallOutcome(model, "b", "2026-11-14").result, "honored");
  assert.equal(noCallOutcome(model, "b", "2026-12-05").result, "waiting");
  const history = { "2026-11": { a: { picks: { "2026-11-14": "Wedding", "2026-11-21": "Travel", "2026-11-28": "Travel" } }, b: { picks: { "2026-11-14": "Other", "2026-11-15": "Other" } } }, "2026-12": { b: { picks: { "2026-12-05": "Other" } } }, "2025-11": { a: { picks: { "2025-11-08": "Other" } } } };
  const [c] = noCallScorecard(model, history, 2026);
  assert.equal(c.cls, "CA-1");
  assert.deepEqual(c.rows.map((r) => [r.pid, r.honored, r.missed, r.excluded, r.waiting, r.rate]), [["a", 1, 1, 1, 0, 50], ["b", 2, 0, 0, 1, 100]]);
  assert.equal(c.rate, 75);
});

// ---- screens that keep part of themselves for the phone ----
import { screenLayout } from "../public/core/screen.js";

test("a strip down one side takes the tabs, clear of the phone's own things", () => {
  const taken = (x, y, width, height) => ({ kind: "occlusion", x, y, width, height });
  // A folded iPhone Duo held upright: 85 down the right, with the camera and clock at the top.
  assert.deepEqual(screenLayout({ width: 466, height: 678, insets: { right: 85 }, regions: [taken(381, 0, 85, 153)] }),
    { strip: "right", stripTop: 153, stripBottom: 0, corner: "", cornerWidth: 0, cornerHeight: 0, rail: "", cam: "top", dock: "" });
  // In a browser the phone says nothing about what's in the strip; the tabs still go there, and
  // upright the camera is taken to be at the top, about as tall as on the folding iPhone.
  const web = screenLayout({ width: 466, height: 678, insets: { right: 85 } });
  assert.deepEqual([web.strip, web.stripTop, web.cam], ["right", 153, "top"]);
  assert.equal(screenLayout({ width: 678, height: 466, insets: { right: 85 } }).cam, ""); // sideways it could be either end
  // Turned one way the strip is on the left; turned the other, the camera is at the bottom end.
  assert.equal(screenLayout({ width: 678, height: 466, insets: { left: 85 } }).strip, "left");
  const turned = screenLayout({ width: 678, height: 466, insets: { right: 85 }, regions: [taken(593, 313, 85, 153)] });
  assert.deepEqual([turned.strip, turned.stripTop, turned.stripBottom, turned.cam], ["right", 0, 153, "bottom"]);
  // Unfolded and turned sideways, the clock moves into a strip of its own.
  const wide = screenLayout({ width: 951, height: 669, insets: { right: 84 }, regions: [taken(867, 0, 84, 124)] });
  assert.deepEqual([wide.strip, wide.stripTop], ["right", 124]);
  // Something elsewhere on the screen has nothing to do with the strip.
  assert.equal(screenLayout({ width: 466, height: 678, insets: { right: 85 }, regions: [taken(0, 0, 60, 60)] }).stripTop, 0);
  // An ordinary phone turned sideways has the same margin on both sides: no strip.
  assert.equal(screenLayout({ width: 852, height: 393, insets: { left: 59, right: 59 } }).strip, "");
  assert.equal(screenLayout({ width: 393, height: 852, insets: { top: 59 } }).strip, "");
});

test("unfolded and upright, the tabs move from the bottom to a column under the clock", () => {
  const taken = (x, y, width, height) => ({ kind: "occlusion", x, y, width, height });
  // The app knows where the clock is; the column goes on that side.
  assert.equal(screenLayout({ width: 669, height: 951, insets: { top: 82 }, regions: [taken(525, 0, 144, 82)] }).rail, "right");
  assert.equal(screenLayout({ width: 669, height: 951, insets: { top: 82 }, regions: [taken(0, 0, 144, 82)] }).rail, "left");
  // The Home Screen web app only sees the band across the top: the folding iPhone's clock is on the right.
  assert.equal(screenLayout({ width: 669, height: 951, insets: { top: 82 } }).rail, "right");
  // Not for a phone, an iPad (its status bar is short), Safari (its own toolbar is up top), the
  // unfolded phone turned sideways (that's the strip), or a screen wide enough for the left rail.
  assert.equal(screenLayout({ width: 393, height: 852, insets: { top: 59 } }).rail, "");
  assert.equal(screenLayout({ width: 744, height: 1133, insets: { top: 24 } }).rail, "");
  assert.equal(screenLayout({ width: 669, height: 819, insets: { top: 0, bottom: 34 } }).rail, "");
  assert.equal(screenLayout({ width: 951, height: 669, insets: { right: 84 }, regions: [taken(867, 0, 84, 124)] }).rail, "");
  assert.equal(screenLayout({ width: 900, height: 1200, insets: { top: 82 } }).rail, "");
});

test("every phone and tablet gets the glass tabs: down the right on a big screen, along the bottom otherwise", () => {
  const handheld = true;
  const at = (o) => { const r = screenLayout({ handheld, ...o }); return [r.rail, r.dock]; };
  // The folding iPhone's Home Screen web app, folded: iOS keeps the camera strip outside the page,
  // so the side beside it has no room to spare: the tabs float along the bottom, either way up.
  assert.deepEqual(at({ width: 382, height: 678 }), ["", "bottom"]);
  assert.deepEqual(at({ width: 593, height: 466 }), ["", "bottom"]);
  // Unfolded, either way up: down the right.
  assert.deepEqual(at({ width: 669, height: 951 }), ["right", ""]);
  assert.deepEqual(at({ width: 867, height: 669 }), ["right", ""]);
  assert.deepEqual(at({ width: 867, height: 580 }), ["right", ""]);
  // Every other iPhone, upright or turned, in Safari, the Home Screen app or the app: along the
  // bottom, whatever the phone says its camera takes.
  assert.deepEqual(at({ width: 393, height: 852, insets: { top: 59 } }), ["", "bottom"]);
  assert.deepEqual(at({ width: 375, height: 667 }), ["", "bottom"]);
  assert.deepEqual(at({ width: 956, height: 440, insets: { left: 62, right: 62 } }), ["", "bottom"]);
  assert.deepEqual(at({ width: 402, height: 874, insets: { top: 62 }, regions: [{ kind: "occlusion", x: 140, y: 11, width: 122, height: 37 }] }), ["", "bottom"]);
  // An Android phone, upright or turned: the same.
  assert.deepEqual(at({ width: 412, height: 915 }), ["", "bottom"]);
  assert.deepEqual(at({ width: 915, height: 412, insets: { left: 30 } }), ["", "bottom"]);
  // An iPad or an Android tablet, upright or turned: down the right, like the unfolded iPhone.
  assert.deepEqual(at({ width: 744, height: 1133, insets: { top: 24 } }), ["right", ""]);
  assert.deepEqual(at({ width: 1376, height: 1032, insets: { top: 24 } }), ["right", ""]);
  assert.deepEqual(at({ width: 800, height: 1280 }), ["right", ""]);
  // An iPad app beside another app, in a window too narrow to spare a column: along the bottom.
  assert.deepEqual(at({ width: 320, height: 1032, insets: { top: 24 } }), ["", "bottom"]);
  // The folding iPhone's app still puts them in the camera strip.
  assert.equal(screenLayout({ handheld, width: 466, height: 678, insets: { right: 85 } }).dock, "");
  // A computer keeps the tab bar or the left rail.
  for (const o of [{ width: 382, height: 678 }, { width: 744, height: 1133, insets: { top: 24 } }, { width: 1280, height: 800 }]) {
    const r = screenLayout(o);
    assert.deepEqual([r.rail, r.dock], ["", ""]);
  }
});

test("a clock in one corner of the top margin leaves the rest of the row to the header", () => {
  const taken = (x, y, width, height) => ({ kind: "occlusion", x, y, width, height });
  // An unfolded iPhone Duo held upright.
  assert.deepEqual(screenLayout({ width: 669, height: 951, insets: { top: 82 }, regions: [taken(525, 0, 144, 82)] }),
    { strip: "", stripTop: 0, stripBottom: 0, corner: "right", cornerWidth: 144, cornerHeight: 82, rail: "right", cam: "", dock: "" });
  assert.equal(screenLayout({ width: 669, height: 951, insets: { top: 82 }, regions: [taken(0, 0, 144, 82)] }).corner, "left");
  // Not a corner: nothing reported, a status bar right across, something shorter than the
  // margin, something not at the top, or the fold rather than something in the way.
  assert.equal(screenLayout({ width: 669, height: 951, insets: { top: 82 } }).corner, "");
  assert.equal(screenLayout({ width: 393, height: 852, insets: { top: 59 }, regions: [taken(0, 0, 393, 59)] }).corner, "");
  assert.equal(screenLayout({ width: 669, height: 951, insets: { top: 82 }, regions: [taken(525, 0, 144, 40)] }).corner, "");
  assert.equal(screenLayout({ width: 669, height: 951, insets: { top: 82 }, regions: [taken(525, 300, 144, 82)] }).corner, "");
  assert.equal(screenLayout({ width: 669, height: 951, insets: { top: 82 }, regions: [{ kind: "division", x: 525, y: 0, width: 144, height: 82 }] }).corner, "");
});

test("didactics alerts follow each resident's own day", async () => {
  const { setDidactics } = await import("../lib/dataset.js");
  const { alertsFor } = await import("../lib/didactic-alerts.js");
  const ds = { ...dataset() };
  // The Tuesday 5p review is Zoom only; give it a link so there's something to join.
  setDidactics(ds, "2026-11", { ...DIDACTICS, events: DIDACTICS.events.map((e) => (e.kind === "board-review" ? { ...e, zoom: "wednesday" } : e)) });
  const m = createModel(ds);
  const D = m.didactics;

  // Who can make it, from their own shifts.
  assert.equal(D.where("lee-sam", "2026-11-04", 360), null); // off night float at 6a: still in the building
  assert.equal(D.conflict("lee-sam", "2026-11-04", 1020), "You're post-call that day"); // gone home by 5p
  assert.equal(D.conflict("lee-sam", "2026-11-03", 1020), "You're on night float that night");
  assert.equal(D.conflict("doe-jane", "2026-11-03", 1020), "You're the late resident until 6p");
  assert.equal(D.conflict("doe-jane", "2026-11-03", 360), null); // the late shift doesn't touch 6a
  // The CA-3 10-7 runs 10p to 7a: resting for it that day, in the building for a 6a session after it.
  assert.equal(D.conflict("ortiz-paul", "2026-11-02", 1020), "You're on the 10p–7a shift that night");
  assert.equal(D.where("ortiz-paul", "2026-11-03", 360), null);
  assert.equal(D.conflict("ortiz-paul", "2026-11-03", 1020), "You're post-call that day"); // gone home to sleep by 5p
  assert.equal(D.conflict("doe-jane", "2026-11-08", 1020), "You're on 12-hr call then");
  assert.equal(D.conflict("lee-sam", "2026-11-07", 1020), "You're on 24-hr call then");
  assert.equal(D.where("lee-sam", "2026-11-08", 360), null); // post-call at 6a: still in the building

  const at = (list) => list.map((a) => [a.kind, a.on, a.at]);
  // Night float tonight: no 5p Zoom. Off night float this morning: the 6a conference, one alert for the sitting.
  assert.deepEqual(at(alertsFor(m, "lee-sam", "2026-11-03")), []);
  const [wed] = alertsFor(m, "lee-sam", "2026-11-04");
  assert.deepEqual([wed.kind, wed.at], ["starting", 350]);
  assert.deepEqual(wed.payload(350), {
    title: "Wednesday conference starts in 10 minutes", body: "6a PBLD · Dr. Lee, then 6:30a Grand Rounds: Airway Fires. Main Auditorium.", url: "/#/didactics", tag: "did-2026-11-04-360",
  });
  // The late resident is in a case at 5p; someone on an ordinary day joins the Zoom 5 minutes ahead.
  // (Not the CA-3 coming off the 10p–7a that morning: they're home asleep.)
  assert.deepEqual(alertsFor(m, "doe-jane", "2026-11-03"), []);
  assert.deepEqual(alertsFor(m, "ortiz-paul", "2026-11-03"), []);
  const [tue] = alertsFor(m, "garcia-lopez-maria", "2026-11-03");
  assert.equal(tue.at, 1015);
  assert.deepEqual([tue.payload(1015).title, tue.payload(1016).title, tue.payload(1015).body],
    ["Board review starts in 5 minutes", "Board review starts in 4 minutes", "5p Board review · Dr. Smith. On Zoom: tap to join."]);
  assert.deepEqual(alertsFor(m, "leed-ana", "2026-11-03"), []); // listed to present, but on vacation

  // Presenting: the evening before, then in time to load slides before the sitting starts. No 5-minute alert.
  const [eve, setup] = alertsFor(m, "doe-jane", "2026-11-04");
  assert.deepEqual(at([eve, setup]), [["present-eve", "2026-11-03", 1140], ["present", "2026-11-04", 330]]);
  assert.equal(eve.payload().title, "Tomorrow you present at 6:30a");
  assert.equal(eve.payload().body, "Airway Fires. Main Auditorium, Zoom too. Bring your slides on a USB drive or have them in your email.");
  assert.deepEqual([setup.payload().title, setup.payload().body], ["You present at 6:30a", "Be in Main Auditorium by 5:50a to load your slides before the PBLD at 6a."]);

  // A mock oral: the evening before with the examiner, then 15 minutes before their own slot.
  const [mockEve, mock] = alertsFor(m, "ortiz-paul", "2026-11-06");
  assert.deepEqual(at([mockEve, mock]), [["mock-eve", "2026-11-05", 1140], ["mock", "2026-11-06", 345]]);
  assert.equal(mockEve.payload().body, "With Dr. Smith, in Main Auditorium.");
  assert.deepEqual([mock.payload(345).title, mock.payload(345).body], ["Your mock oral is in 15 minutes", "6a with Dr. Smith, in Main Auditorium."]);
  assert.deepEqual(alertsFor(m, "doe-jane", "2026-11-06"), []); // someone else's mock oral
});

test("the posted-sheet alert skips people the sheet doesn't concern that day", async () => {
  const { dailyAlert } = await import("../public/core/alerts.js");
  const m = createModel(dataset());
  const alert = (pid, date) => dailyAlert(m, date, pid, "2026-11-01");
  assert.equal(alert("doe-jane", "2026-11-02").title, "Tomorrow's OR schedule is posted"); // a normal OR day
  assert.equal(alert("lee-sam", "2026-11-02"), null); // night float: asleep in the afternoon, not on the day's rooms
  assert.equal(alert("leed-ana", "2026-11-03"), null); // vacation
  assert.equal(alert("lee-sam", "2026-11-05"), null); // at the VA, which isn't on the Harper sheet
  assert.equal(alert("lee-sam", "2026-11-09"), null); // post-call
  assert.equal(alert(null, "2026-11-02").body, "Tap to see the rooms and who's where."); // nobody picked: always
});

test("case log: ACGME's form, presets and what a case still needs", async () => {
  const A = await import("../public/core/acgme.js");
  // Every box is one of ACGME's, once; presets and each kind of day only use real boxes.
  const ids = [...A.ITEMS.values()].map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const p of Object.values(A.PRESETS)) for (const k of p.codes) assert.ok(A.ITEMS.has(k), `preset uses ${k}`);
  for (const kind of ["or", "ob", "cardiac", "thoracic", "vascular", "neuro", "peds", "regional", "pain", "nora", "call"]) {
    const info = A.kindInfo(kind);
    for (const p of info.presets) assert.ok(A.PRESETS[p], `${kind} preset ${p}`);
    for (const x of info.extras) assert.ok(A.ITEMS.has(x) || ["high-risk", "trauma"].includes(x), `${kind} extra ${x}`);
  }
  // Case IDs follow the resident's own habit (date, surgeon, number) and fit ACGME's 25 characters.
  assert.equal(A.surgeonWord("Rook/Sable"), "Rook");
  assert.equal(A.surgeonWord("Dr. O'Neil (ortho)"), "ONeil");
  assert.equal(A.caseIdFor("2026-11-18", "Rook", 2), "11/18/26-Rook-2");
  assert.ok(A.caseIdFor("2026-11-18", "Averyveryverylongsurgeonname", 12).length <= 25);

  let c = A.blankCase({ date: "2026-11-18", surgeon: "Rook", seq: 1 });
  assert.deepEqual(A.missing(c), ["supervisor", "ASA", "what you did"]);
  c = A.applyPreset({ ...c, supervisor: { last: "Smith", first: "Alex" }, asa: "3" }, "ga-vl");
  assert.equal(A.isReady(c), true);
  assert.equal(A.summary(c), "GA · Video · Oral tube · ASA 3");
  // Every box is its own: no box ticks or unticks another, so any combination can be logged.
  c = A.toggleCode(c, "art");
  assert.deepEqual(A.toggleCode(A.toggleCode(c, "cpb"), "no-cpb").codes.filter((k) => /cpb/.test(k)), ["cpb", "no-cpb"]);
  assert.deepEqual(A.toggleCode(A.toggleCode(c, "vessels"), "vessels-endo").codes.filter((k) => /vessels/.test(k)), ["vessels", "vessels-endo"]);
  assert.ok(!A.toggleCode(c, "adductor").codes.includes("pnb"), "a block site doesn't tick Block by itself");
  // Presets add to what's there; tapping one that's on takes off only what no other preset needs.
  c = A.applyPreset(c, "ga-dl");
  assert.deepEqual(c.codes, ["general", "dl", "vl", "ett", "art"]);
  assert.deepEqual(A.applyPreset(c, "ga-vl").codes, ["general", "dl", "ett", "art"], "video off, GA and tube stay for the DL preset");
  const both = A.applyPreset(A.applyPreset(A.blankCase({ date: "2026-11-18" }), "labor-epi"), "cs-spinal");
  assert.deepEqual(both.codes, ["spinal", "epidural", "cs", "vag", "lumbar"], "a labor epidural that became a C-section");
  // Taking labor epidural off keeps what the still-highlighted C-section presets need (the epidural
  // stays for "C-section · epidural"); only the vaginal delivery goes.
  assert.deepEqual(A.applyPreset(both, "labor-epi").codes, ["spinal", "epidural", "cs", "lumbar"]);
  assert.deepEqual(A.toggleCode(A.applyPreset(both, "labor-epi"), "epidural").codes, ["spinal", "cs", "lumbar"]);
  // High-risk swaps the delivery boxes, and survives a change of preset.
  let ob = A.toggleCode(A.applyPreset(c, "labor-epi"), "high-risk");
  assert.ok(ob.codes.includes("vag-hr") && !ob.codes.includes("vag"));
  ob = A.applyPreset(ob, "cs-spinal");
  assert.ok(ob.codes.includes("cs-hr") && !ob.codes.includes("cs"));
  assert.ok(A.presetOn(ob, "cs-spinal"));

  // What ACGME's page gets: ASA first (emergency uses its own box, 6 has none), and the right group.
  const out = A.toAcgme({ ...c, asa: "2", emergency: true, ltp: "trauma", airway: "unanticipated", id: "abcdefgh12" });
  assert.equal(out.date, "11/18/2026");
  assert.deepEqual(out.items[0], { id: 156633, area: "ASA Physical Status", label: "2E", type: "ASA 2E" });
  assert.deepEqual(out.radios, [134, 149]);
  assert.equal(out.group, 681);
  assert.equal(A.toAcgme({ ...c, asa: "6", emergency: true }).items[0].id, 156631);
  const pain = A.applyPreset(c, "chronic-consult");
  assert.equal(pain.group, "pain");
  assert.equal(A.isReady(pain), true);
  assert.deepEqual(A.toggleCode({ ...pain, group: "proc" }, "x").codes, pain.codes, "the anesthetic boxes are kept for switching back");
  assert.deepEqual(A.toAcgme(pain).items.map((i) => i.id), [156751]);
  assert.equal(A.toAcgme(pain).group, 680);

  // Habits: the resident's usual combinations and the last thing done with each surgeon.
  const done = (n, surgeon, preset, date) => ({ ...A.applyPreset({ ...A.blankCase({ date, surgeon, seq: n }), supervisor: { last: "Smith" }, asa: "2", id: `id${n}xxxxxx` }, preset), kind: "or" });
  const learned = A.mergeSummaries(A.summarize([done(1, "Rook", "ga-vl", "2026-11-02")]), A.summarize([done(2, "Rook", "ga-lma", "2026-11-03"), done(3, "Quill", "ga-vl", "2026-11-03")]));
  assert.deepEqual(A.surgeonHabit(learned, "Rook").codes, ["general", "sga"]);
  assert.equal(A.usual(learned, "or")[0].label, "GA · Video · Oral tube");
  assert.equal(A.recentSupervisors(learned)[0].last, "Smith");
});

test("case log: the day's cases come from the OR sheet, with the supervisor from the directory", async () => {
  const A = await import("../public/core/acgme.js");
  const { parseDirectoryText, buildDirectory } = await import("../public/core/directory.js");
  const built = buildDirectory(parseDirectoryText(DIR_TEXT), people, { upsert: () => null });
  const ds = { ...dataset(), directory: built };
  setDaily(ds, "2026-11-02", { rooms: [{ or: "7", surgeon: "Rook/Sable", time: "7:30", cases: "3", mda: "Smith", staff: "Doe" }] });
  const m = createModel(ds);
  const day = A.dayCases(m, "doe-jane", "2026-11-02");
  assert.equal(day.kind, "or");
  assert.equal(day.expected, 3);
  assert.equal(day.where, "OR 7 · Rook/Sable");
  assert.deepEqual(day.supervisor, { last: "Smith", first: "Alex", name: "Smith, Alex" });
  const learned = A.summarize([{ ...A.applyPreset({ ...A.blankCase({ date: "2026-10-30", surgeon: "Rook", seq: 1 }), supervisor: { last: "Smith" }, asa: "2" }, "ga-lma"), kind: "or" }]);
  const cards = A.startingCards(day, learned, "2026-11-02");
  assert.deepEqual(cards.map((x) => x.caseId), ["11/02/26-Rook-1", "11/02/26-Rook-2", "11/02/26-Rook-3"]);
  assert.deepEqual(cards[0].codes, ["general", "sga"], "first case starts from the last time with this surgeon");
  assert.deepEqual([cards[1].inherit, cards[2].inherit], [true, true]);
  // Which days have cases, and when a nudge would come.
  assert.equal(A.caseKind(m.day("leed-ana", "2026-11-02")), "cardiac");
  assert.equal(A.caseKind(m.day("van-tran-kim", "2026-11-03")), null, "PAT clinic has no cases");
  assert.equal(A.caseKind(m.day("leed-ana", "2026-11-03")), null, "vacation");
  assert.equal(A.caseKind(m.day("lee-sam", "2026-11-02")), "call");
  assert.equal(A.nudgeAt(m.day("lee-sam", "2026-11-02")), 1440 + 450, "night float: 7:30 the next morning");
  assert.equal(A.nudgeAt(m.day("doe-jane", "2026-11-03")), 1095, "late resident: 6:15p");
});

test("case log: the form follows ACGME's page, and every attending in a room's MDA cell is offered", async () => {
  const A = await import("../public/core/acgme.js");
  // Each section lists every one of its boxes exactly once, under ACGME's own sub-headings.
  for (const sec of A.SECTIONS) {
    const shown = A.pageLayout(sec).flatMap((b) => b.items.map((i) => i.key));
    assert.deepEqual([...shown].sort(), sec.items.map((i) => i.key).sort(), sec.key);
  }
  // As the page prints them (read off the real page): boxes with no sub-heading, then each sub-heading.
  assert.deepEqual(A.pageLayout("airway").map((b) => [b.sub, b.items.map((i) => i.label)]), [
    ["", ["Supraglottic Airway"]],
    ["Laryngoscope", ["Direct", "Indirect"]],
    ["Intubation", ["Oral ETT", "Nasal ETT", "Flexible Bronchoscopic", "Awake"]],
    ["Lung Isolation", ["Bronchial blocker", "DLT"]],
    ["Other (airway management)", ["Airway Mgmt - Other", "Jet ventilation", "Mask"]],
  ]);
  assert.deepEqual(A.pageLayout("type")[0].items.map((i) => i.label), ["CSE", "Epidural", "General Maintenance", "MAC &/or Sedation", "Spinal"]);
  assert.deepEqual(A.AGES.map((a) => a.acgme), ["a. < 3 months", "b. >= 3 mos. and < 3 yr.", "c. >= 3 yr. and < 12 yr.", "d. >= 12 yr. and < 65 yr.", "e. >= 65 year"]);
  // A room that changed hands: both attendings are offered, the first is the cases' default.
  const ds = dataset();
  setDaily(ds, "2026-11-02", { rooms: [{ or: "7", surgeon: "Rook", time: "7:30", cases: "3", mda: "Wrenn / Teal", staff: "Doe" }] });
  const day = A.dayCases(createModel(ds), "doe-jane", "2026-11-02");
  assert.deepEqual(day.sheetSupervisors.map((x) => x.last), ["Wrenn", "Teal"]);
  assert.equal(day.supervisor.last, "Wrenn");
  // Every attending on any saved sheet can be picked, by the last name the sheet uses.
  const { sheetAttendingNames } = await import("../public/core/attendings.js");
  assert.deepEqual(sheetAttendingNames({
    a: { rooms: [{ mda: "Wrenn / Teal" }, { mda: "X" }, { mda: "Dr. Moss" }], opsc: { mdas: ["Pell"] }, ob: { mda: "Quade" }, procedures: [{ mda: "Teal" }], egress: { attendings: [{ slot: "H4 (OPSC)", name: "Pell- 8AM" }, { slot: "Board Runner", name: "Rusk" }] } },
    b: { rooms: [{ mda: "wrenn" }] },
  }), ["Moss", "Pell", "Quade", "Rusk", "Teal", "Wrenn"]);
  // Each case carries its own supervisor to ACGME.
  const one = { ...A.blankCase({ date: "2026-11-02", surgeon: "Rook", seq: 1 }), supervisor: { last: "Wrenn", first: "" } };
  const two = { ...A.blankCase({ date: "2026-11-02", surgeon: "Rook", seq: 2 }), supervisor: { last: "Teal", first: "" } };
  assert.deepEqual([A.toAcgme(one).supervisor.last, A.toAcgme(two).supervisor.last], ["Wrenn", "Teal"]);
});

test("case log: a procedure on its own (an intern's art line) needs no ASA", async () => {
  const A = await import("../public/core/acgme.js");
  for (const key of A.PROCEDURES) {
    const p = A.PRESETS[key];
    assert.ok(p.word && A.caseIdFor("2026-11-18", p.word, 9).length <= 25, `${key} makes a Case ID that fits`);
    for (const k of p.codes) assert.ok(A.ITEMS.has(k));
  }
  let c = { ...A.blankCase({ date: "2026-11-18", kind: "procedure", word: "Aline", seq: 1 }), supervisor: { last: "Smith" } };
  assert.deepEqual(A.missing(c), ["what you did"]);
  c = A.applyPreset(c, "proc-art");
  assert.equal(c.caseId, "11/18/26-Aline-1");
  assert.deepEqual(A.missing(c), [], "ready without an ASA");
  assert.deepEqual(A.toAcgme(c).items.map((i) => i.id), [1256338], "only the art line goes to ACGME");
  assert.deepEqual(A.applyPreset(c, "proc-cvc").codes, ["art", "cvc", "us"], "a second procedure adds to it");
  // An ASA given anyway still goes in; an anesthetic case still needs one.
  assert.equal(A.toAcgme({ ...c, asa: "3" }).items[0].label, "3");
  assert.ok(A.missing({ ...c, kind: "or", codes: ["general"] }).includes("ASA"));
});

test("case log: Case ID styles, numbers of the day and a running number", async () => {
  const { formatCaseId, cleanNaming, styleOf, withStyle, planIds, lastUsed, NAMING_STYLES } = await import("../public/core/acgme.js");
  const c = { date: "2026-11-18", word: "Rook", or: "7", site: "harper", seq: 2 };
  assert.equal(formatCaseId(c, cleanNaming()), "11/18/26-Rook-2");
  assert.equal(formatCaseId(c, withStyle({}, "total"), { total: 222 }), "222");
  assert.equal(formatCaseId(c, withStyle({}, "room"), { day: 3 }), "11/18/26-OR7-3");
  assert.equal(formatCaseId(c, withStyle({}, "blank")), "");
  assert.equal(formatCaseId(c, { parts: ["initials", "site", "date", "text", "day"], date: "YYMMDD", sep: "_", text: "DMC" }, { day: 4, initials: "SR" }), "SR_HH_261118_DMC_4");
  // ACGME takes 25 characters: a long name is shortened, never the number.
  assert.equal(formatCaseId({ ...c, word: "Abcdefghijklmnopqrstuvwxyz" }, cleanNaming()), "11/18/26-Abcdefghijklmn-2");
  for (const st of NAMING_STYLES) assert.equal(styleOf(withStyle({}, st.key)), st.key);
  assert.equal(styleOf({ parts: ["date", "text"] }), "custom");
  assert.equal(cleanNaming({ parts: ["date", "bogus"], sep: "*", text: "<b>", start: -4 }).parts.join(), "date");
  assert.equal(cleanNaming({ sep: "*" }).sep, "-");
  assert.equal(cleanNaming({ text: "<b>" }).text, "b");

  // Two days: one with a case already in ACGME, one with a sheet case not yet logged.
  const days = [
    { day: "2026-11-17", cards: [
      { id: "a1", day: "2026-11-17", date: "2026-11-17", word: "Rook", seq: 1, enteredAt: "2026-11-18T01:00:00Z", num: 221, caseId: "221" },
      { id: "a2", day: "2026-11-17", date: "2026-11-17", word: "Rook", seq: 2 },
      { id: "a3", day: "2026-11-17", date: "2026-11-17", word: "Lee", seq: 1, customId: true, caseId: "mine" },
    ] },
    { day: "2026-11-18", cards: [
      { slot: "s1", day: "2026-11-18", date: "2026-11-18", word: "Rook", seq: 1 },
      { id: "b2", day: "2026-11-18", date: "2026-11-18", word: "Rook", seq: 2 },
    ] },
  ];
  const habit = planIds(days, cleanNaming());
  assert.equal(habit.has("a1"), false, "a case in ACGME keeps its ID");
  assert.equal(habit.get("a2").caseId, "11/17/26-Rook-2", "counts the case already in ACGME");
  assert.equal(habit.get("a3").caseId, "mine", "a name the resident typed stays");
  assert.equal(habit.get("b2").caseId, "11/18/26-Rook-2", "the sheet case before it counts");
  assert.equal(habit.get("s1").caseId, "11/18/26-Rook-1");
  const daily = planIds(days, withStyle({}, "date-day"));
  assert.equal(daily.get("a3").caseId, "mine");
  assert.equal(daily.get("b2").caseId, "111826-2");

  // Running number: logged cases in order, after the highest one in ACGME; sheet cases after them.
  const counted = withStyle({ start: 200 }, "total");
  const last = lastUsed(counted, days.flatMap((d) => d.cards));
  assert.equal(last, 221);
  const run = planIds(days, counted, { last });
  assert.deepEqual(["a2", "a3", "b2", "s1"].map((k) => run.get(k).caseId), ["222", "mine", "224", "225"]);
  assert.equal(run.get("a3").num, 223, "a renamed case still takes its number");
  assert.equal(run.get("s1").num, 0, "a sheet case isn't numbered until it's logged");
  // A new starting point resets the count, even below numbers already used.
  const restart = { ...counted, start: 150, last: 0, setAt: "2026-11-19T00:00:00Z" };
  assert.equal(lastUsed(restart, days.flatMap((d) => d.cards)), 0);
  assert.equal(planIds(days, restart, { last: 0 }).get("a2").caseId, "150");
});

test("arrange: tabs and Today's cards in each person's own order", async () => {
  const { arrange, tabsFrom, todayLayout, moved, DEFAULT_TABS, TODAY_SECTIONS, MAX_TABS } = await import("../public/core/layout.js");
  // Nothing saved: the original layout.
  assert.deepEqual(tabsFrom(null), DEFAULT_TABS);
  assert.deepEqual(todayLayout(null).order, TODAY_SECTIONS.map((s) => s.key));
  // Unknown pages and repeats drop out; never more than four; Today always stays.
  assert.deepEqual(tabsFrom(["board", "bogus", "board", "cases"]), ["board", "cases", "today"]);
  assert.deepEqual(tabsFrom(["board", "cases", "call", "hours", "off"]), ["board", "cases", "call", "today"]);
  assert.equal(tabsFrom(["tonight", "today", "board", "cases", "call"]).length, MAX_TABS);
  assert.deepEqual(tabsFrom(["tonight", "today", "board", "cases"]), ["tonight", "today", "board", "cases"], "the first tab can be anything");
  assert.deepEqual(tabsFrom([]), ["today"]);
  // A card added in an update slots in after the one it follows by default.
  assert.deepEqual(arrange(["a", "b", "c", "d"], ["c", "a", "d"]), ["c", "a", "b", "d"]);
  assert.deepEqual(arrange(["a", "b", "c"], ["x", "c", "c"]), ["a", "b", "c"], "unknown and repeated keys drop out; a new card with nothing before it goes first");
  // The day card can't be hidden; unknown keys are ignored.
  const mine = ["tonight", ...TODAY_SECTIONS.map((s) => s.key).filter((k) => k !== "tonight")];
  const lay = todayLayout({ order: mine, hidden: ["day", "week", "bogus"] });
  assert.deepEqual(lay.order, mine, "Tonight first, everything else as it was");
  assert.deepEqual(lay.hidden, ["week"]);
  // Moves stop at the ends.
  assert.deepEqual(moved(["a", "b", "c"], "b", -1), ["b", "a", "c"]);
  assert.deepEqual(moved(["a", "b", "c"], "a", -1), ["a", "b", "c"]);
  assert.deepEqual(moved(["a", "b", "c"], "c", 1), ["a", "b", "c"]);
  assert.deepEqual(moved(["a", "b", "c"], "z", 1), ["a", "b", "c"]);
});

test("case log server: style, running number and ACGME's count", async () => {
  const { mergeLog, logView, helperPayload, markEntered, cleanCase } = await import("../lib/caselog.js");
  const key = "k".repeat(20);
  const today = "2026-11-21";
  const mk = (id, date, num, extra = {}) => ({ id, day: date, date, kind: "or", word: "Rook", seq: 1, age: "d", asa: "2", codes: ["general"], supervisor: { last: "Smith" }, num, updatedAt: "2026-11-20T00:00:00Z", ...extra });
  assert.equal(cleanCase(mk("abcdefgh", "2026-11-19", "12x")).num, 12);
  assert.ok(cleanCase(mk("abcdefgh", "2026-11-19", 1)).createdAt);
  let { rec } = mergeLog(null, { key, cases: [mk("aaaaaaaa", "2026-11-19", 223), mk("bbbbbbbb", "2026-11-18", 222)], naming: { parts: ["total"], start: 222 } }, today);
  assert.deepEqual(logView(rec, today).naming.parts, ["total"]);
  // The button enters by running number, so IDs follow ACGME's count.
  assert.deepEqual(helperPayload(rec, false).cases.map((c) => c.id), ["bbbbbbbb", "aaaaaaaa"]);
  markEntered(rec, ["bbbbbbbb"]);
  assert.equal(rec.naming.last, 222, "the highest number in ACGME is kept");
  // Another device's older style change keeps the newer count; a newer "start at" resets it.
  ({ rec } = mergeLog(rec, { key, naming: { parts: ["date", "total"], start: 1, last: 0 } }, today));
  assert.equal(rec.naming.start, 222);
  assert.equal(rec.naming.last, 222);
  assert.deepEqual(rec.naming.parts, ["date", "total"]);
  ({ rec } = mergeLog(rec, { key, naming: { parts: ["total"], start: 300, last: 0, setAt: new Date().toISOString() } }, today));
  assert.equal(rec.naming.start, 300);
  assert.equal(rec.naming.last, 0);
});

test("attendings by Egress slot: who's on call, pre-call, running the board and where the rest are", async () => {
  const { slotInfo, cleanAttending, attendingsOf } = await import("../public/core/attendings.js");
  assert.deepEqual(slotInfo("H1 (MOR call)"), { kind: "call", label: "Main OR call", where: "Harper" });
  assert.deepEqual(slotInfo("OB 14 (OB call)"), { kind: "call", label: "OB call", where: "Hutzel" });
  assert.deepEqual(slotInfo("CV (CHR & CSG)"), { kind: "call", label: "Cardiac call", where: "CHR & CSG" });
  assert.equal(slotInfo("H13 (MOR pre call)").kind, "precall");
  assert.equal(slotInfo("H13 OB (OB pre call)").label, "OB pre-call");
  assert.equal(slotInfo("H16 (OB post call)").label, "OB post-call");
  assert.equal(slotInfo("Board Runner").kind, "runner");
  assert.deepEqual(slotInfo("H5 (Meyers)"), { kind: "site", label: "H5 (Meyers)", where: "Meyers lab" });
  assert.equal(slotInfo("H4 (OPSC)").where, "OPSC");
  assert.equal(slotInfo("H2").kind, "slot");
  assert.deepEqual(cleanAttending("Rivers- 8AM"), { name: "Rivers", note: "8AM" });
  assert.deepEqual(cleanAttending("lakeside"), { name: "Lakeside", note: "" });
  assert.deepEqual(cleanAttending("Hill/ Stone"), { name: "Hill/ Stone", note: "" });
  const list = attendingsOf([
    { slot: "H15 (MOR post call)", name: "Post" }, { slot: "H4 (OPSC)", name: "Opsc" }, { slot: "Board Runner", name: "Runner" },
    { slot: "H13 (MOR pre call)", name: "Pre" }, { slot: "H1 (MOR call)", name: "Call- 8AM" }, { slot: "OB 14 (OB call)", name: "" },
  ]);
  assert.deepEqual(list.map((a) => [a.kind, a.name]), [["call", "Call"], ["precall", "Pre"], ["runner", "Runner"], ["site", "Opsc"], ["postcall", "Post"]]); // a blank slot is left out
  assert.deepEqual(attendingsOf(undefined), []);
});

test("the daily sheet places everyone: a procedure, the board runner's list, notes and tonight's attendings", () => {
  const ds = fairnessDataset();
  const date = "2026-11-02";
  ds.daily[date] = {
    date, rooms: [{ or: "1", surgeon: "Surg", staff: "ResA", ja: "", breaks: "" }], opsc: {}, ob: {}, pat: [], night: [],
    procedures: [{ name: "Cath lab", count: "2", mda: "CathMda", staff: "ResC", ja: "" }, { name: "EP lab", count: "1", mda: "EpMda", staff: "", ja: "ResF" }],
    people: [{ name: "ResA", where: "BA", call: "" }, { name: "ResC", where: "Cath lab", call: "" }, { name: "ResE", where: "PACU", call: "Late" }, { name: "ResD", where: "OB", call: "" }],
    egress: {
      attendings: [{ slot: "H1 (MOR call)", name: "Callmda- 8AM" }, { slot: "OB 14 (OB call)", name: "obcall" }, { slot: "Board Runner", name: "Runner" }, { slot: "H13 (MOR pre call)", name: "Premda" }, { slot: "H15 (MOR post call)", name: "Postmda" }],
      residents: [{ name: "ResE", where: "NORA", note: "" }, { name: "ResB", where: "Vacation", note: "" }, { name: "ResA", where: "BR", note: "" }, { name: "ResD", where: "OB CA-1", note: "" }],
    },
    notes: ["ResE to VA after lunch", "Room 9 closes at noon"],
  };
  const m = createModel(ds);
  // Sent to the cath lab from the Resident/CRNA column, with the lab's MDA.
  const c = m.day("c", date);
  assert.deepEqual(c.roles.filter((r) => r.kind === "proc").map((r) => [r.name, r.mda, !!r.asJa]), [["Cath lab", "CathMda", false]]);
  assert.equal(c.roles.some((r) => r.kind === "where"), false); // the list saying "Cath lab" adds nothing more
  assert.equal(headline(c), "Cath lab · CathMda");
  assert.equal(headline(m.day("f", date)), "EP lab · JA · EpMda");
  // Somewhere the call sheet doesn't say, from the dated Egress tab (it wins over the side list's
  // "PACU"), with the side list's Late/Call column beside it.
  const e = m.day("e", date);
  assert.deepEqual(e.roles.filter((r) => r.kind === "where").map((r) => [r.where, r.code]), [["NORA", "NORA"]]);
  assert.equal(e.sheetCall, "Late");
  assert.deepEqual(e.sheetNotes, ["ResE to VA after lunch"]);
  // Their own rotation, a status or a room already given: nothing added.
  assert.equal(m.day("d", date).roles.some((r) => r.kind === "where"), false); // "OB CA-1" is their rotation
  assert.equal(m.day("b", date).roles.some((r) => r.kind === "where"), false); // "Vacation"
  assert.deepEqual(m.day("a", date).roles.map((r) => r.kind), ["room"]);
  assert.deepEqual(m.day("a", date).sheetNotes, []);
  // Tonight: the attendings on call, then pre-call. Post-call isn't tonight. The board runner has
  // its own place: the MDA, and the resident the Egress tab marks "BR" beside them.
  const t = m.tonight(date);
  assert.deepEqual(t.mdaCall.map((a) => [a.label, a.name, a.note, a.where]), [["Main OR call", "Callmda", "8AM", "Harper"], ["OB call", "Obcall", "", "Hutzel"]]);
  assert.deepEqual(t.mdaOther.map((a) => [a.kind, a.name]), [["precall", "Premda"]]);
  assert.equal(t.runner.mda.name, "Runner");
  assert.deepEqual(t.runner.resident, { name: "ResA", id: "a" });
  assert.equal(m.daily(date).runner, t.runner);
  // The board gets a Procedures group.
  assert.equal(m.boardGroup(c), "Procedures");
  // Saved by hand with a misspelling: written back in roster spelling, like the rooms.
  const { changes } = setDaily(ds, date, { ...ds.daily[date], procedures: [{ ...ds.daily[date].procedures[0], staff: "resc" }, ds.daily[date].procedures[1]] });
  assert.deepEqual(canonicalizeDaily(ds, date), []); // already in roster spelling
  assert.equal(ds.daily[date].procedures[0].staff, "ResC");
  assert.ok(changes.some((x) => x.where === "Cath lab" && x.to === "ResC"));
});

test("an old side list on the daily sheet doesn't move anyone off their rotation", () => {
  // 11/30/26: the board runner's side list still held an old month's places (an Acute Pain resident
  // in "Thoracic"), while the dated Egress tab had everyone right.
  const ds = fairnessDataset();
  const rows = ds.months["2026-11"].rows;
  rows.a.rotation = "Acute Pain"; rows.a.days[2] = { t: "AP" };
  const date = "2026-11-02";
  const sheet = (withEgress) => ({
    date, rooms: [], opsc: {}, ob: {}, pat: [], night: [], procedures: [],
    people: [
      { name: "ResA", where: "Thoracic", call: "" }, { name: "ResC", where: "VA", call: "LATE" }, { name: "ResD", where: "CHM", call: "" },
      { name: "ResE", where: "OPSC", call: "" }, { name: "ResF", where: "SGICU", call: "" },
    ],
    egress: withEgress ? { attendings: [], residents: [{ name: "ResA", where: "APS CA-2", note: "" }, { name: "ResC", where: "BA", note: "" }, { name: "ResD", where: "OB CA-1", note: "" }] } : { attendings: [], residents: [] },
  });
  for (const withEgress of [true, false]) {
    ds.daily[date] = sheet(withEgress);
    const m = createModel(ds);
    assert.equal(headline(m.day("a", date)), "Acute Pain", `egress: ${withEgress}`); // not "Thoracic"
    assert.equal(m.day("c", date).roles.length, 0);
    assert.equal(m.day("c", date).sheetCall, ""); // nor its stale "LATE"
  }
  // A side list that agrees with the call sheet is current, and counts when there's no Egress tab.
  rows.a.rotation = "Basic Anesthesia"; rows.a.days[2] = { t: "BA" };
  ds.daily[date] = { ...sheet(false), people: [
    { name: "ResA", where: "NORA", call: "" }, { name: "ResB", where: "BA", call: "" }, { name: "ResC", where: "BA", call: "Late" },
    { name: "ResD", where: "11-9", call: "" }, { name: "ResE", where: "ELECT", call: "" }, { name: "ResF", where: "BA", call: "" },
  ] };
  const m = createModel(ds);
  assert.equal(headline(m.day("a", date)), "NORA");
  assert.equal(m.day("c", date).sheetCall, "Late");
});

test("the daily sheet's own words for places", async () => {
  const { placeCode } = await import("../public/core/model.js");
  for (const [said, code] of [["APS CA-2", "AP"], ["BAV", "BA-V"], ["OB CA-3", "OB"], ["HC CA-2", "HC"], ["Neuro", "HN"], ["Chronic Pain", "CP"],
    ["Elective", "ELECT"], ["11am-9pm", "11-9"], ["BR", "BD"], ["9 icu", "9-ICU"], ["SGICU", "SG-ICU"], ["Cath lab", ""]]) assert.equal(placeCode(said), code, said);
});

test("codes seen on the newer sheets", async () => {
  const { normCode, CODES } = await import("../public/core/codes.js");
  assert.equal(normCode("SIM"), "SIM");
  assert.equal(normCode("PAT/AP"), "PAT/AP");
  assert.equal(CODES["PAT/AP"].group, "PAT");
  assert.equal(normCode("BA- V"), "BA-V");
  assert.equal(normCode("11-6"), "11-6");
  assert.deepEqual(CODES["11-6"].hours, [660, 1080]);
});

test("program events go in each resident's calendar feed, timed in Detroit or all day", () => {
  const ds = fairnessDataset();
  ds.events = [
    { id: "ev1", title: "Holiday Party", date: "2026-11-21", start: "19:00", end: "", place: "Downtown Hall", link: "", rsvpBy: "2026-11-14", rsvpLink: "https://rsvp.example/x", note: "Festive", cancelled: false },
    { id: "ev2", title: "Wellness Day", date: "2026-11-24", start: "", end: "", place: "", link: "https://example.zoom.us/j/1", note: "", cancelled: false },
    { id: "ev3", title: "Cancelled Talk", date: "2026-11-25", start: "07:00", end: "08:00", cancelled: true },
    { id: "ev4", title: "Next Year Gala", date: "2027-03-01", start: "18:00", cancelled: false },
    { id: "ev5", title: "Senior Simulation", date: "2026-11-26", start: "08:00", who: "CA-2 and CA-3 residents", cancelled: false },
    { id: "ev6", title: "Junior Simulation", date: "2026-11-27", start: "08:00", who: "CA-1s", cancelled: false },
  ];
  const m = createModel(ds);
  const ics = buildIcs(m, "a", { from: "2026-11-01", to: "2026-12-31", appUrl: "https://app.example" }).replace(/\r\n /g, "");
  const ev = (uid) => ics.split("BEGIN:VEVENT").find((b) => b.includes(`UID:event-${uid}@`)) || "";
  assert.match(ev("ev1"), /DTSTART;TZID=America\/Detroit:20261121T190000/);
  assert.match(ev("ev1"), /DTEND;TZID=America\/Detroit:20261121T200000/); // an hour when no end is given
  assert.match(ev("ev1"), /SUMMARY:Holiday Party/);
  assert.match(ev("ev1"), /LOCATION:Downtown Hall/);
  assert.match(ev("ev1"), /RSVP by 2026-11-14: https:\/\/rsvp\.example\/x/);
  assert.match(ev("ev1"), /CATEGORIES:Program event/);
  assert.match(ev("ev2"), /DTSTART;VALUE=DATE:20261124/);
  assert.equal(ev("ev3"), ""); // cancelled
  assert.equal(ev("ev4"), ""); // outside the feed's range
  // Another class's session stays off this CA-1's feed and lists; the Events page lists everything.
  assert.equal(ev("ev5"), "");
  assert.match(ev("ev6"), /SUMMARY:Junior Simulation/);
  assert.deepEqual(m.events("2026-11-20", "2026-11-30", "a").map((e) => e.id), ["ev1", "ev2", "ev6"]);
  assert.deepEqual(m.events("2026-11-20", "2026-11-30").map((e) => e.id), ["ev1", "ev2", "ev5", "ev6"]);
  assert.deepEqual(eventClasses("CA-2 and CA-3 residents"), ["CA-2", "CA-3"]);
  assert.deepEqual(eventClasses("Interns"), ["PGY-1"]);
  assert.deepEqual(eventClasses("Residents going to the ASA"), []);
});

// Synthetic people for the checks found in a read of every resident's days (Nov 2026).
function auditDataset() {
  const person = (id, last, first, cls) => ({ id, last, first, preferred: first, cls, canonical: `${last}, ${first}`, aliases: [] });
  const people = [
    person("sable-rae", "Sable", "Rae", "CA-3"), person("sable-jen", "Sable", "Jen", "CA-3"),
    person("thorne-max", "Thorne", "Max", "CA-2"), person("marsh-ivy", "Marsh", "Ivy", "CA-2"), person("wren-tom", "Wren", "Tom", "CA-1"),
  ];
  const rows = {
    "sable-rae": { cls: "CA-3", rotation: "NORA", days: { 1: { t: "NORA" }, 2: { t: "NORA" } } },
    "sable-jen": { cls: "CA-3", rotation: "Obstetrics", days: { 1: { t: "OB" }, 2: { t: "OB" } } },
    "thorne-max": { cls: "CA-2", rotation: "Basic Anesthesia", days: { 1: { t: "Vac" }, 2: { t: "BA" } } },
    "marsh-ivy": { cls: "CA-2", rotation: "Acute Pain", days: { 1: { t: "ASA" }, 2: { t: "AD" }, 3: { t: "AP" } } },
    // Christmas is Friday 12/25: the holiday and its weekend are shaded like a vacation block.
    // 12/14-12/17 is a shaded weekday block with nothing written: a vacation.
    "wren-tom": { cls: "CA-1", rotation: "Basic Anesthesia", days: { 14: { f: "FAE2D5" }, 15: { f: "FAE2D5" }, 16: { f: "FAE2D5" }, 17: { f: "FAE2D5" }, 25: { f: "FAE2D5" }, 26: { f: "FAE2D5" }, 27: { f: "FAE2D5" } } },
  };
  return { people, months: { "2026-12": { rows, days: 31 } }, rotations: {}, daily: {}, directory: { people: {}, places: [] }, settings: {} };
}

test("codes the app doesn't know are shown as typed, never as the month's rotation; a conference is away", () => {
  const m = createModel(auditDataset());
  const asa = m.day("marsh-ivy", "2026-12-01");
  assert.equal(asa.status, "off"); // at the ASA meeting: not at work, no hours
  assert.equal(asa.away, true);
  assert.equal(asa.label, "ASA conference");
  assert.deepEqual(asa.shifts, []);
  const ad = m.day("marsh-ivy", "2026-12-02");
  assert.equal(ad.label, "AD");
  assert.equal(ad.code, null); // not Acute Pain...
  assert.equal(ad.site, null); // ...and not at Harper
  assert.equal(ad.unknownCode, "AD");
  assert.equal(m.day("marsh-ivy", "2026-12-03").code, "AP");
});

test("a holiday weekend is off, not vacation; a shaded weekday block is vacation", () => {
  const m = createModel(auditDataset());
  assert.equal(m.day("wren-tom", "2026-12-25").status, "holiday");
  assert.equal(m.day("wren-tom", "2026-12-26").status, "off");
  assert.equal(m.day("wren-tom", "2026-12-27").status, "off");
  assert.equal(m.day("wren-tom", "2026-12-15").status, "vacation");
});

test("two residents with one surname: a name is read as the one working where it's written", () => {
  const ds = auditDataset();
  setDaily(ds, "2026-12-02", {
    rooms: [{ or: "5", surgeon: "A", staff: "Sable" }, { or: "6", surgeon: "B", staff: "Thorn" }],
    ob: { mda: "Quill", residents: ["Sable"] },
    notes: ["Sable to help in OR 9"],
  });
  const m = createModel(ds);
  assert.equal(m.day("sable-rae", "2026-12-02").roles[0].or, "5"); // NORA, at Harper: the OR room
  assert.equal(m.day("sable-jen", "2026-12-02").roles[0].kind, "ob"); // OB, at Hutzel: the OB box
  assert.equal(m.day("thorne-max", "2026-12-02").roles[0].or, "6"); // a misspelling of someone working at Harper
  // A note naming only the shared surname isn't put on either day.
  assert.deepEqual(m.day("sable-rae", "2026-12-02").sheetNotes, []);
  // A misspelling isn't read as someone who isn't working: on vacation on 12/1, "Thorn" matches nobody.
  setDaily(ds, "2026-12-01", { rooms: [{ or: "6", surgeon: "B", staff: "Thorn" }] });
  const m1 = createModel(ds);
  assert.deepEqual(m1.day("thorne-max", "2026-12-01").roles, []);
  assert.equal(m1.daily("2026-12-01").unmatched[0].name, "Thorn");
});

test("an Egress tab still dated another day says nothing about this one", () => {
  const ds = auditDataset();
  const sheet = (egressDate) => ({
    rooms: [{ or: "5", surgeon: "A", staff: "Thorne" }], egressDate,
    egress: { attendings: [{ slot: "Board Runner", name: "Quill" }, { slot: "H1 (MOR call)", name: "Rook" }], residents: [{ name: "Marsh", where: "PACU" }] },
  });
  setDaily(ds, "2026-12-03", sheet("2026-12-02"));
  let m = createModel(ds);
  assert.equal(m.daily("2026-12-03").egressStale, true);
  assert.deepEqual(m.daily("2026-12-03").attendings, []);
  assert.equal(m.daily("2026-12-03").runner.mda, null);
  assert.deepEqual(m.day("marsh-ivy", "2026-12-03").roles, []);
  setDaily(ds, "2026-12-03", sheet("2026-12-03"));
  m = createModel(ds);
  assert.equal(m.daily("2026-12-03").runner.mda.name, "Quill");
  assert.equal(m.day("marsh-ivy", "2026-12-03").roles[0].where, "PACU");
});

test("a call workbook's older tab never replaces that month; a draft says so", async () => {
  const { zipSync, strToU8 } = await import("fflate");
  const { mergeCallWorkbook } = await import("../lib/dataset.js");
  const cell = (ref, v) => `<c r="${ref}" t="inlineStr"><is><t>${v}</t></is></c>`;
  const col = (n) => { let s = ""; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
  const monthSheet = (days, code) => `<worksheet><sheetData>${[
    `<row r="1">${cell("A1", "Resident")}${cell("B1", "Number")}${cell("C1", "Rotation")}${Array.from({ length: days }, (_, i) => cell(`${col(3 + i)}1`, String(i + 1))).join("")}</row>`,
    `<row r="2">${cell("A2", "CA-1")}</row>`,
    `<row r="3">${cell("A3", "Wren, Tom")}${cell("C3", "Basic Anesthesia")}${cell("D3", code)}</row>`,
  ].join("")}</sheetData></worksheet>`;
  const book = (sheets) => zipSync({
    "xl/workbook.xml": strToU8(`<workbook><sheets>${sheets.map(([name], i) => `<sheet name="${name}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<Relationships>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`),
    ...Object.fromEntries(sheets.map(([, xml], i) => [`xl/worksheets/sheet${i + 1}.xml`, strToU8(xml)])),
  });
  const ds = { people: [], months: {}, rotations: {}, rosters: {}, interns: { weeks: {}, pat: {} }, daily: {}, log: [] };
  mergeCallWorkbook(ds, book([["NOVEMBER, 2026", monthSheet(30, "OPSC")]]), "NOVEMBER 2026 Call Schedule.xlsx");
  const res = mergeCallWorkbook(ds, book([["NOVEMBER, 2026", monthSheet(30, "OLD")], ["DECEMBER, 2026", monthSheet(31, "BA")]]), "DECEMBER 2026 Call Schedule (1st draft).xlsm");
  assert.equal(ds.months["2026-11"].rows["wren-tom"].days[1].t, "OPSC"); // November's own upload stands
  assert.equal(ds.months["2026-12"].rows["wren-tom"].days[1].t, "BA");
  assert.deepEqual(res.months.map((x) => x.month), ["2026-12"]);
  assert.ok(res.warnings.some((w) => /didn't replace the 2026-11/.test(w)));
  assert.equal(ds.months["2026-12"].draft, true);
  assert.equal(ds.months["2026-11"].draft, false);
  assert.equal(createModel({ ...ds, settings: {}, directory: { people: {}, places: [] } }).callDraft("2026-12-05"), true);
  // Someone on November's sheet but not December's has left, unless the year's roster still lists them.
  const two = (code) => monthSheet(31, code).replace("</sheetData>", `<row r="4">${cell("A4", "Marsh, Ivy")}${cell("D4", code)}</row></sheetData>`);
  const ds2 = { people: [], months: {}, rotations: {}, rosters: {}, interns: { weeks: {}, pat: {} }, daily: {}, log: [] };
  mergeCallWorkbook(ds2, book([["NOVEMBER, 2026", two("BA")]]), "NOVEMBER 2026.xlsx");
  mergeCallWorkbook(ds2, book([["DECEMBER, 2026", monthSheet(31, "BA")]]), "DECEMBER 2026.xlsx");
  assert.equal(ds2.people.find((p) => p.id === "marsh-ivy").former, true);
  ds2.rosters = { 2026: { "marsh-ivy": "CA-2", "wren-tom": "CA-1" } };
  mergeCallWorkbook(ds2, book([["DECEMBER, 2026", monthSheet(31, "BA")]]), "DECEMBER 2026.xlsx");
  assert.equal(ds2.people.find((p) => p.id === "marsh-ivy").former, undefined); // on leave for a month, still here
});

test("a role word that fits two residents tells neither it's them, and notes both", () => {
  const ds = auditDataset();
  ds.months["2026-12"].rows["thorne-max"].days[3] = { t: "AP" }; // two CA-2s on Acute Pain on 12/3
  setDaily(ds, "2026-12-03", { rooms: [{ or: "5", surgeon: "A", staff: "Sable", breaks: "AP" }] });
  const m = createModel(ds);
  for (const id of ["marsh-ivy", "thorne-max"]) {
    const d = m.day(id, "2026-12-03");
    assert.equal(d.roles.some((r) => r.kind === "breaks"), false);
    assert.match(d.sheetNotes[0], /"AP" for OR 5 breaks on the sheet means one of (Ivy Marsh or Max Thorne|Max Thorne or Ivy Marsh)\./);
  }
  assert.deepEqual(m.daily("2026-12-03").unmatched[0].among.sort(), ["marsh-ivy", "thorne-max"]);
});
