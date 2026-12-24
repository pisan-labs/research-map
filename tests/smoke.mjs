// Smoke test for a built map: node tests/smoke.mjs site/<slug>/index.html [screenshot-dir]
import { createRequire } from "node:module";
import path from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const file = path.resolve(process.argv[2] || "site/uwb-stem/index.html");
const shots = process.argv[3];
const fail = (m) => { console.error("FAIL:", m); process.exitCode = 1; };

const browser = await chromium.launch();
const errors = [];
async function open(opts) {
  const page = await browser.newPage(opts);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  // Offline: block every network request, the file must be self-contained.
  await page.route(/^https?:/, (r) => { errors.push("network: " + r.request().url()); r.abort(); });
  await page.goto("file://" + file);
  await page.waitForFunction(() => window.__rm);
  return page;
}

// reducedMotion is pinned: the map holds still instead of panning when it is set.
const page = await open({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 2, reducedMotion: "no-preference" });
const n = await page.evaluate(() => window.__rm.P.length);
if (n < 50) fail(`only ${n} people`);
if (shots) await page.screenshot({ path: `${shots}/overview.png` });

// The page declares its own icon, inline: without one the browser asks the
// server for /favicon.ico and gets a 404, and an external file would break a
// page opened from file://. Checked by decoding it, not just by its presence.
const icon = await page.evaluate(async () => {
  const el = document.querySelector('link[rel~="icon"]');
  if (!el) return { ok: false, why: "no <link rel=icon>" };
  const href = el.getAttribute("href") || "";
  if (!href.startsWith("data:")) return { ok: false, why: "icon is not inline: " + href.slice(0, 60) };
  const img = new Image();
  const loaded = await new Promise((r) => { img.onload = () => r(true); img.onerror = () => r(false); img.src = href; });
  return { ok: loaded, why: loaded ? `${img.width}x${img.height} data URI` : "data URI does not decode" };
});
console.log("icon:", icon.why);
if (!icon.ok) fail("page icon: " + icon.why);

// Footer links back to the list of maps and to the About page.
const footLinks = await page.$$eval("#foot a", (els) => els.map((a) => `${a.getAttribute("href")} ${a.textContent}`));
for (const want of ["../index.html All maps", "../about.html About Research Map"]) {
  if (!footLinks.includes(want)) fail(`footer has no link "${want}": ${footLinks.join(", ")}`);
}

// Find a person: Yusuf Pisan on the UW Bothell map, otherwise the first mapped person.
const isUWB = file.includes("uwb-stem");
const who = isUWB ? { name: "Pisan", id: "yusuf-pisan" }
  : await page.evaluate(() => { const p = window.__rm.P.find((x) => !x.off && x.near.length); return { name: p.name.split(" ").slice(-1)[0], id: p.id }; });
await page.fill("#q", who.name);
await page.waitForTimeout(400);
const top = await page.evaluate(() => document.querySelector(".hits button b")?.textContent);
if (!top || !top.includes(who.name)) fail(`name search did not find ${who.name}: ` + top);
await page.evaluate((id) => window.__rm.select(window.__rm.P.findIndex((p) => p.id === id), true), who.id);
await page.waitForTimeout(700);
const card = await page.textContent("#panel");
if (!card.includes("Closest people")) fail("person card did not open");
const near = await page.$$eval(".near .who", (els) => els.map((e) => e.textContent));
if (near.length < 3) fail(`expected neighbours, got ${near.length}`);
console.log(`${who.name}'s neighbours:`, near.join(", "));
if (!page.url().includes(`#p=${who.id}`)) fail("URL hash not set: " + page.url());
if (shots) await page.screenshot({ path: `${shots}/person.png` });

// Selecting a person brings them to the middle of the map, by panning there
// rather than jumping, and closes in a step. Reset first, so they start off centre.
await page.click("#zreset");
await page.waitForTimeout(450);
await page.click("#zin"); await page.waitForTimeout(300); await page.click("#zin");
await page.waitForTimeout(450);
const pan = await page.evaluate(async (id) => {
  const rm = window.__rm, box = document.getElementById("map").getBoundingClientRect();
  const i = rm.P.findIndex((p) => p.id === id);
  const off = () => { const s = rm.screenOf(i); return Math.hypot(s.x - box.width / 2, s.y - box.height / 2); };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const k0 = rm.scale();
  rm.select(i); // as a click on the map does
  const start = off();
  await wait(80);
  const early = off();
  await wait(2000);
  const k1 = rm.scale();
  // A second click, once the reading scale is reached, must not keep zooming.
  rm.select(i);
  await wait(2000);
  return { start, early, end: off(), k0, k1, k2: rm.scale() };
}, who.id);
console.log(`pan to centre: ${pan.start.toFixed(0)} px away, ${pan.early.toFixed(0)} px after 80 ms, ` +
  `${pan.end.toFixed(1)} px at rest; scale ${pan.k0.toFixed(2)} -> ${pan.k1.toFixed(2)} -> ${pan.k2.toFixed(2)}`);
if (pan.end > 6) fail(`selected person settles ${pan.end.toFixed(0)} px from the centre of the map`);
if (pan.start > 100 && pan.early < 0.2 * pan.start) fail("the view jumped to the person instead of panning");
if (pan.k1 <= pan.k0) fail(`selecting a person did not zoom in: ${pan.k0} -> ${pan.k1}`);
if (pan.k1 > 3.3) fail(`selecting a person zoomed past the reading scale: ${pan.k1}`);
if (pan.k2 > pan.k1 + 0.01) fail(`a repeat selection kept zooming: ${pan.k1} -> ${pan.k2}`);

