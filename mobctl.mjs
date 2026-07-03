#!/usr/bin/env node
// mobctl — LLM-native driver for a *physical* iPhone, over Appium / WebDriverAgent.
//
// It exposes a tiny set of high-level verbs (observe / tap / type / swipe / scroll /
// launch / deeplink / assert) designed to be driven by an AI agent, not a human:
//   - `observe` returns a COMPACT text UI tree (one line per element) instead of a
//     heavy screenshot — cheap to feed to an LLM, and elements are targeted by their
//     accessibility id (testID) rather than by pixel guessing.
//   - the WebDriverAgent session is self-healing: it dies after ~90s of inactivity,
//     so every command transparently recreates it if needed.
//   - zero npm dependencies: Node 20+ only (global fetch). State persists across
//     invocations via a small session file.
//
// Config resolution (first match wins):
//   1. --config <path> flag
//   2. $MOBCTL_CONFIG
//   3. ./mobctl.config.json   (cwd)
//   4. ~/.mobctl.json
// Individual fields can be overridden by env:
//   MOBCTL_APPIUM_URL, MOBCTL_UDID, MOBCTL_DEVICE_NAME, MOBCTL_TEAM_ID,
//   MOBCTL_BUNDLE_ID, MOBCTL_SCHEME, MOBCTL_SESSION_FILE, MOBCTL_SHOT_DIR
//
// Usage:
//   node mobctl.mjs session                       → create/ensure session (builds+signs WDA on first run)
//   node mobctl.mjs observe [--full] [--shot]      → compact UI tree (+ optional screenshot)
//   node mobctl.mjs shot [name]                    → full-quality screenshot into the shot dir
//   node mobctl.mjs tap --id <testID> | --text <s> | --xy <x,y>
//   node mobctl.mjs type "<text>" [--id <testID>] [--enter]
//   node mobctl.mjs swipe up|down|left|right [--dist short|medium|full]
//   node mobctl.mjs scrollto --id <testID> | --text <s> [--dir up|down] [--max N]
//   node mobctl.mjs launch [<bundleId>] [--fresh]
//   node mobctl.mjs kill [<bundleId>]
//   node mobctl.mjs deeplink <url>
//   node mobctl.mjs assert --id <testID> | --text <s> [--absent]
//   node mobctl.mjs quit                           → close the WDA session
//   node mobctl.mjs raw "mobile: <cmd>" '<jsonArgs>'   → escape hatch: run an arbitrary command

import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve, join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------- config ----------
function firstExisting(paths) {
  for (const p of paths) if (p && existsSync(p)) return p;
  return null;
}
function loadConfig(cliConfigPath) {
  const path =
    cliConfigPath ||
    process.env.MOBCTL_CONFIG ||
    firstExisting([resolve(process.cwd(), "mobctl.config.json"), join(homedir(), ".mobctl.json")]);
  let file = {};
  if (path && existsSync(path)) {
    try { file = JSON.parse(readFileSync(path, "utf8") || "{}"); }
    catch (e) { fail(`could not parse config file ${path}: ${e.message}`); }
  }

  const caps = {
    platformName: "iOS",
    "appium:automationName": "XCUITest",
    "appium:xcodeSigningId": "Apple Development",
    "appium:usePrebuiltWDA": false,
    "appium:wdaLaunchTimeout": 180000,
    "appium:wdaConnectionTimeout": 180000,
    "appium:showXcodeLog": false,
    "appium:newCommandTimeout": 0,
    "appium:waitForQuiescence": false,
    ...(file.capabilities || {}),
  };
  // env overrides for the fields people most commonly need to set per-machine
  if (process.env.MOBCTL_UDID) caps["appium:udid"] = process.env.MOBCTL_UDID;
  if (process.env.MOBCTL_DEVICE_NAME) caps["appium:deviceName"] = process.env.MOBCTL_DEVICE_NAME;
  if (process.env.MOBCTL_TEAM_ID) caps["appium:xcodeOrgId"] = process.env.MOBCTL_TEAM_ID;

  const app = { ...(file.app || {}) };
  if (process.env.MOBCTL_BUNDLE_ID) app.bundleId = process.env.MOBCTL_BUNDLE_ID;
  if (process.env.MOBCTL_SCHEME) app.scheme = process.env.MOBCTL_SCHEME;

  const cfg = {
    appiumUrl: process.env.MOBCTL_APPIUM_URL || file.appiumUrl || "http://127.0.0.1:4723",
    sessionFile: process.env.MOBCTL_SESSION_FILE || file.sessionFile || join(tmpdir(), "mobctl-session.json"),
    screenshotDir: process.env.MOBCTL_SHOT_DIR || file.screenshotDir || "./mobctl-artifacts",
    capabilities: caps,
    app,
  };

  if (!cfg.capabilities["appium:udid"]) {
    fail(
      "No device UDID configured.\n" +
        "  Set it in mobctl.config.json (capabilities.\"appium:udid\") or via MOBCTL_UDID.\n" +
        "  Find it with:  xcrun xctrace list devices"
    );
  }
  if (!cfg.capabilities["appium:xcodeOrgId"]) {
    fail(
      "No Apple Team ID configured.\n" +
        "  Set it in mobctl.config.json (capabilities.\"appium:xcodeOrgId\") or via MOBCTL_TEAM_ID.\n" +
        "  It's the 10-char team id from your Apple developer account."
    );
  }
  return cfg;
}
function fail(msg) {
  console.error(`mobctl: ${msg}`);
  process.exit(1);
}

