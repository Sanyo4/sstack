#!/usr/bin/env node
// Measures one page for the `prove` skill, rung 6: the repeat ratio, controls per screen and screens
// of height, so the overwhelm critic explains numbers instead of giving an opinion. Generic: it knows
// nothing about the app. Playwright comes from the repo being measured (run this from inside it).
//
//   node measure.mjs --url <url> [--viewport 1440x900] [--sign-in <module.mjs>]
//                    [--storage-state <file>] [--wait <css selector>] [--shot <file.png>]
//                    [--repeat-min <n>] [--json]
//
// --sign-in names a module whose default export is `async (page, { url }) => {}`. It runs first, in
// the same browser context, and leaves the page signed in. --storage-state loads a saved Playwright
// session instead. --repeat-min sets how many places make a string a repeat (default 3, the design
// skill's tunable default). Exit 0: measured. 1: usage. 2: the page did not load, the URL redirected,
// or Playwright is missing.
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const USAGE = 'usage: measure.mjs --url <url> [--viewport WxH] [--sign-in <module.mjs>] [--storage-state <file>] [--wait <selector>] [--shot <file.png>] [--repeat-min <n>] [--json]';
const FLAGS = new Set(['url', 'viewport', 'signIn', 'storageState', 'wait', 'shot', 'repeatMin']);

function parseArgs(argv) {
  const o = { viewport: '1440x900', repeatMin: '3' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--json') { o.json = true; continue; }
    const v = argv[i + 1];
    const name = k.slice(2).replace(/-(.)/g, (_, c) => c.toUpperCase());
    if (!k.startsWith('--') || !FLAGS.has(name)) throw new Error(`unknown argument ${k}\n${USAGE}`);
    if (v === undefined || v.startsWith('--')) throw new Error(`${k} needs a value\n${USAGE}`);
    o[name] = v;
    i++;
  }
  if (!o.url) throw new Error(USAGE);
  const m = /^(\d+)x(\d+)$/.exec(o.viewport);
  if (!m) throw new Error(`--viewport must be WxH, such as 1440x900\n${USAGE}`);
  o.size = { width: Number(m[1]), height: Number(m[2]) };
  o.repeatMin = Number(o.repeatMin);
  if (!Number.isInteger(o.repeatMin) || o.repeatMin < 2) throw new Error(`--repeat-min must be a whole number of 2 or more\n${USAGE}`);
  return o;
}

function loadPlaywright() {
  const req = createRequire(join(process.cwd(), 'noop.js'));
  for (const name of ['playwright', '@playwright/test', 'playwright-core']) {
    try { return req(name); } catch { /* try the next */ }
  }
  return null;
}