// The selected person and the people they link to are drawn brighter than the rest.
// The search box is cleared first: a live search dims non-matches on its own.
await page.fill("#q", "");
await page.waitForTimeout(300);
const lit = await page.evaluate((id) => {
  const rm = window.__rm;
  const i = rm.P.findIndex((p) => p.id === id);
  rm.select(i);
  const near = rm.P[i].near.map((n) => n.i);
  const others = rm.P.filter((p) => !p.off && p.i !== i && !near.includes(p.i)).map((p) => p.i);
  const at = (j) => rm.alphaOf(j);
  return {
    sel: at(i),
    near: near.map(at),
    others: others.map(at),
    deselected: (rm.select(null), [i, ...near, ...others].map(at)),
  };
}, who.id);
const brightest = Math.max(...lit.others);
console.log(`brightness: selected ${lit.sel}, connections ${[...new Set(lit.near)].join("/")}, rest ${[...new Set(lit.others)].join("/")}`);
if (lit.sel !== 1) fail(`selected person drawn at ${lit.sel}, not full strength`);
if (lit.near.some((a) => a !== 1)) fail(`a connection is dimmed: ${lit.near.join(", ")}`);
if (brightest >= 1) fail("unrelated people are as bright as the selection");
if (lit.deselected.some((a) => a !== 1)) fail(`deselecting left people dimmed: ${[...new Set(lit.deselected)].join(", ")}`);
await page.click("#zreset");
await page.waitForTimeout(450);

// Keyword search (department checks only where the expected departments exist).
const KEYWORD_CHECKS = isUWB ? [["machine learning", "Computing & Software Systems"], ["ecology", "Biological Sciences"]] : [];
for (const [q, expect] of KEYWORD_CHECKS) {
  if (await page.$("#back")) await page.click("#back");
  await page.fill("#q", q);
  await page.waitForTimeout(400);
  // Department mix of the top 10 results (record search matches anyone with one relevant paper).
  const hits = await page.$$eval(".hits button", (els) => els.slice(0, 10).map((b) => window.__rm.P[Number(b.dataset.i)].department));
  const share = hits.filter((d) => d === expect).length / Math.max(hits.length, 1);
  console.log(`"${q}": top ${hits.length}, ${(share * 100).toFixed(0)}% in ${expect}`);
  if (!hits.length || share < 0.5) fail(`keyword search "${q}" looks wrong`);
}
if (!isUWB) { await page.fill("#q", "data"); await page.waitForTimeout(400); }
const ev = await page.$$eval(".hits .ev", (els) => els.length);
if (!ev) fail("search results show no evidence lines");
if (shots) await page.screenshot({ path: `${shots}/search.png` });

// Advisor finder: a project paragraph returns ten people with evidence.
await page.fill("#q", "");
await page.waitForTimeout(300);
if (await page.$("#back")) await page.click("#back");
await page.fill("#project", "Low-cost sensors and machine learning to monitor stream water quality and detect pollution events");
await page.click("#projectform button");
await page.waitForTimeout(600);
const adv = await page.$$eval(".hits li", (els) => els.length);
const head = await page.textContent("#panel h2");
console.log(`advisor finder: ${adv} people; first: ${await page.textContent(".hits li b")}`);
if (!head.includes("Possible advisors") || adv !== 10) fail(`advisor finder returned ${adv} (${head})`);
if (shots) await page.screenshot({ path: `${shots}/advisors.png` });
await page.click("#clearproject");

// Zoomed-in labels, then dark mode on a phone.
await page.fill("#q", "");
await page.waitForTimeout(300);
await page.click("#zin"); await page.click("#zin"); await page.click("#zin");
await page.waitForTimeout(500);
if (shots) await page.screenshot({ path: `${shots}/zoomed.png` });

const phone = await open({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "dark" });
const overflow = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
if (overflow) fail("horizontal scroll on phone width");
if (shots) await phone.screenshot({ path: `${shots}/phone-dark.png`, fullPage: false });

// The About page beside the maps opens from the footer link, with one h1 and no sideways scroll on a phone.
const aboutFile = path.resolve(path.dirname(file), "..", "about.html");
const about = await browser.newPage({ viewport: { width: 390, height: 844 } });
about.on("pageerror", (e) => errors.push(e.message));
await about.route(/^https?:/, (r) => r.abort());
await about.goto("file://" + aboutFile);
if (!(await about.$('link[rel~="icon"][href^="data:"]'))) fail("about page declares no inline icon");
const h1s = await about.$$eval("h1", (els) => els.map((e) => e.textContent));
if (h1s.length !== 1 || h1s[0] !== "About Research Map") fail(`about page h1: ${JSON.stringify(h1s)}`);
if (await about.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) fail("about page scrolls sideways at 390 px");
if (shots) await about.screenshot({ path: `${shots}/about-phone.png`, fullPage: true });

if (errors.length) fail("console/page errors:\n  " + errors.join("\n  "));
await browser.close();
console.log(process.exitCode ? "smoke test FAILED" : `smoke test passed (${n} people)`);