// ---------- HTTP helpers (W3C WebDriver / Appium) ----------
function makeHttp(base) {
  return async function http(method, path, body) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    if (!res.ok) {
      const v = json?.value || {};
      const msg = v.message || json.raw || res.statusText;
      const err = new Error(`HTTP ${res.status} on ${method} ${path}: ${String(msg).split("\n")[0]}`);
      err.status = res.status; err.appium = v;
      throw err;
    }
    return json.value;
  };
}

// ---------- session state ----------
function makeSession(CFG, http) {
  function loadSession() {
    if (!existsSync(CFG.sessionFile)) return null;
    try { return JSON.parse(readFileSync(CFG.sessionFile, "utf8")); } catch { return null; }
  }
  function saveSession(s) { writeFileSync(CFG.sessionFile, JSON.stringify(s, null, 2)); }
  function clearSession() { try { rmSync(CFG.sessionFile); } catch {} }

  async function sessionAlive(id) {
    // /window/rect is reliable even at springboard; /source breaks (stale app ref) outside an app.
    try { await http("GET", `/session/${id}/window/rect`); return true; }
    catch { return false; }
  }

  async function ensureSession({ create = true } = {}) {
    const cur = loadSession();
    if (cur?.id && await sessionAlive(cur.id)) return cur.id;
    if (!create) throw new Error("No active session. Run first: mobctl session");
    const caps = { ...CFG.capabilities };
    const value = await http("POST", "/session", {
      capabilities: { alwaysMatch: caps, firstMatch: [{}] },
    });
    const id = value.sessionId;
    saveSession({ id, caps: value.capabilities, createdAt: new Date().toISOString() });
    return id;
  }
  return { loadSession, saveSession, clearSession, ensureSession };
}

