import { h, icon, card, avatar, classPill, dayChips, emptyState, numberButtons } from "../ui.js";
import { monthKey, monthDates, addMonths, fmtMonth, fmtDate, dow, parts, DOW_LETTER, academicYearOf, MONTH_SHORT, todayLocal } from "../../core/dates.js";
import { headline } from "../../core/model.js";
import { SITES, GROUP_COLORS, groupOfRotation } from "../../core/codes.js";
import { hoursReport } from "../../core/hours.js";
import { actualFor } from "../logged.js";
import { openDaySheet, subscribeCard, conflictNote, callDraftNote } from "./common.js";
import { didacticsPersonCard } from "./didactics.js";
import { goldenDays } from "../../core/daysoff.js";
import { dayDecor } from "../../core/decor.js";

// The call sheet's colors, under the month: where the colors are.
const LEGEND = [
  ["late", "Late resident", "Green on the call sheet. Finish at your site, then help at Harper until 6p."],
  ["call24", "24-hr call", "Friday (blue) and Saturday (H1) only. 6a to 6a, so it covers that night."],
  ["call12", "12-hr call", "H2. Saturday and Sunday only, 6a to 6p."],
  ["night", "Night float", "NF. 6p to 6a, Sunday to Thursday nights. Friday and Saturday nights belong to the 24."],
  ["senior", "CA-3 10p–7a", "\"10-7\" on the call sheet: 10p to 7a."],
  ["ob", "11 to 9", "CA-1 OB rotation at Hutzel. Monday to Friday, 11a to 9p (\"11-9\" on the call sheet)."],
  ["cardiac", "Cardiac call", "Magenta week on the call sheet."],
  ["vac", "Vacation", "Vac, or the peach block around it."],
  ["pc", "Post-call", "PC: post-call day off."],
];

function cellCode(d) {
  if (d.call === "NF") return "NF";
  if (d.call === "10-7") return "10–7";
  if (d.call === "H1") return "H1";
  if (d.call === "H2") return "H2";
  if (d.status === "vacation") return "Vac";
  if (d.status === "postcall") return "PC";
  if (d.status === "holiday") return "Hol";
  if (d.status === "off") return "";
  const room = d.roles.find((r) => r.kind === "room");
  if (room) return `OR${room.or}`;
  return d.code || d.raw || (d.status === "planned" ? "·" : "");
}

function marks(d) {
  const m = [];
  if (d.late) m.push("var(--late)");
  if (d.call === "H1" || d.call === "24") m.push("var(--call24)");
  if (d.call === "H2") m.push("var(--call12)");
  if (d.call === "NF") m.push("var(--night)");
  if (d.call === "10-7") m.push("var(--senior)");
  if (d.cardiac) m.push("var(--cardiac)");
  return m;
}

export function monthGrid(ctx, pid, month, onPick) {
  const { model, state } = ctx;
  const dates = monthDates(month);
  const lead = dow(dates[0]);
  const golden = goldenDays(model, pid, dates[0], dates[dates.length - 1]);
  return h("div", { class: "month" },
    DOW_LETTER.map((l) => h("div", { class: "hd" }, l)),
    Array.from({ length: lead }, () => h("div", { class: "mcell empty" })),
    dates.map((date) => {
      const d = model.day(pid, date);
      const off = ["off", "holiday", "postcall"].includes(d.status);
      const decor = dayDecor(model, pid, date); // Christmas, a party…
      return h("button", {
        class: `mcell${date === state.today ? " today" : ""}${date === state.date ? " sel" : ""}${off ? " off" : ""}${d.status === "vacation" ? " vac" : ""}${golden.has(date) ? " golden" : ""}`,
        vars: { "--c": d.status === "work" ? d.color : "transparent" },
        "aria-label": `${date}: ${headline(d)}${decor ? `, ${decor.label}` : ""}`,
        onclick: () => onPick(date),
      },
      decor ? h("span", { class: "decor", title: decor.label, "aria-hidden": "true" }, decor.emoji) : null,
      h("span", { class: "d" }, parts(date).d),
      h("span", { class: "c" }, cellCode(d)),
      h("span", { class: "marks" }, marks(d).map((c) => h("i", { vars: { "--m": c } }))));
    }),
  );
}

