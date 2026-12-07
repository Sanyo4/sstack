#!/usr/bin/env node
// Measures one page for the `prove` skill, rung 6: the repeat ratio, controls per screen and screens
// of height, so the overwhelm critic explains numbers instead of giving an opinion. Generic: it knows
// nothing about the app. Playwright comes from the repo being measured (run this from inside it).
//
//   node measure.mjs --url <url> [--viewport 1440x900] [--sign-in <module.mjs>]
//                    [--storage-state <file>] [--wait <css selector>] [--shot <file.png>] [--json]
//
// --sign-in names a module whose default export is `async (page, { url }) => {}`. It runs first, in
// the same browser context, and leaves the page signed in. --storage-state loads a saved Playwright
// session instead. Exit 0: measured. 1: usage. 2: the page did not load or Playwright is missing.
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const USAGE = 'usage: measure.mjs --url <url> [--viewport WxH] [--sign-in <module.mjs>] [--storage-state <file>] [--wait <selector>] [--shot <file.png>] [--json]';
const REPEAT_MIN = 3; // a string in 3 or more places counts as repeated (the design skill's check 4)

function parseArgs(argv) {
  const o = { viewport: '1440x900' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--json') { o.json = true; continue; }
    const v = argv[i + 1];
    if (!k.startsWith('--') || v === undefined) throw new Error(USAGE);
    o[k.slice(2).replace(/-(.)/g, (_, c) => c.toUpperCase())] = v;
    i++;
  }
  if (!o.url) throw new Error(USAGE);
  const m = /^(\d+)x(\d+)$/.exec(o.viewport);
  if (!m) throw new Error(`--viewport must be WxH, such as 1440x900\n${USAGE}`);
  o.size = { width: Number(m[1]), height: Number(m[2]) };
  return o;
}

function loadPlaywright() {
  const req = createRequire(join(process.cwd(), 'noop.js'));
  for (const name of ['playwright', '@playwright/test', 'playwright-core']) {
    try { return req(name); } catch { /* try the next */ }
  }
  return null;
}

// Runs in the page. Everything a person can see counts, including what they must scroll to.
function collect(repeatMin) {
  const shown = (el) => {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
      if (e.getAttribute('aria-hidden') === 'true' && e !== document.body) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  // The scroller a person actually scrolls: the document, or the tallest inner scroll area.
  let scroller = { scroll: document.documentElement.scrollHeight, view: window.innerHeight };
  for (const el of document.querySelectorAll('*')) {
    const s = getComputedStyle(el);
    if (!/(auto|scroll)/.test(s.overflowY) || el.scrollHeight <= el.clientHeight + 1 || !shown(el)) continue;
    if (el.scrollHeight > scroller.scroll) scroller = { scroll: el.scrollHeight, view: el.clientHeight };
  }
  const screens = scroller.scroll / Math.max(scroller.view, 1);

  const texts = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n.textContent.replace(/\s+/g, ' ').trim();
    const p = n.parentElement;
    if (t.length < 2 || !p || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName) || !shown(p)) continue;
    texts.push(t);
  }
  const counts = new Map();
  for (const t of texts) counts.set(t, (counts.get(t) || 0) + 1);
  const repeated = [...counts].filter(([, c]) => c >= repeatMin).sort((a, b) => b[1] - a[1]);
  const repeatedNodes = repeated.reduce((s, [, c]) => s + c, 0);

  const CONTROL = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=combobox], [contenteditable=true]';
  const controls = [...document.querySelectorAll(CONTROL)].filter((el) => shown(el) && !el.closest('[inert]'));
  const firstScreen = controls.filter((el) => el.getBoundingClientRect().top < window.innerHeight).length;

  return {
    screens: Math.round(screens * 100) / 100,
    textNodes: texts.length,
    repeatRatio: texts.length ? Math.round((repeatedNodes / texts.length) * 1000) / 1000 : 0,
    repeated: repeated.slice(0, 15).map(([text, count]) => ({ text: text.slice(0, 80), count })),
    controls: controls.length,
    controlsFirstScreen: firstScreen,
    controlsPerScreen: Math.round((controls.length / Math.max(screens, 1)) * 10) / 10,
  };
}

async function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); return 1; }
  const pw = loadPlaywright();
  if (!pw?.chromium) {
    console.error('measure: Playwright not found. Run this from inside a repo that installs playwright or @playwright/test.');
    return 2;
  }
  const browser = await pw.chromium.launch();
  try {
    const context = await browser.newContext({ viewport: o.size, ...(o.storageState ? { storageState: resolve(o.storageState) } : {}) });
    const page = await context.newPage();
    if (o.signIn) {
      const mod = await import(pathToFileURL(resolve(o.signIn)).href);
      await mod.default(page, { url: o.url });
    }
    const res = await page.goto(o.url, { waitUntil: 'networkidle', timeout: 90_000 });
    if (!res || res.status() >= 400) { console.error(`measure: ${o.url} answered ${res ? res.status() : 'nothing'}`); return 2; }
    // A sign-in that failed, or a redirect, would measure some other page. Refuse instead.
    if (new URL(page.url()).pathname !== new URL(o.url).pathname) {
      console.error(`measure: asked for ${o.url} but ${page.url()} loaded. Check the sign-in step, or pass the URL the page lands on.`);
      return 2;
    }
    if (o.wait) await page.waitForSelector(o.wait, { state: 'attached', timeout: 60_000 });
    await page.waitForTimeout(500);
    const r = { url: page.url(), viewport: o.viewport, ...(await page.evaluate(collect, REPEAT_MIN)) };
    if (o.shot) await page.screenshot({ path: resolve(o.shot), fullPage: true });
    if (o.json) { console.log(JSON.stringify(r, null, 2)); return 0; }
    console.log(`${r.url} at ${r.viewport}`);
    console.log(`repeat ratio      ${r.repeatRatio}  (${r.repeated.reduce((s, x) => s + x.count, 0)} of ${r.textNodes} text nodes say a thing ${REPEAT_MIN}+ times)`);
    console.log(`controls / screen ${r.controlsPerScreen}  (${r.controls} controls, ${r.controlsFirstScreen} in the first screen)`);
    console.log(`screens of height ${r.screens}`);
    for (const x of r.repeated) console.log(`  ${String(x.count).padStart(4)}x  ${x.text}`);
    return 0;
  } catch (e) {
    console.error(`measure: ${e.message}`);
    return 2;
  } finally {
    await browser.close();
  }
}

process.exitCode = await main();