// Runs in the page. Counts what a person sees: by layout and style only (never aria-hidden, which
// hides from screen readers, not from eyes), inside open shadow roots too.
function collect(repeatMin) {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  const deepAll = (sel) => roots.flatMap((r) => [...r.querySelectorAll(sel)]);
  const up = (e) => e.parentElement || e.getRootNode()?.host || null;
  // laid out: in the layout, bigger than 1px, and not clipped away. An ancestor that clips (overflow
  // hidden or clip) cuts the box; one that scrolls does not, since a person can scroll to it. A fixed
  // box is cut by the viewport. The page's own left and top edges cut everything.
  const laidOut = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return false;
    let box = { l: r.left, t: r.top, rt: r.right, b: r.bottom };
    const cut = (c) => { box = { l: Math.max(box.l, c.left), t: Math.max(box.t, c.top), rt: Math.min(box.rt, c.right), b: Math.min(box.b, c.bottom) }; };
    for (let e = el; e; e = up(e)) {
      const s = getComputedStyle(e);
      if (s.display === 'none') return false;
      if (e !== el && (/(hidden|clip)/.test(s.overflowX) || /(hidden|clip)/.test(s.overflowY)) && e !== document.documentElement) cut(e.getBoundingClientRect());
      if (s.position === 'fixed') cut({ left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight });
    }
    cut({ left: -window.scrollX, top: -window.scrollY, right: Infinity, bottom: Infinity });
    return box.rt - box.l > 1 && box.b - box.t > 1;
  };
  // shown: laid out, and visible without a hover or focus.
  const shown = (el) => {
    if (!laidOut(el)) return false;
    for (let e = el; e; e = up(e)) {
      const s = getComputedStyle(e);
      if (s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    }
    return true;
  };

  // The scroller a person scrolls: the document, or an inner scroll area that fills most of the
  // viewport (an app shell). A small log or code box never sets the page's height.
  let scroller = { scroll: document.documentElement.scrollHeight, view: window.innerHeight };
  for (const el of deepAll('*')) {
    const s = getComputedStyle(el);
    if (!/(auto|scroll)/.test(s.overflowY) || el.scrollHeight <= el.clientHeight + 1) continue;
    if (el.clientHeight < window.innerHeight * 0.5 || !shown(el)) continue;
    if (el.scrollHeight > scroller.scroll) scroller = { scroll: el.scrollHeight, view: el.clientHeight };
  }
  const screens = scroller.scroll / Math.max(scroller.view, 1);

  // A control a person can act on, counted once: a button inside a link is one control.
  const CONTROL = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=combobox], [contenteditable=true]';
  // Labels and buttons, or data. Text outside any row is a label. In a row (a list item or a table
  // row), text that is the same in every row like it is a label ("Saved as the company number",
  // "Archive"), as the design skill's check 4 says: a row's own data counts only when it differs. So
  // is a control's whole name with no digit ("Change" on some rows). The rest is data: names, states,
  // and dates, times and amounts, even when one is a link. Rows like it share the tag and class, and a
  // table row needs a data cell, so a group header or a header row is not one of them.
  const norm = (x) => x.replace(/\s+/g, ' ').trim();
  const ROW = 'li, tr, [role=row], [role=listitem]';
  const rowTexts = new Map();
  const kindOf = (p, t) => {
    const row = p.closest(ROW);
    if (!row || !row.parentElement) return 'label';
    const key = `${row.tagName}.${row.className}`;
    if (!rowTexts.has(row.parentElement)) rowTexts.set(row.parentElement, new Map());
    const byKind = rowTexts.get(row.parentElement);
    if (!byKind.has(key)) {
      byKind.set(key, [...row.parentElement.children]
        .filter((r) => r.matches(ROW) && `${r.tagName}.${r.className}` === key && (r.tagName !== 'TR' || r.querySelector('td, [role=cell], [role=gridcell]')))
        .map((r) => norm(r.textContent)));
    }
    const like = byKind.get(key);
    if (like.length > 1 && like.every((rt) => rt.includes(t))) return 'label';
    const c = p.closest(CONTROL);
    if (c && norm(c.textContent) === t && !/\d/.test(t)) return 'label';
    return 'data';
  };
  const texts = [];
  for (const root of roots) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n.textContent.replace(/\s+/g, ' ').trim();
      const p = n.parentElement;
      if (t.length < 2 || !p || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName) || !shown(p)) continue;
      texts.push({ t, kind: kindOf(p, t) });
    }
  }
  const tally = (kind) => {
    const counts = new Map();
    const nodes = texts.filter((x) => x.kind === kind);
    for (const { t } of nodes) counts.set(t, (counts.get(t) || 0) + 1);
    const repeated = [...counts].filter(([, c]) => c >= repeatMin).map(([text, count]) => ({ text, count, kind }));
    const repeatedNodes = repeated.reduce((n, x) => n + x.count, 0);
    return { nodes: nodes.length, repeatedNodes, ratio: nodes.length ? Math.round((repeatedNodes / nodes.length) * 1000) / 1000 : 0, repeated };
  };
  const labels = tally('label');
  const data = tally('data');
  const repeated = [...labels.repeated, ...data.repeated].sort((x, y) => y.count - x.count);

  const all = deepAll(CONTROL).filter((el) => !el.closest('[inert]') && !el.matches(':disabled, [aria-disabled=true]') && !el.parentElement?.closest(CONTROL));
  const controls = all.filter(shown);
  // Laid out but invisible, or shown only by a hover or focus rule: the design skill's check 10.
  // Also what a :hover or :focus rule reveals (Tailwind's group-hover too): the rule must undo what hides
  // the element now (display none, visibility hidden, opacity 0). A rule that recolours or dims reveals nothing.
  const revealed = new Set();
  // Nested rules (CSS nesting, Tailwind v4) take their parent's selector: "&" stands for it, and a
  // rule with no "&" is a descendant of it. A nested @media or bare declarations keep the parent's.
  const reveals = (st) => st && ['display', 'opacity', 'visibility'].some((k) => st.getPropertyValue(k));
  const walkRules = (rules, parent = '') => { for (const rule of rules) {
    const own = rule.selectorText;
    const full = !own ? parent : !parent ? own : own.split(',').map((x) => (x.includes('&') ? x.replace(/&/g, `:is(${parent})`) : `:is(${parent}) ${x.trim()}`)).join(',');
    if (rule.cssRules) walkRules(rule.cssRules, full);
    if (!full || !/:(hover|focus)/.test(full) || !reveals(rule.style)) continue;
    for (const sel of full.split(/,(?![^(]*\))/)) {
      if (!/:(hover|focus)/.test(sel)) continue;
      try {
        for (const el of deepAll(sel.replace(/:(hover|focus-within|focus-visible|focus)\b/g, ''))) {
          const cs = getComputedStyle(el); const st = rule.style;
          if ((cs.display === 'none' && st.display && st.display !== 'none')
            || (cs.visibility === 'hidden' && st.visibility === 'visible')
            || (Number(cs.opacity) === 0 && st.opacity && Number(st.opacity) > 0)) revealed.add(el);
        }
      } catch { /* a selector the browser cannot query */ }
    }
  } };
  for (const sheet of [...document.styleSheets, ...roots.slice(1).flatMap((r) => [...(r.adoptedStyleSheets || []), ...r.styleSheets])]) {
    try { walkRules(sheet.cssRules); } catch { /* a cross-origin sheet */ }
  }
  const byRule = (el) => { for (let e = el; e; e = up(e)) if (revealed.has(e)) return true; return false; };
  const hidden = all.filter((el) => !shown(el) && (laidOut(el) || byRule(el)));
  const label = (el) => (el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || el.tagName).replace(/\s+/g, ' ').trim().slice(0, 40);
  const hiddenLabels = new Map();
  for (const el of hidden) hiddenLabels.set(label(el), (hiddenLabels.get(label(el)) || 0) + 1);
  const firstScreen = controls.filter((el) => el.getBoundingClientRect().top < window.innerHeight).length;

  return {
    screens: Math.round(screens * 100) / 100,
    textNodes: labels.nodes,
    repeatRatio: labels.ratio,
    repeatedNodes: labels.repeatedNodes,
    dataNodes: data.nodes,
    dataRepeatRatio: data.ratio,
    dataRepeatedNodes: data.repeatedNodes,
    repeated: repeated.slice(0, 15).map((x) => ({ ...x, text: x.text.slice(0, 80) })),
    controls: controls.length,
    controlsFirstScreen: firstScreen,
    controlsPerScreen: Math.round((controls.length / Math.max(screens, 1)) * 10) / 10,
    hiddenControls: hidden.length,
    hidden: [...hiddenLabels].slice(0, 10).map(([text, count]) => ({ text, count })),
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
    const res = await page.goto(o.url, { waitUntil: 'load', timeout: 90_000 });
    if (!res || res.status() >= 400) { console.error(`measure: ${o.url} answered ${res ? res.status() : 'nothing'}`); return 2; }
    // A sign-in that failed, or a redirect (late, or by hash route), would measure some other page.
    // The hash counts only when the URL asked for has one: a router may add "#/" by itself.
    const asked = new URL(o.url).hash;
    const where = (u) => { const x = new URL(u); return x.pathname + (asked ? x.hash : ['', '#', '#/'].includes(x.hash) ? '' : x.hash); };
    const samePage = () => {
      if (where(page.url()) === where(o.url)) return true;
      console.error(`measure: asked for ${o.url} but ${page.url()} loaded. Check the sign-in step, or pass the URL the page lands on.`);
      return false;
    };
    // Network idle, or the --wait element: a page still loading its data gives no number. A page
    // that polls for ever never goes idle, so it needs --wait for the element its data fills.
    const idle = await page.waitForLoadState('networkidle', { timeout: 10_000 }).then(() => true, () => false);
    if (!samePage()) return 2;
    if (o.wait) await page.waitForSelector(o.wait, { state: 'attached', timeout: 60_000 });
    else if (!idle) { console.error('measure: the network was still busy after 10s. Pass --wait <selector> for an element the loaded page shows.'); return 2; }
    await page.waitForTimeout(1000);
    if (!samePage()) return 2;
    const r = { url: page.url(), viewport: o.viewport, ...(await page.evaluate(collect, o.repeatMin)) };
    if (o.shot) await page.screenshot({ path: resolve(o.shot), fullPage: true });
    if (o.json) { console.log(JSON.stringify(r, null, 2)); return 0; }
    console.log(`${r.url} at ${r.viewport}`);
    console.log(`repeat ratio      ${r.repeatRatio}  (labels and buttons: ${r.repeatedNodes} of ${r.textNodes} say a thing ${o.repeatMin}+ times)`);
    console.log(`data repeats      ${r.dataRepeatRatio}  (row data: ${r.dataRepeatedNodes} of ${r.dataNodes}; reported, not a gate)`);
    console.log(`controls / screen ${r.controlsPerScreen}  (${r.controls} controls, ${r.controlsFirstScreen} in the first screen)`);
    console.log(`screens of height ${r.screens}`);
    console.log(`hidden controls   ${r.hiddenControls}  (laid out but invisible, or shown only by a hover or focus rule)`);
    if (r.repeated.length) console.log('top repeats:');
    for (const x of r.repeated) console.log(`  ${String(x.count).padStart(4)}x  ${x.kind === 'data' ? '(data) ' : ''}${x.text}`);
    if (r.hidden.length) console.log('hidden controls:');
    for (const x of r.hidden) console.log(`  ${String(x.count).padStart(4)}x  ${x.text}`);
    return 0;
  } catch (e) {
    console.error(`measure: ${e.message}`);
    return 2;
  } finally {
    await browser.close();
  }
}

process.exitCode = await main();