export function renderPerson(ctx, pid) {
  const { model, state } = ctx;
  const p = model.person(pid);
  if (!p) return emptyState("user", "Not found", "This person isn't in the schedule.");
  const root = h("div");
  const contact = model.dir.resident(pid);
  const d = model.day(pid, state.date);

  root.append(h("section", { class: "card card-pad", style: { display: "flex", gap: "14px", alignItems: "center" } },
    avatar(model, pid, "lg"),
    h("div", { style: { flex: 1, minWidth: 0 } },
      h("div", { style: { fontSize: "20px", fontWeight: 700 } }, model.name(pid)),
      h("div", { class: "muted small", style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" } },
        classPill(p.cls), model.rotationFor(pid, monthKey(state.date)) || ""),
      contact ? h("div", { class: "numrow" }, numberButtons(model.dir, contact.numbers)) : null),
  ));

  root.append(h("section", { class: "card hero", vars: { "--rot": d.color }, onclick: () => openDaySheet(ctx, pid, state.date), style: { cursor: "pointer" } },
    h("div", { class: "eyebrow" }, state.date === state.today ? `Today · ${fmtDate(state.date, "long")}` : fmtDate(state.date, "long")),
    h("h2", { style: { fontSize: "20px" } }, headline(d)),
    h("div", { class: "subtitle" }, [d.rotation || d.label, SITES[d.site]?.short].filter(Boolean).join(" · ")),
    h("div", { class: "chips" }, dayChips(d)),
    conflictNote(ctx, d),
    callDraftNote(ctx, state.date)));

  let month = state.personMonth?.[pid] || monthKey(state.date);
  const gridHolder = h("div");
  const title = h("span");
  const drawMonth = () => {
    title.textContent = fmtMonth(month);
    const sheet = model.ds.months?.[month];
    gridHolder.replaceChildren(...[
      sheet?.draft ? h("p", { class: "small", style: { margin: "6px 14px 0", color: "var(--warn)", textAlign: "center" } },
        `${sheet.mailAt ? `Draft emailed ${fmtDate(todayLocal(new Date(sheet.mailAt)), "md")}` : "A draft"}: it can still change until the final comes.`) : null,
      monthGrid(ctx, pid, month, (date) => openDaySheet(ctx, pid, date)),
    ].filter(Boolean));
    state.personMonth = { ...(state.personMonth || {}), [pid]: month };
    drawHours();
  };
  const hoursHolder = h("div");
  const drawHours = () => {
    hoursHolder.replaceChildren();
    if (p.cls === "PGY-1" || !model.months.includes(month)) return;
    const dates = monthDates(month);
    const actual = pid === state.me ? actualFor(model, pid) : null;
    const rep = hoursReport(model, pid, dates[0], dates[dates.length - 1], { actual });
    const max = Math.max(90, ...rep.weeks.map((w) => w.hours));
    hoursHolder.append(card(actual ? "Weekly hours (logged + predicted)" : "Weekly hours (estimate)", h("div", null,
      h("div", { class: "bars" },
        h("div", { class: "line80", style: { bottom: `${(80 / max) * 0.78 * 120 + 18}px` }, title: "80-hour limit" }),
        rep.weeks.map((w) => h("div", { class: "b" },
          h("b", null, w.known ? Math.round(w.hours) : "—"),
          h("i", { style: { height: `${(w.hours / max) * 78}%`, background: w.hours > 80 ? "var(--gap)" : w.hours > 70 ? "var(--warn)" : "var(--accent)" } }),
          h("span", null, `${parts(w.start).m}/${parts(w.start).d}`)))),
      rep.flags.length ? h("div", { class: "chips", style: { marginTop: "10px" } }, rep.flags.map((f) => h("span", { class: `chip long ${f.level}` }, f.text))) : null,
    )));
  };
  root.append(h("section", { class: "card" },
    h("div", { class: "card-pad", style: { display: "flex", alignItems: "center", paddingBottom: "0" } },
      h("button", { class: "iconbtn", "aria-label": "Previous month", onclick: () => { month = addMonths(month, -1); drawMonth(); } }, icon("left")),
      h("div", { style: { flex: 1, textAlign: "center", fontWeight: 700 } }, title),
      h("button", { class: "iconbtn", "aria-label": "Next month", onclick: () => { month = addMonths(month, 1); drawMonth(); } }, icon("right"))),
    gridHolder,
    h("div", { class: "chips", style: { padding: "0 12px 12px" } },
      h("span", { class: "chip late" }, "Late"), h("span", { class: "chip call24" }, "24h"), h("span", { class: "chip call12" }, "12h"),
      h("span", { class: "chip night" }, "NF"), h("span", { class: "chip senior" }, "10–7"), h("span", { class: "chip cardiac" }, "Cardiac")),
    h("details", { class: "legend" }, h("summary", null, "What the colors mean"),
      h("ul", { class: "list" }, LEGEND.map(([cls, label, text]) =>
        h("li", { class: "row", style: { minHeight: "48px" } }, h("span", { class: `chip ${cls}`, style: { minWidth: "112px", justifyContent: "center" } }, label), h("div", { class: "main small muted" }, text)))))));
  root.append(hoursHolder);
  drawMonth();

  const ay = academicYearOf(state.date);
  const months = Array.from({ length: 12 }, (_, i) => addMonths(`${ay}-07`, i));
  const rots = months.map((m) => [m, model.rotationFor(pid, m)]).filter(([, r]) => r);
  if (rots.length) {
    root.append(card(`Rotations ${ay}–${String(ay + 1).slice(2)}`, h("ul", { class: "list" }, rots.map(([m, r]) => {
      const [, mm] = m.split("-").map(Number);
      return h("li", { class: "row tap", style: { minHeight: "44px" }, onclick: () => { month = m; drawMonth(); window.scrollTo({ top: 0, behavior: "smooth" }); } },
        h("span", { style: { width: "36px", fontWeight: 700, color: m === monthKey(state.today) ? "var(--accent)" : "var(--muted)" } }, MONTH_SHORT[mm - 1]),
        h("span", { class: "dotc", vars: { "--c": GROUP_COLORS[groupOfRotation(r)] || "#b0b8c4" } }),
        h("div", { class: "main" }, r));
    })), { pad: false }));
  }

  const did = didacticsPersonCard(ctx, pid);
  if (did) root.append(did);

  if (p.cls !== "PGY-1") root.append(subscribeCard(ctx, pid));
  if (state.me !== pid) {
    root.append(h("button", { class: "btn block sm", onclick: () => { ctx.setMe(pid); ctx.go("today"); } }, icon("user"), "This is me"));
  }
  return root;
}