// ---------- UI tree parsing ----------
// Appium iOS source = XML. Extract the useful attributes of each XCUIElementType* tag.
function parseTree(xml, { onlyUseful = true } = {}) {
  const tags = xml.match(/<XCUIElementType[^>]*?\/?>/g) || [];
  const rows = [];
  for (const tag of tags) {
    const attr = (k) => {
      const m = tag.match(new RegExp(`\\b${k}="([^"]*)"`));
      return m ? m[1] : "";
    };
    const type = (tag.match(/<XCUIElementType(\w+)/) || [])[1] || "?";
    const name = decode(attr("name"));      // = accessibilityIdentifier (testID) or system label
    const label = decode(attr("label"));
    const valAttr = decode(attr("value"));
    const enabled = attr("enabled") === "true";
    const visible = attr("visible") === "true";
    const x = +attr("x"), y = +attr("y"), w = +attr("width"), h = +attr("height");
    const interactive = /Button|TextField|SecureTextField|Switch|Cell|Link|SearchField|TextView|Slider|MenuItem|SegmentedControl|PickerWheel/.test(type);
    const hasText = name || label || valAttr;
    if (onlyUseful && !(visible && (interactive || hasText))) continue;
    if (w === 0 || h === 0) continue;
    rows.push({ type, name, label, value: valAttr, enabled, visible, cx: Math.round(x + w / 2), cy: Math.round(y + h / 2), rect: [x, y, w, h] });
  }
  return rows;
}
function decode(s) {
  return (s || "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}
function fmtRows(rows) {
  if (!rows.length) return "(no visible interactive/text element)";
  return rows.map((r) => {
    const id = r.name ? ` #${r.name}` : "";
    const lab = r.label && r.label !== r.name ? ` "${r.label}"` : "";
    const val = r.value && r.value !== r.label ? ` =${JSON.stringify(r.value)}` : "";
    const dis = r.enabled ? "" : " [disabled]";
    return `${r.type}${id}${lab}${val}${dis} @${r.cx},${r.cy}`;
  }).join("\n");
}

// ---------- arg parsing ----------
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[k] = true;
      else { out[k] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

// ---------- main ----------
const argv = process.argv.slice(2);
const opts = parseArgs(argv);
const cmd = opts._[0];

const CFG = loadConfig(typeof opts.config === "string" ? opts.config : undefined);
const BASE = CFG.appiumUrl.replace(/\/$/, "");
const SHOTDIR = isAbsolute(CFG.screenshotDir) ? CFG.screenshotDir : resolve(process.cwd(), CFG.screenshotDir);
const http = makeHttp(BASE);
const { loadSession, clearSession, ensureSession } = makeSession(CFG, http);

// self-healing: if WDA is dead (auto-lock, crash…), any command recreates the session.
const sid = async () => ensureSession({ create: true });
async function mobile(id, cmd, args = {}) {
  return http("POST", `/session/${id}/execute/sync`, { script: cmd, args: [args] });
}

// ---------- element finders ----------
async function findByPredicate(id, predicate) {
  return http("POST", `/session/${id}/element`, { using: "-ios predicate string", value: predicate });
}
async function findByAccId(id, accId) {
  return http("POST", `/session/${id}/element`, { using: "accessibility id", value: accId });
}
function predForText(text) {
  const t = text.replace(/'/g, "\\'");
  return `label CONTAINS[c] '${t}' OR name CONTAINS[c] '${t}' OR value CONTAINS[c] '${t}'`;
}
async function resolveTarget(id, opts) {
  if (opts.id) { const el = await findByAccId(id, opts.id); return el.ELEMENT || Object.values(el)[0]; }
  if (opts.text) { const el = await findByPredicate(id, predForText(opts.text)); return el.ELEMENT || Object.values(el)[0]; }
  return null;
}
async function windowSize(id) {
  const r = await http("GET", `/session/${id}/window/rect`);
  return { w: r.width, h: r.height };
}

// ---------- commands ----------
async function cmdSession() {
  const id = await ensureSession({ create: true });
  console.log(`session ok: ${id}`);
}
async function cmdObserve(o) {
  const id = await sid();
  const xml = await http("GET", `/session/${id}/source`);
  console.log(fmtRows(parseTree(xml, { onlyUseful: !o.full })));
  if (o.shot) await saveShot(id, "observe");
}
async function saveShot(id, name) {
  mkdirSync(SHOTDIR, { recursive: true });
  const b64 = await http("GET", `/session/${id}/screenshot`);
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(SHOTDIR, `${name || "shot"}-${ts}.png`);
  writeFileSync(path, Buffer.from(b64, "base64"));
  console.log(`screenshot: ${path}`);
  return path;
}
async function cmdShot(o) { const id = await sid(); await saveShot(id, o._[1] || "shot"); }
async function cmdTap(o) {
  const id = await sid();
  if (o.xy) {
    const [x, y] = String(o.xy).split(",").map(Number);
    await mobile(id, "mobile: tap", { x, y });
    console.log(`tap @${x},${y}`); return;
  }
  const el = await resolveTarget(id, o);
  if (!el) throw new Error("tap: pass --id <testID>, --text <s> or --xy x,y");
  await http("POST", `/session/${id}/element/${el}/click`);
  console.log(`tap ${o.id ? "#" + o.id : '"' + o.text + '"'}`);
}
async function cmdType(o) {
  const id = await sid();
  const text = o._[1] ?? "";
  if (o.id || o.text) {
    const el = await resolveTarget(id, o);
    if (!el) throw new Error("type: field not found");
    await http("POST", `/session/${id}/element/${el}/click`);
    await http("POST", `/session/${id}/element/${el}/value`, { text });
  } else {
    await mobile(id, "mobile: keys", { keys: [...text] }).catch(async () => {
      const active = await http("GET", `/session/${id}/element/active`);
      const el = active.ELEMENT || Object.values(active)[0];
      await http("POST", `/session/${id}/element/${el}/value`, { text });
    });
  }
  if (o.enter) await mobile(id, "mobile: pressButton", { name: "return" }).catch(() => {});
  console.log(`type ${JSON.stringify(text)}${o.enter ? " + enter" : ""}`);
}
async function cmdSwipe(o) {
  const id = await sid();
  const dir = o._[1] || "up";
  const { w, h } = await windowSize(id);
  const cx = Math.round(w / 2), cy = Math.round(h / 2);
  const frac = { short: 0.25, medium: 0.45, full: 0.7 }[o.dist || "medium"];
  const dx = Math.round(w * frac), dy = Math.round(h * frac);
  let from, to; // direction = finger movement
  if (dir === "up") { from = [cx, cy + dy / 2]; to = [cx, cy - dy / 2]; }
  else if (dir === "down") { from = [cx, cy - dy / 2]; to = [cx, cy + dy / 2]; }
  else if (dir === "left") { from = [cx + dx / 2, cy]; to = [cx - dx / 2, cy]; }
  else { from = [cx - dx / 2, cy]; to = [cx + dx / 2, cy]; }
  await mobile(id, "mobile: dragFromToForDuration", { duration: 0.3, fromX: from[0], fromY: from[1], toX: to[0], toY: to[1] });
  console.log(`swipe ${dir} (${o.dist || "medium"})`);
}
async function cmdScrollTo(o) {
  const id = await sid();
  const dir = o.dir || "down";
  const max = +(o.max || 10);
  for (let i = 0; i < max; i++) {
    const xml = await http("GET", `/session/${id}/source`);
    const rows = parseTree(xml, { onlyUseful: false });
    const hit = rows.find((r) =>
      (o.id && r.name === o.id) ||
      (o.text && [r.name, r.label, r.value].some((v) => (v || "").toLowerCase().includes(String(o.text).toLowerCase()))));
    if (hit && hit.visible) { console.log(`found after ${i} scroll(s): ${hit.type}${hit.name ? " #" + hit.name : ""}`); return; }
    await cmdSwipe({ _: ["swipe", dir === "down" ? "up" : "down"], dist: "medium" });
  }
  throw new Error(`scrollto: ${o.id || o.text} not found after ${max} scroll(s)`);
}
async function cmdLaunch(o) {
  const id = await sid();
  const bundleId = o._[1] || CFG.app.bundleId;
  if (!bundleId) throw new Error("launch: no bundleId (set app.bundleId or MOBCTL_BUNDLE_ID)");
  if (o.fresh) await mobile(id, "mobile: terminateApp", { bundleId }).catch(() => {});
  await mobile(id, "mobile: launchApp", { bundleId });
  console.log(`launch ${bundleId}${o.fresh ? " (fresh)" : ""}`);
}
async function cmdKill(o) {
  const id = await sid();
  const bundleId = o._[1] || CFG.app.bundleId;
  await mobile(id, "mobile: terminateApp", { bundleId });
  console.log(`kill ${bundleId}`);
}
async function cmdDeeplink(o) {
  const id = await sid();
  const url = o._[1];
  if (!url) throw new Error("deeplink: provide a URL (e.g. myapp://home)");
  await mobile(id, "mobile: deepLink", { url, bundleId: CFG.app.bundleId });
  console.log(`deeplink ${url}`);
}
async function cmdAssert(o) {
  const id = await sid();
  let found = false;
  try { found = !!(await resolveTarget(id, o)); } catch { found = false; }
  const want = !o.absent;
  const label = o.id ? `#${o.id}` : `"${o.text}"`;
  if (found === want) console.log(`assert OK: ${label} ${want ? "present" : "absent"}`);
  else { console.error(`ASSERT FAIL: ${label} expected ${want ? "present" : "absent"}, got ${found ? "present" : "absent"}`); process.exit(2); }
}
async function cmdQuit() {
  const cur = loadSession();
  if (cur?.id) { try { await http("DELETE", `/session/${cur.id}`); } catch {} }
  clearSession();
  console.log("session closed");
}
async function cmdRaw(o) {
  const id = await sid();
  const r = await mobile(id, o._[1], o._[2] ? JSON.parse(o._[2]) : {});
  console.log(JSON.stringify(r, null, 2));
}

// ---------- dispatch ----------
const table = {
  session: cmdSession, observe: cmdObserve, shot: cmdShot, tap: cmdTap, type: cmdType,
  swipe: cmdSwipe, scrollto: cmdScrollTo, launch: cmdLaunch, kill: cmdKill,
  deeplink: cmdDeeplink, assert: cmdAssert, quit: cmdQuit, raw: cmdRaw,
};
(async () => {
  if (!cmd || !table[cmd]) {
    console.error("unknown command. See the header of mobctl.mjs for usage.");
    process.exit(1);
  }
  try { await table[cmd](opts); }
  catch (e) {
    console.error(`error: ${e.message}`);
    if (e.status === 404) console.error("→ dead session? re-run: mobctl session");
    process.exit(1);
  }
})();
