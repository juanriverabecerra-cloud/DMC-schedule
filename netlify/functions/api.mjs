// All API routes plus the calendar feeds.
import { openStore } from "../../lib/store.js";
import { isAdmin, isViewer, isDemo, feedToken, pidFromToken, surveyKey, configured, env, mailToken, isMailToken } from "../../lib/auth.js";
import { cleanMail, ingestMail, senderRules, SENDER_SALT } from "../../lib/mail-intake.js";
import { demoDataset, demoStore } from "../../lib/demo.js";
import { widgetFeed, planFromQuery } from "../../lib/widget-feed.js";
import {
  normalizeDataset, withDataset, mergeCallWorkbook, mergeRotationsWorkbook, setDaily, deleteDaily, setDirectory, setSettings, setDidactics, deleteDidactics, removePerson, updatePerson, setFairness, roomKeys,
} from "../../lib/dataset.js";
import { createModel } from "../../public/core/model.js";
import { buildIcs, feedRange } from "../../public/core/ics.js";
import { todayLocal, addDays } from "../../public/core/dates.js";
import { shiftBlock } from "../../public/core/requests.js";
import { sheetIdFrom, fetchSheet, readSource, saveSource, readState, saveState, syncDaily, publicStatus, disconnect, announce, markAnnounced, withSyncLock, sheetAudience, noteReach, peekDaily } from "../../lib/daily-sync.js";
import { readXlsx } from "../../lib/xlsx.js";
import { parseDailyWorkbook } from "../../lib/daily-sheet.js";
import { readLog, liveItems, upsert, markDone, sickItem, noCallItem, swapItem, swapUndone, alertSick, keepNoCallList, noCallHistory, forgetNoCallLists } from "../../lib/reqlog.js";
import { cleanScores, summarizeSurvey } from "../../public/core/survey.js";
import { cleanEntries, mergeEntries, mergeRanges, rangesOf, sharedEntries } from "../../public/core/logged.js";
import { dailyAlert, shouldAlert } from "../../public/core/alerts.js";
import { cleanSubscription, phoneId, vapidKeys, sendToPhone, pushSubject, sendToSubs, REQUEST_MODES } from "../../lib/push.js";
import { apnsConfigured, cleanDeviceToken } from "../../lib/apns.js";
import { caseKey, ownsLog, logView, mergeLog, markEntered, helperPayload, SUPERVISORS_KEY, cleanSupervisorList } from "../../lib/caselog.js";
import { devicesKey, isLinked, withDevice, elsewhere } from "../../lib/devices.js";
import { minimumsFromFile } from "../../lib/acgme-report.js";
import { RSVP_DONE, repliedBy } from "../../lib/rsvp-alerts.js";
import crypto from "node:crypto";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const fail = (status, message) => json({ error: message }, status);

// Thrown from inside a save, to stop it and answer with this message.
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function loadDataset(st) {
  return normalizeDataset(await st.getJSON("dataset"));
}

function origin(req) {
  const u = new URL(req.url);
  const host = req.headers.get("x-forwarded-host") || u.host;
  const proto = req.headers.get("x-forwarded-proto") || u.protocol.replace(":", "");
  return `${proto}://${host}`;
}

async function bytesOf(req) {
  return new Uint8Array(await req.arrayBuffer());
}

// Keeps an upload in the inbox and asks a background worker to read it with Claude.
async function queueForReading(st, req, { id, bytes, type, worker }) {
  await st.setBytes(`inbox/${id}`, bytes, type);
  if (!configured().ai) return { ok: true, id, queued: false };
  await st.setJSON(`job/${id}`, { status: "queued", queuedAt: new Date().toISOString() });
  const res = await fetch(`${origin(req)}/bg/${worker}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": req.headers.get("x-admin-key") },
    body: JSON.stringify({ id }),
  }).catch(() => null);
  if (res?.ok || res?.status === 202) return { ok: true, id, queued: true };
  await st.delete(`job/${id}`);
  return { ok: true, id, queued: false };
}

// Lock-screen alerts: everyone who turned them on hears when a day's OR sheet is posted, with
// where they are that day. Subscriptions that no longer exist are dropped.
async function alertDaily(st, ds, date, site) {
  const model = createModel(ds);
  const today = todayLocal();
  return sendToSubs(st, () => true, (sub) => dailyAlert(model, date, sub.pid, today), { site, urgency: "high" });
}

// Logged hours belong to the device that first sends them, so nobody else with the passcode
// can overwrite them. An admin can delete them.
const keyHash = (key) => crypto.createHash("sha256").update(String(key)).digest("base64url");
const goodKey = (key) => typeof key === "string" && key.length >= 16 && key.length <= 200;
const cleanText = (v, n) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);

// Swap requests between residents. Each request and offer remembers the device that made it,
// so only that device can change it; what goes out never includes those keys.
// `linkedPid` is the resident this device is linked to (lib/devices.js), whose requests and offers
// are this device's too, whichever device made them.
function publicSwap(r, mine, linkedPid = null) {
  const { keyHash: k, offers, ...rest } = r;
  const ours = (hash, pid) => (!!mine && hash === mine) || (!!linkedPid && pid === linkedPid);
  return { ...rest, mine: ours(k, r.pid), offers: offers.map(({ keyHash: ok, ...o }) => ({ ...o, mine: ours(ok, o.pid) })) };
}
const pruneSwaps = (list, today) => list.filter((r) => r.end >= addDays(today, -7) && !(r.status === "cancelled" && r.end < today));
const SWAP_CLASSES = ["CA-1", "CA-2", "CA-3"];
// ACGME's own count toward the graduation minimums, from its report (lib/acgme-report.js).
const minimumsKey = (pid) => `acgme-minimums/${pid}`;

// When a calendar app last read someone's feed, so the app stops offering to subscribe. Written at
// most twice a day: calendar apps re-read a feed every hour or so.
async function markCalendarSeen(st, pid) {
  const key = `calseen/${pid}`;
  const was = await st.getJSON(key);
  if (was?.at && Date.now() - Date.parse(was.at) < 12 * 3600e3) return;
  await st.setJSON(key, { at: new Date().toISOString() });
}

export default async function handler(req) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = req.method;
  const demo = isDemo(req);
  const st = demo ? demoStore(openStore()) : openStore();
  // A calendar or widget address carries no passcode, so a demo one says so itself.
  const feedOwner = async (token, kind) => {
    const made = token.startsWith("demo-");
    const ds = made ? demoDataset() : await loadDataset(st);
    const pid = pidFromToken(made ? token.slice(5) : token, ds.people, made ? `${kind}-demo` : kind);
    return pid ? { ds, pid } : null;
  };
  const feedAddress = (kind, pid) => `${demo ? "demo-" : ""}${feedToken(demo ? `${kind}-demo` : kind, pid)}`;
  // Whether this device is linked to a resident (lib/devices.js), and linking it.
  const linkedTo = async (pid, key) => !!pid && goodKey(key) && isLinked(await st.getJSON(devicesKey(pid)), key);
  const linkDevice = (pid, key) => (pid && goodKey(key) ? st.update(devicesKey(pid), (rec) => withDevice(rec, key)) : null);

  try {
    // ---- calendar feed (token in the URL, no passcode) ----
    const cal = path.match(/^\/cal\/([\w-]+)\.ics$/);
    if (cal && method === "GET") {
      const owner = await feedOwner(cal[1], "cal");
      if (!owner) return new Response("Not found", { status: 404 });
      const { ds, pid } = owner;
      const model = createModel(ds);
      const ics = buildIcs(model, pid, { ...feedRange(model, todayLocal()), appUrl: `${origin(req)}/`, didactics: url.searchParams.get("d") !== "0" });
      // A demo feed's stamp goes with the demo program's records, apart from the real ones.
      await markCalendarSeen(cal[1].startsWith("demo-") ? demoStore(openStore()) : st, pid).catch(() => {});
      return new Response(ics, { headers: { "content-type": "text/calendar; charset=utf-8", "cache-control": "public, max-age=900", "content-disposition": "inline; filename=dmc-schedule.ics" } });
    }

    // ---- widget feed (token in the address, like the calendar: a widget can't send a passcode) ----
    const widget = path.match(/^\/api\/widget\/([\w-]+)$/);
    if (widget && method === "GET") {
      const owner = await feedOwner(widget[1], "widget");
      if (!owner) return fail(404, "Not found");
      const { ds, pid } = owner;
      const feed = widgetFeed(createModel(ds), pid, { plan: planFromQuery(pid, url.searchParams.get("x")) });
      return feed ? json(feed, 200, { "cache-control": "private, max-age=60" }) : fail(404, "Not found");
    }

    // ---- the program's emails, sent by the owner's Gmail script (Admin › Email intake) ----
    // No passcode: the private address is the key, like a calendar link. The real program only.
    const mailIn = path.match(/^\/api\/mail\/([\w-]+)$/);
    if (mailIn && method === "POST") {
      if (demo || !isMailToken(mailIn[1])) return fail(404, "Not found");
      const mail = cleanMail(await req.json().catch(() => null));
      if (!mail) return fail(400, "That doesn't look like an email.");
      const queueRead = async (id) => {
        if (!configured().ai) return false;
        const res = await fetch(`${origin(req)}/bg/read-mail`, {
          method: "POST", headers: { "content-type": "application/json", "x-mail-token": mailToken() }, body: JSON.stringify({ id }),
        }).catch(() => null);
        return !!(res && (res.ok || res.status === 202));
      };
      return json(await ingestMail(st, mail, { queueRead }));
    }

    // ---- ACGME's Add Case page reads the ready cases through the resident's private link ----
    // (the Log cases bookmark runs public/acgme.js there; no passcode, so the link is the key).
    const helper = path.match(/^\/api\/acgme\/([\w-]+)$/);
    if (helper) {
      const cors = { "access-control-allow-origin": "https://apps.acgme.org", "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600", vary: "Origin" };
      if (method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      const owner = await feedOwner(helper[1], "acgme");
      if (!owner) return json({ error: "This Log cases button is out of date. Set it up again from the app's Case log." }, 404, cors);
      const key = caseKey(owner.pid);
      // A demo button reads the demo program's case logs, which are kept apart.
      const store = helper[1].startsWith("demo-") ? demoStore(openStore()) : st;
      if (method === "GET") {
        let rec = await store.getJSON(key);
        if (rec && (!rec.helperSeenAt || Date.now() - Date.parse(rec.helperSeenAt) > 6 * 3600e3)) {
          rec = await store.update(key, (r) => (r ? { ...r, helperSeenAt: new Date().toISOString() } : undefined));
        }
        const p = owner.ds.people.find((x) => x.id === owner.pid);
        // When ACGME last counted their minimums: the button fetches the report again when it's old.
        const minimumsAt = (await store.getJSON(minimumsKey(owner.pid)))?.at || null;
        return json({ ...helperPayload(rec, p?.preferred || p?.first || ""), minimumsAt }, 200, cors);
      }
      if (method === "POST") {
        // Sent as plain text so the browser needn't ask first.
        const body = await req.text().then((t) => { try { return JSON.parse(t); } catch { return {}; } });
        const ids = Array.isArray(body.entered) ? body.entered.filter((x) => typeof x === "string").slice(0, 50) : [];
        // ACGME's own "Cases Submitted" count, read off the page: a running-number style can start after it.
        const count = Number.isInteger(body.acgmeCount) && body.acgmeCount >= 0 && body.acgmeCount < 1e6 ? body.acgmeCount : null;
        let changed = 0;
        // ACGME's Supervisor list, kept for everyone's case log when it changes.
        const supervisors = cleanSupervisorList(body.supervisors);
        if (supervisors) {
          const was = await store.getJSON(SUPERVISORS_KEY);
          if (JSON.stringify(was?.list) !== JSON.stringify(supervisors)) await store.setJSON(SUPERVISORS_KEY, { list: supervisors, at: new Date().toISOString() });
        }
        // ACGME's Anesthesiology Minimum report, as the file ACGME made: only the numbers are kept.
        const minimums = body.minimums ? minimumsFromFile(body.minimums) : null;
        if (minimums) await store.setJSON(minimumsKey(owner.pid), { ...minimums, at: new Date().toISOString() });
        if (ids.length || count !== null) {
          await store.update(key, (r) => {
            if (!r) return undefined;
            const next = { ...r, cases: Object.fromEntries(Object.entries(r.cases || {}).map(([id, c]) => [id, { ...c }])) };
            // The Case ID it went in with, when the resident changed it on ACGME's page.
            const caseIds = body.caseIds && typeof body.caseIds === "object" && !Array.isArray(body.caseIds) ? body.caseIds : null;
            changed = ids.length ? markEntered(next, ids, true, { caseIds }) : 0;
            const newCount = count !== null && r.acgmeCount?.n !== count;
            if (newCount) next.acgmeCount = { n: count, at: new Date().toISOString() };
            return changed || newCount ? next : undefined;
          });
        }
        return json({ ok: true, changed, ...(body.minimums ? { minimums: !!minimums } : {}) }, 200, cors);
      }
      return json({ error: "Not found" }, 404, cors);
    }

    if (path === "/api/status") {
      const ds = await loadDataset(st);
      return json({ configured: { ...configured(), appAlerts: apnsConfigured() }, updatedAt: ds.updatedAt, months: Object.keys(ds.months).sort(), people: ds.people.length });
    }

    if (path === "/api/login" && method === "POST") {
      return json({ viewer: isViewer(req), admin: isAdmin(req), demo });
    }

    if (!isViewer(req)) return fail(401, "Passcode required");

    if (path === "/api/data" && method === "GET") {
      // The latest from the live sheet first, if nobody has read it in the last minute.
      await peekDaily(st).catch(() => null);
      const ds = await loadDataset(st);
      const etag = `"${ds.updatedAt || "empty"}"`;
      if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
      return json(ds, 200, { etag });
    }

    const tok = path.match(/^\/api\/caltoken\/([\w-]+)$/);
    if (tok && method === "GET") {
      if (!env("CAL_SECRET") && !env("ADMIN_KEY")) return fail(503, "Calendar feeds need ADMIN_KEY or CAL_SECRET on the server.");
      const url2 = `${origin(req)}/cal/${feedAddress("cal", tok[1])}.ics`;
      return json({ url: url2, webcal: url2.replace(/^https?:/, "webcal:") });
    }

    // ---- this device and the resident using it (lib/devices.js) ----
    // GET: is this device theirs, what of theirs is on other devices, and whether their calendar
    // has subscribed. POST …/link: one tap and their case log and swap requests work here too.
    const meRoute = path.match(/^\/api\/me\/([\w-]+)(\/link)?$/);
    if (meRoute) {
      const pid = meRoute[1];
      const linking = !!meRoute[2];
      if (linking ? method !== "POST" : method !== "GET") return fail(405, "Not allowed");
      const ds = await loadDataset(st);
      if (!ds.people.some((p) => p.id === pid)) return fail(404, "No such resident");
      const key = linking ? (await req.json().catch(() => ({}))).key : req.headers.get("x-device-key") || "";
      if (!goodKey(key)) return fail(400, "Missing device key");
      const today = todayLocal();
      const [devices, caseRec, swapData, hoursRec, calSeen, replied] = await Promise.all([
        st.getJSON(devicesKey(pid)), st.getJSON(caseKey(pid)), st.getJSON("swaps"), st.getJSON(`hours/${pid}`), st.getJSON(`calseen/${pid}`), st.getJSON(RSVP_DONE),
      ]);
      const swaps = (swapData?.list || []).filter((r) => r.end >= addDays(today, -1) && r.status !== "cancelled");
      let linked = isLinked(devices, key);
      if (linking) {
        await linkDevice(pid, key);
        if (caseRec && !ownsLog(caseRec, key)) await st.update(caseKey(pid), (saved) => (saved && !ownsLog(saved, key) ? mergeLog(saved, { key, join: true }, today).rec : undefined));
        linked = true;
      } else if (!linked) {
        // A device that already holds something of theirs, from before devices were linked, is theirs.
        const mine = keyHash(key);
        const holds = ownsLog(caseRec, key) || hoursRec?.keyHash === mine
          || swaps.some((r) => (r.pid === pid && r.keyHash === mine) || r.offers.some((o) => o.pid === pid && o.keyHash === mine));
        if (holds) { await linkDevice(pid, key); linked = true; }
      }
      const now = linked ? await st.getJSON(devicesKey(pid)) : devices;
      return json({ linked, devices: (now?.keys || []).length, elsewhere: linked ? null : elsewhere({ caseRec, swaps, hoursRec, pid }), calendarAt: calSeen?.at || null, rsvpDone: [...repliedBy(replied, pid)] });
    }

    // ---- "I've replied" to an event's RSVP: its reminders stop (lib/rsvp-alerts.js) ----
    if (path === "/api/rsvp" && method === "POST") {
      const body = await req.json().catch(() => ({}));
      const ds = await loadDataset(st);
      if (!ds.people.some((p) => p.id === body.pid)) return fail(404, "No such resident");
      const event = (ds.events || []).find((e) => e.id === body.id);
      if (!event) return fail(404, "That event is gone.");
      const done = body.done !== false;
      await st.update(RSVP_DONE, (saved) => {
        const rec = { ...(saved || {}) };
        const pids = new Set(rec[event.id] || []);
        if (done) pids.add(body.pid); else pids.delete(body.pid);
        if (pids.size) rec[event.id] = [...pids]; else delete rec[event.id];
        // Events more than a month gone take their replies with them.
        const live = new Set((ds.events || []).map((e) => e.id));
        for (const id of Object.keys(rec)) if (!live.has(id)) delete rec[id];
        return rec;
      });
      return json({ ok: true, done });
    }

    const wtok = path.match(/^\/api\/widgettoken\/([\w-]+)$/);
    if (wtok && method === "GET") {
      if (!env("CAL_SECRET") && !env("ADMIN_KEY")) return fail(503, "Widgets need ADMIN_KEY or CAL_SECRET on the server.");
      const ds = await loadDataset(st);
      if (!ds.people.some((p) => p.id === wtok[1])) return fail(404, "No such resident");
      return json({ url: `${origin(req)}/api/widget/${feedAddress("widget", wtok[1])}` });
    }

    const photo = path.match(/^\/api\/photo\/(\d{4}-\d{2}-\d{2})$/);
    if (photo && method === "GET") {
      const img = await st.getBytes(`photo/${photo[1]}`);
      if (!img) return fail(404, "No photo for that day");
      return new Response(img.data, { headers: { "content-type": img.contentType, "cache-control": "private, max-age=3600" } });
    }

    // Shift ratings are kept apart from the dataset: everyone can read the dataset, and these
    // are only ever shown combined, to admins.
    if (path === "/api/survey" && method === "PUT") {
      const body = await req.json();
      const ds = await loadDataset(st);
      const person = ds.people.find((p) => p.id === body.pid);
      if (!person) return fail(400, "Pick yourself first");
      const scores = cleanScores(body.scores);
      if (!Object.keys(scores).length) return fail(400, "Rate at least one shift");
      await st.update("survey", (saved) => {
        const survey = saved || { responses: {} };
        survey.responses[surveyKey(person.id)] = { cls: person.cls, scores };
        return survey;
      });
      return json({ ok: true });
    }

    // ---- lock-screen alerts ----
    if (path === "/api/push/key" && method === "GET") {
      return json({ publicKey: (await vapidKeys(st)).publicKey });
    }
    if (path === "/api/push/subscribe" && method === "POST") {
      const body = await req.json();
      // The iPhone app sends its device token; a browser sends a push subscription.
      const token = body.native ? cleanDeviceToken(body.native.token) : null;
      if (body.native && (body.native.platform !== "ios" || !token)) return fail(400, "That isn't a phone this app can alert.");
      if (token && !apnsConfigured()) return fail(503, "Alerts for the app aren't set up on the server yet.");
      const sub = token ? { apns: token } : cleanSubscription(body.subscription);
      if (!sub) return fail(400, "That isn't a push subscription this app can use.");
      const ds = await loadDataset(st);
      const pid = ds.people.some((p) => p.id === body.pid) ? body.pid : null;
      const id = phoneId(token ? { token } : sub);
      const admin = isAdmin(req);
      await st.update("push/subs", (saved) => {
        const subs = saved || {};
        // Admin devices also hear about residents' requests, as often as the admin chose.
        const mode = REQUEST_MODES.includes(body.mode) ? body.mode : subs[id]?.mode || "smart";
        // Zoom lecture reminders are on unless this phone turned them off.
        const lectures = typeof body.lectures === "boolean" ? body.lectures : subs[id]?.lectures !== false;
        // So are case log nudges (only ever sent to someone who has started a case log).
        const cases = typeof body.cases === "boolean" ? body.cases : subs[id]?.cases !== false;
        subs[id] = { ...sub, pid, admin, mode, lectures, cases, createdAt: subs[id]?.createdAt || new Date().toISOString() };
        return subs;
      });
      return json({ ok: true });
    }
    const pref = path.match(/^\/api\/push\/(lectures|cases)$/);
    if (pref && method === "POST") {
      const body = await req.json();
      if (typeof body.on !== "boolean") return fail(400, "Say on or off");
      const id = phoneId(body);
      await st.update("push/subs", (subs) => {
        if (!subs?.[id]) throw new HttpError(404, "Alerts aren't on for this device.");
        subs[id][pref[1]] = body.on;
        return subs;
      });
      return json({ ok: true });
    }
    if (path === "/api/push/unsubscribe" && method === "POST") {
      const body = await req.json();
      const id = phoneId(body);
      await st.update("push/subs", (subs) => {
        if (!subs?.[id]) return undefined;
        delete subs[id];
        return subs;
      });
      return json({ ok: true });
    }
    if (path === "/api/push/test" && method === "POST") {
      const body = await req.json();
      const sub = ((await st.getJSON("push/subs")) || {})[phoneId(body)];
      if (!sub) return fail(404, "Alerts aren't on for this device. Turn them on again.");
      const r = await sendToPhone(sub, { title: "Alerts are on", body: "You'll hear here when the next day's OR schedule is posted.", url: "/#/today", tag: "test" },
        { keys: await vapidKeys(st), subject: pushSubject(origin(req)), origin: origin(req), ttl: 600, urgency: "high" });
      return r.ok ? json({ ok: true }) : fail(502, `The phone's push service said no (${r.status || "no answer"}). Turn alerts off and on again.`);
    }

    // ---- swap requests ----
    if (path === "/api/swaps" && method === "GET") {
      const today = todayLocal();
      const raw = req.headers.get("x-device-key");
      const mine = raw ? keyHash(raw) : null;
      // The resident this device belongs to: their requests and offers are its own, from any device.
      const me = req.headers.get("x-me") || "";
      const linkedPid = me && (await linkedTo(me, raw)) ? me : null;
      const list = ((await st.getJSON("swaps"))?.list || []).filter((r) => r.end >= addDays(today, -1) && r.status !== "cancelled");
      return json({ swaps: list.map((r) => publicSwap(r, mine, linkedPid)) });
    }
    if (path === "/api/swaps" && method === "POST") {
      const body = await req.json();
      const today = todayLocal();
      const model = createModel(await loadDataset(st));
      const p = model.person(body.pid);
      if (!p || !SWAP_CLASSES.includes(p.cls)) return fail(400, "Pick yourself first (CA-1 to CA-3).");
      if (!goodKey(body.key)) return fail(400, "Missing device key");
      if (!DATE.test(body.date || "") || body.date < today) return fail(400, "Pick an upcoming shift.");
      const block = shiftBlock(model, p.id, body.date);
      if (!block) return fail(400, "The call sheet shows no call shift for you that day.");
      const r = { id: crypto.randomUUID().replace(/-/g, "").slice(0, 12), pid: p.id, cls: p.cls, ...block, note: cleanText(body.note, 200), keyHash: keyHash(body.key), status: "open", offers: [], createdAt: new Date().toISOString() };
      await st.update("swaps", (saved) => {
        const data = saved || { list: [] };
        data.list = pruneSwaps(data.list, today);
        if (data.list.some((x) => x.pid === p.id && x.date === block.date && x.status !== "cancelled")) throw new HttpError(409, "You already asked for a swap for that shift.");
        data.list.push(r);
        return data;
      });
      await linkDevice(p.id, body.key);
      return json({ ok: true, swap: publicSwap(r, r.keyHash) });
    }
    const swap = path.match(/^\/api\/swaps\/([a-z0-9]{6,40})$/);
    if (swap && method === "POST") {
      const body = await req.json();
      const today = todayLocal();
      const key = goodKey(body.key) ? keyHash(body.key) : null;
      const admin = isAdmin(req);
      const model = body.action === "offer" ? createModel(await loadDataset(st)) : null;
      // A request or offer is this device's if it made it, or if the device is linked to whoever did.
      const before = ((await st.getJSON("swaps"))?.list || []).find((x) => x.id === swap[1]);
      const linkedPids = new Set();
      for (const pid of new Set([before?.pid, body.pid, before?.agreed?.pid].filter(Boolean))) if (await linkedTo(pid, body.key)) linkedPids.add(pid);
      const ours = (hash, pid) => (!!key && hash === key) || linkedPids.has(pid);
      // What to tell the chiefs' inbox, once the swap itself is safely saved.
      let inboxUpdate = null, result = null;
      await st.update("swaps", (saved) => {
        const data = saved || { list: [] };
        inboxUpdate = null;
        const now = new Date().toISOString();
        const r = data.list.find((x) => x.id === swap[1]);
        if (!r || r.status === "cancelled") throw new HttpError(404, "That request is gone.");
        const owner = ours(r.keyHash, r.pid);
        const undone = () => { inboxUpdate = () => swapUndone(st, r.id); };
        if (body.action === "offer") {
          if (r.status !== "open") throw new HttpError(409, "That shift already has a taker.");
          if (!key) throw new HttpError(400, "Missing device key");
          const p = model.person(body.pid);
          if (!p || p.id === r.pid) throw new HttpError(400, "Pick yourself first.");
          if (p.cls !== r.cls) throw new HttpError(400, `Swaps stay within the class (${r.cls}).`);
          const earlier = r.offers.find((o) => o.pid === p.id);
          if (earlier && !ours(earlier.keyHash, earlier.pid)) throw new HttpError(403, "Only the device that made this offer can change it.");
          let trade = null;
          if (body.date) {
            trade = DATE.test(body.date) && body.date >= today ? shiftBlock(model, p.id, body.date) : null;
            if (!trade) throw new HttpError(400, "Pick one of your upcoming shifts to trade.");
          }
          r.offers = r.offers.filter((o) => o !== earlier);
          r.offers.push({ pid: p.id, keyHash: key, ...(trade ? { date: trade.date, end: trade.end, label: trade.label } : {}), note: cleanText(body.note, 200), at: now });
        } else if (body.action === "withdraw") {
          const o = r.offers.find((x) => x.pid === body.pid);
          if (!o || !ours(o.keyHash, o.pid)) throw new HttpError(403, "Only the device that made this offer can take it back.");
          if (r.agreed?.pid === o.pid) { r.status = "open"; r.agreed = null; undone(); }
          r.offers = r.offers.filter((x) => x !== o);
        } else if (body.action === "accept") {
          if (!owner) throw new HttpError(403, "Only the device that asked can accept an offer.");
          if (r.status !== "open") throw new HttpError(409, "This swap is already agreed. Undo it first.");
          const o = r.offers.find((x) => x.pid === body.offerPid);
          if (!o) throw new HttpError(404, "That offer was taken back.");
          r.status = "agreed";
          r.agreed = { pid: o.pid, date: o.date || null, end: o.end || null, label: o.label || null, at: now };
          inboxUpdate = () => upsert(st, swapItem(r), (i) => i.type === "swap" && i.swapId === r.id);
        } else if (body.action === "reopen") {
          if (!owner) throw new HttpError(403, "Only the device that asked can change this.");
          r.status = "open";
          r.agreed = null;
          undone();
        } else if (body.action === "cancel") {
          if (!owner && !admin) throw new HttpError(403, "Only the device that asked can cancel this.");
          if (r.status === "agreed") undone();
          r.status = "cancelled";
        } else if (body.action === "emailed") {
          const taker = r.offers.find((x) => x.pid === r.agreed?.pid);
          if (!owner && !(taker && ours(taker.keyHash, taker.pid))) throw new HttpError(403, "Not your swap.");
          r.emailedAt = now;
        } else throw new HttpError(400, "Unknown action");
        result = r;
        return data;
      });
      await inboxUpdate?.();
      if (body.action === "offer") await linkDevice(body.pid, body.key);
      const linkedPid = [result.pid, body.pid].find((x) => x && linkedPids.has(x)) || null;
      return json({ ok: true, swap: publicSwap(result, key, linkedPid) });
    }

    // ---- a sick call or a no-call list, logged for the admins' inbox ----
    if (path === "/api/requests" && method === "POST") {
      const body = await req.json();
      const today = todayLocal();
      const ds = await loadDataset(st);
      const model = createModel(ds);
      if (body.type === "sick") {
        if (!DATE.test(body.date || "") || body.date < addDays(today, -1) || body.date > addDays(today, 7)) return fail(400, "Pick today or tomorrow.");
        const item = sickItem(model, body.pid, body.date);
        if (!item) return fail(400, "Pick yourself first.");
        const { isNew } = await upsert(st, item, (i) => i.type === "sick" && i.pid === item.pid && i.date === item.date);
        // Only the first time: opening the email twice shouldn't buzz anyone twice.
        const alerted = isNew ? await alertSick(st, model, item, origin(req)) : 0;
        return json({ ok: true, alerted });
      }
      if (body.type === "nocall") {
        const item = noCallItem(model, body.pid, body.month, body.picks, body.note);
        if (!item || body.month < today.slice(0, 7)) return fail(400, "Pick yourself and a month.");
        await upsert(st, item, (i) => i.type === "nocall" && i.pid === item.pid && i.month === item.month);
        await keepNoCallList(st, ds, item);
        return json({ ok: true });
      }
      return fail(400, "Unknown request");
    }

    // ---- real hours residents add (only admins can read them) ----
    const hours = path.match(/^\/api\/hours\/([\w-]+)$/);
    if (hours && (method === "PUT" || method === "DELETE")) {
      const pid = hours[1];
      const body = await req.json().catch(() => ({}));
      const ds = await loadDataset(st);
      if (!ds.people.some((p) => p.id === pid)) return fail(404, "No such resident");
      const saved = await st.getJSON(`hours/${pid}`);
      const mine = !!saved && goodKey(body.key) && (saved.keyHash === keyHash(body.key) || (await linkedTo(pid, body.key)));
      if (method === "DELETE") {
        if (saved && !mine && !isAdmin(req)) return fail(403, "Only the device that added these hours, or an admin, can remove them.");
        await st.delete(`hours/${pid}`);
        return json({ ok: true });
      }
      if (typeof body.key !== "string" || body.key.length < 16) return fail(400, "Missing device key");
      const takeover = saved && !mine;
      if (takeover && body.replace !== true) return fail(409, "These hours were first added from another device. Update them there, or replace them from this one.");
      const incoming = cleanEntries(body.entries);
      if (!incoming.length) return fail(400, "No hours found in what was sent.");
      // Taking over starts from this device's hours alone; otherwise new days add to the record.
      const entries = takeover ? incoming : mergeEntries(saved?.entries, incoming);
      const ranges = takeover ? rangesOf(incoming, body.ranges) : mergeRanges(rangesOf(saved?.entries, saved?.ranges), rangesOf(incoming, body.ranges));
      const now = new Date().toISOString();
      const moves = [...(saved?.moves || []), ...(takeover ? [now] : [])].slice(-5);
      // The whole record goes back only to a device that has shown it's theirs: the one that started
      // it, or one that brought some of the very same entries (their own New Innovations export,
      // which takes their password to get). Linking a device alone isn't enough, so a classmate who
      // picks your name can't read your hours.
      const hash = keyHash(body.key);
      const owners = [...new Set([...(saved?.owners || []), ...(saved?.keyHash ? [saved.keyHash] : [])])];
      const proven = !saved || owners.includes(hash) || sharedEntries(saved.entries, incoming) >= Math.min(3, saved.entries?.length || 0);
      await st.setJSON(`hours/${pid}`, {
        keyHash: proven ? hash : saved.keyHash, owners: (proven ? [...owners.filter((x) => x !== hash), hash] : owners).slice(-8),
        entries, ranges, sharedAt: saved?.sharedAt || now, updatedAt: now, moves,
      });
      await linkDevice(pid, body.key);
      const held = saved && !proven ? { entries: saved.entries?.length || 0, from: rangesOf(saved.entries, saved.ranges)[0]?.[0] || null } : null;
      return json({ ok: true, entries: entries.length, updatedAt: now, ...(proven ? { history: { entries, ranges } } : { held }) });
    }

    // ---- each resident's ACGME case log (only the devices it lists can read or change it) ----
    const caselog = path.match(/^\/api\/cases\/([\w-]+)(\/entered)?$/);
    if (caselog) {
      const pid = caselog[1];
      const ds = await loadDataset(st);
      if (!ds.people.some((p) => p.id === pid)) return fail(404, "No such resident");
      const key = req.headers.get("x-device-key") || "";
      if (!goodKey(key)) return fail(400, "Missing device key");
      const helperScript = env("CAL_SECRET") || env("ADMIN_KEY") ? `${origin(req)}/acgme.js?k=${feedAddress("acgme", pid)}` : "";
      const today = todayLocal();
      // Every attending ACGME lists, once anyone's Log cases button has read them.
      const supervisors = async () => (await st.getJSON(SUPERVISORS_KEY))?.list || [];
      // A device linked to the resident (lib/devices.js) joins their log without being asked.
      const linked = await linkedTo(pid, key);
      if (method === "GET" && !caselog[2]) {
        let rec = await st.getJSON(caseKey(pid));
        if (rec && !ownsLog(rec, key) && linked) rec = await st.update(caseKey(pid), (saved) => (saved && !ownsLog(saved, key) ? mergeLog(saved, { key, join: true }, today).rec : undefined));
        if (rec && !ownsLog(rec, key)) return json({ owned: false, count: Object.keys(rec.cases || {}).length, devices: (rec.keys || []).length });
        return json({ ...logView(rec, today), helper: helperScript, supervisors: await supervisors(), minimums: await st.getJSON(minimumsKey(pid)) });
      }
      if (method === "PUT" && !caselog[2]) {
        const body = await req.json().catch(() => ({}));
        let out = {}, joined = false;
        await st.update(caseKey(pid), (saved) => {
          joined = !ownsLog(saved, key);
          out = mergeLog(saved, { ...body, key, join: body.join === true || linked }, today);
          return out.rec;
        });
        if (out.conflict) return json({ owned: false, error: "Your case log is kept on another device." }, 409);
        if (out.full) return fail(413, "The case log is full: enter some cases in ACGME first.");
        if (joined) await linkDevice(pid, key); // the first device to keep it, or one that joined
        return json({ ...logView(out.rec, today), helper: helperScript, supervisors: await supervisors() });
      }
      if (method === "POST" && caselog[2]) {
        const body = await req.json().catch(() => ({}));
        let allowed = true;
        const rec = await st.update(caseKey(pid), (saved) => {
          allowed = ownsLog(saved, key) || linked;
          if (!allowed) return undefined;
          const next = { ...saved, cases: Object.fromEntries(Object.entries(saved.cases || {}).map(([id, c]) => [id, { ...c }])) };
          return markEntered(next, Array.isArray(body.ids) ? body.ids.slice(0, 200) : [], body.on !== false) ? next : undefined;
        });
        if (!allowed) return fail(403, "Your case log is kept on another device.");
        return json({ ...logView(rec, today), helper: helperScript });
      }
    }

    // ---- admin only below ----
    const didPdf = path.match(/^\/api\/didactics\/(\d{4}-\d{2})\/pdf$/);
    if (didPdf && method === "GET") {
      const pdf = await st.getBytes(`didactics-pdf/${didPdf[1]}`);
      if (!pdf) return fail(404, "No PDF for that month");
      return new Response(pdf.data, { headers: { "content-type": "application/pdf", "content-disposition": `inline; filename=conference-schedule-${didPdf[1]}.pdf`, "cache-control": "private, max-age=3600" } });
    }

    if (!isAdmin(req)) return fail(403, "Admin key required");

    // Email intake: the address for the Gmail script, and what came in lately.
    if (path === "/api/mail-intake" && method === "GET") {
      const log = (await st.getJSON("mail-log")) || { list: [] };
      return json({ address: !demo && mailToken() ? `${origin(req)}/api/mail/${mailToken()}` : "", senders: { ...senderRules(), salt: SENDER_SALT }, lastAt: log.lastAt || null, list: log.list.slice(0, 30), ai: configured().ai });
    }

    if (path === "/api/upload/call" && method === "POST") {
      const bytes = await bytesOf(req);
      const { ds, result: summary } = await withDataset(st, (d) => mergeCallWorkbook(d, bytes, url.searchParams.get("name") || ""));
      return json({ ok: true, summary, updatedAt: ds.updatedAt });
    }

    if (path === "/api/upload/rotations" && method === "POST") {
      const bytes = await bytesOf(req);
      const { ds, result: summary } = await withDataset(st, (d) => mergeRotationsWorkbook(d, bytes, url.searchParams.get("name") || "", url.searchParams.get("ay")));
      return json({ ok: true, summary, updatedAt: ds.updatedAt });
    }

    const daily = path.match(/^\/api\/daily\/(\d{4}-\d{2}-\d{2})$/);
    if (daily && method === "PUT") {
      const date = daily[1];
      const body = await req.json();
      // A photo read from the inbox is filed under the date it was saved for.
      if (/^[\w-]{6,64}$/.test(body.photo || "")) {
        const img = await st.getBytes(`inbox/${body.photo}`);
        if (img) {
          await st.setBytes(`photo/${date}`, img.data, img.contentType);
          await st.delete(`inbox/${body.photo}`);
          await st.delete(`job/${body.photo}`);
        }
      }
      const hasPhoto = !!(await st.getBytes(`photo/${date}`));
      const { ds, send, saved, changes } = await withSyncLock(st, async () => {
        const sync = await readState(st);
        let willSend = false;
        const { ds: stored, result } = await withDataset(st, (d) => {
          // A sheet that only came from the live workbook hasn't been announced yet: saving it here counts.
          const isNew = !d.daily[date] || (d.daily[date].source === "sheet" && !sync.days[date]?.alertedAt);
          // When phones were told, and when it last changed, are the server's own record, whatever
          // the editor sends back.
          const out = setDaily(d, date, { ...body, hasPhoto, postedAt: d.daily[date]?.postedAt || "", editedAt: new Date().toISOString() });
          // An admin's own fix is what the day is from now on: the live sheet is compared with it.
          if (out.daily.postedAt) out.daily.postedKeys = roomKeys(out.daily);
          // The first save of a day's sheet tells everyone; a later fix only when the admin asks.
          willSend = (isNew || body.notify === true) && shouldAlert(date, todayLocal());
          if (willSend) markAnnounced(sync, d, date);
          return out;
        });
        if (willSend) await saveState(st, sync);
        return { ds: stored, send: willSend, saved: result.daily, changes: result.changes };
      }, { wait: true });
      let alerted = 0;
      if (send) {
        const reach = await sheetAudience(st, createModel(ds), date, todayLocal());
        alerted = await alertDaily(st, ds, date, origin(req));
        await noteReach(st, date, { ...reach, sent: alerted });
      }
      return json({ ok: true, daily: saved, changes, updatedAt: ds.updatedAt, alerted });
    }
    if (daily && method === "DELETE") {
      const { ds } = await withDataset(st, (d) => deleteDaily(d, daily[1]));
      await st.delete(`photo/${daily[1]}`);
      return json({ ok: true, updatedAt: ds.updatedAt });
    }

    // Daily-sheet photo: no date needed up front; the reader finds the date printed on the sheet.
    if (path === "/api/photo" && method === "POST") {
      const type = req.headers.get("content-type") || "image/jpeg";
      if (!/^image\/(jpeg|png|webp|gif)$/.test(type)) return fail(415, "Upload a JPEG, PNG, WebP or GIF image");
      const id = `${todayLocal()}-${crypto.randomUUID().slice(0, 8)}`;
      return json(await queueForReading(st, req, { id, bytes: await bytesOf(req), type, worker: "parse-photo" }));
    }

    // Monthly conference schedule (PDF): read in the background, reviewed, then saved by month.
    if (path === "/api/didactics/pdf" && method === "POST") {
      const type = (req.headers.get("content-type") || "").split(";")[0];
      if (type !== "application/pdf") return fail(415, "Upload the conference schedule as a PDF");
      const id = `did-${todayLocal()}-${crypto.randomUUID().slice(0, 8)}`;
      return json(await queueForReading(st, req, { id, bytes: await bytesOf(req), type, worker: "parse-didactics" }));
    }

    const did = path.match(/^\/api\/didactics\/(\d{4}-\d{2})$/);
    if (did && method === "PUT") {
      const month = did[1];
      const body = await req.json();
      if (/^[\w-]{6,64}$/.test(body.pdf || "")) {
        const pdf = await st.getBytes(`inbox/${body.pdf}`);
        if (pdf) {
          await st.setBytes(`didactics-pdf/${month}`, pdf.data, "application/pdf");
          await st.delete(`inbox/${body.pdf}`);
          await st.delete(`job/${body.pdf}`);
        }
      }
      const hasPdf = !!(await st.getBytes(`didactics-pdf/${month}`));
      const { ds, result } = await withDataset(st, (d) => setDidactics(d, month, body.data || body, { hasPdf }));
      return json({ ok: true, didactics: result.didactics, changes: result.changes, updatedAt: ds.updatedAt });
    }
    if (did && method === "DELETE") {
      const { ds } = await withDataset(st, (d) => deleteDidactics(d, did[1]));
      await st.delete(`didactics-pdf/${did[1]}`);
      return json({ ok: true, updatedAt: ds.updatedAt });
    }

    const job = path.match(/^\/api\/job\/([\w-]{6,64})$/);
    if (job && method === "GET") {
      return json((await st.getJSON(`job/${job[1]}`)) || { status: "none" });
    }

    if (path === "/api/directory" && method === "PUT") {
      const body = await req.json();
      const { ds, result: summary } = await withDataset(st, (d) => setDirectory(d, body));
      return json({ ok: true, summary, updatedAt: ds.updatedAt });
    }

    // ---- the live daily sheet (the link stays on the server) ----
    if (path === "/api/daily-source" && method === "GET") {
      return json(publicStatus(await readSource(st), await readState(st)));
    }
    if (path === "/api/daily-source" && method === "PUT") {
      const body = await req.json();
      const id = sheetIdFrom(body.url);
      if (!id) return fail(400, "That doesn't look like a Google Sheets link.");
      try {
        parseDailyWorkbook(readXlsx(await fetchSheet(id)));
      } catch (err) {
        return fail(400, `The app couldn't read that sheet: ${err?.message || "unknown problem"}`);
      }
      await saveSource(st, id);
      const state = await syncDaily(st, { site: origin(req), wait: true });
      return json(publicStatus(await readSource(st), state));
    }
    if (path === "/api/daily-source" && method === "DELETE") {
      await disconnect(st);
      return json(publicStatus(null, null));
    }
    if (path === "/api/daily-source/check" && method === "POST") {
      const state = await syncDaily(st, { site: origin(req), wait: true });
      return json({ ...publicStatus(await readSource(st), state), updatedAt: (await loadDataset(st)).updatedAt });
    }
    if (path === "/api/daily-source/alert" && method === "POST") {
      return json(await withSyncLock(st, async () => {
        const state = await readState(st);
        const ds = await loadDataset(st);
        if (!state.date || !ds.daily[state.date] || !shouldAlert(state.date, todayLocal())) throw new HttpError(400, "There's no upcoming sheet to announce.");
        const alerted = await announce(st, ds, state, state.date, { site: origin(req) });
        return { ...publicStatus(await readSource(st), state), alerted };
      }, { wait: true }));
    }

    if (path === "/api/requests" && method === "GET") {
      const log = await readLog(st);
      return json({ items: liveItems(log.list, todayLocal()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), digestAt: log.digestAt });
    }
    if (path === "/api/requests/no-call-history" && method === "GET") {
      return json({ history: await noCallHistory(st, await loadDataset(st)) });
    }
    if (path === "/api/requests/done" && method === "POST") {
      const body = await req.json();
      const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 200) : [];
      const log = await markDone(st, ids, body.done !== false);
      return json({ ok: true, items: liveItems(log.list, todayLocal()) });
    }
    if (path === "/api/push/mode" && method === "POST") {
      const body = await req.json();
      if (!REQUEST_MODES.includes(body.mode)) return fail(400, "Unknown setting");
      const id = phoneId(body);
      await st.update("push/subs", (subs) => {
        if (!subs?.[id]) throw new HttpError(404, "Alerts aren't on for this device.");
        Object.assign(subs[id], { admin: true, mode: body.mode });
        return subs;
      });
      return json({ ok: true });
    }

    if (path === "/api/hours" && method === "GET") {
      const ds = await loadDataset(st);
      const out = {};
      await Promise.all(ds.people.map(async (p) => {
        const rec = await st.getJSON(`hours/${p.id}`);
        if (rec?.entries?.length) out[p.id] = { entries: rec.entries, sharedAt: rec.sharedAt, updatedAt: rec.updatedAt, moves: rec.moves || [] };
      }));
      return json({ people: out });
    }

    if (path === "/api/survey/results" && method === "GET") {
      const survey = (await st.getJSON("survey")) || { responses: {} };
      return json(summarizeSurvey(Object.values(survey.responses)));
    }

    if (path === "/api/fairness" && method === "PUT") {
      const body = await req.json();
      const { ds, result: fairness } = await withDataset(st, (d) => setFairness(d, body));
      return json({ ok: true, fairness, updatedAt: ds.updatedAt });
    }

    if (path === "/api/settings" && method === "PUT") {
      const body = await req.json();
      const { ds } = await withDataset(st, (d) => setSettings(d, body));
      return json({ ok: true, updatedAt: ds.updatedAt });
    }

    const person = path.match(/^\/api\/people\/([\w-]+)$/);
    if (person && method === "PATCH") {
      const body = await req.json();
      const { ds, result: p } = await withDataset(st, (d) => {
        const found = updatePerson(d, person[1], body);
        if (!found) throw new HttpError(404, "No such person");
        return found;
      });
      return json({ ok: true, person: p, updatedAt: ds.updatedAt });
    }
    if (person && method === "DELETE") {
      const { ds, result: p } = await withDataset(st, (d) => {
        const gone = removePerson(d, person[1]);
        if (!gone) throw new HttpError(404, "No such person");
        return gone;
      });
      await st.delete(`hours/${p.id}`); // their logged hours and requests leave with them
      await forgetNoCallLists(st, p.id);
      return json({ ok: true, removed: p.id, updatedAt: ds.updatedAt });
    }

    if (path === "/api/export" && method === "GET") {
      const ds = await loadDataset(st);
      return new Response(JSON.stringify(ds, null, 1), { headers: { "content-type": "application/json", "content-disposition": `attachment; filename=dmc-schedule-backup-${todayLocal()}.json` } });
    }

    if (path === "/api/import" && method === "POST") {
      const body = await req.json();
      const looksRight = Array.isArray(body?.people) && body.people.every((p) => typeof p?.id === "string" && typeof p?.last === "string") && body.months && typeof body.months === "object";
      if (!looksRight) return fail(400, "That file doesn't look like a backup from this app.");
      const ds = normalizeDataset(body);
      ds.updatedAt = new Date().toISOString();
      await st.update("dataset", () => ds);
      return json({ ok: true, updatedAt: ds.updatedAt });
    }

    return fail(404, "Unknown route");
  } catch (err) {
    if (err instanceof HttpError) return fail(err.status, err.message);
    if (err instanceof SyntaxError) return fail(400, "That request couldn't be read.");
    console.error(err);
    // Admins see why an upload failed; nobody else needs server details.
    return fail(500, isAdmin(req) ? err?.message || "Server error" : "Something went wrong on the server.");
  }
}

export const config = { path: ["/api/*", "/cal/*"] };
