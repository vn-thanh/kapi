#!/usr/bin/env node
/**
 * Browser check for join approval, join notices, the unload hook and the
 * background effects (MediaPipe is stubbed: slow to load, masks everything as
 * background). Skips when playwright-core or a cached chromium is missing.
 *
 * Run after build: node examples/ui-features-check.mjs
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 5232;
const FIXTURE = path.join(ROOT, 'examples', '.ui-features-fixture.html');

const stub = `export const FilesetResolver = { forVisionTasks: async () => ({}) };
export const ImageSegmenter = { createFromOptions: async () => {
  await new Promise((r) => setTimeout(r, 600));
  if (globalThis.failModel) throw new Error('model offline');
  return { close() {}, segmentForVideo(v, ts, cb) {
    globalThis.segmented = (globalThis.segmented ?? 0) + 1;
    cb({ confidenceMasks: [{ width: 1, height: 1, getAsFloat32Array: () => new Float32Array([0]), close() {} }] });
  } };
} };`;

const page = `<!doctype html><html><body style="margin:0">
<script type="importmap">{"imports":{"@mediapipe/tasks-vision":"data:text/javascript;base64,${Buffer.from(stub).toString('base64')}"}}</script>
<div id="a" style="width:900px;height:600px"></div>
<div id="b" style="width:900px;height:600px"></div>
<div id="c" style="width:900px;height:600px"></div>
<script type="module">
import { mount } from '/dist/ui/index.js';
// A relay that lets the first person in and makes everyone else knock.
const inCall = new Map(), held = new Map();
const toCall = (msg, except) => { for (const [id, p] of inCall) if (id !== except) p.fn(msg); };
const letIn = (p) => {
  p.fn({ type: 'peers', peers: [...inCall.values()].map((x) => x.join) });
  toCall(p.join);
  inCall.set(p.join.peerId, p);
};
window.sent = [];
const adapter = (id) => {
  const me = { fn: null, join: null };
  return {
    onMessage(fn) { me.fn = fn; return () => { me.fn = () => {}; }; },
    send(m) {
      window.sent.push({ id, type: m.type });
      if (m.type === 'join') {
        me.join = m;
        if (!inCall.size) return letIn(me);
        held.set(id, me);
        me.fn({ type: 'waiting' });
        return toCall({ type: 'knock', peerId: id, displayName: m.displayName });
      }
      if (!inCall.has(id)) return;
      if (m.type === 'admit') {
        const p = held.get(m.peerId);
        held.delete(m.peerId);
        toCall({ type: 'knock-end', peerId: m.peerId });
        return m.allow ? letIn(p) : p.fn({ type: 'full', reason: 'rejected' });
      }
      if (m.type === 'leave') inCall.delete(id);
      const msg = { ...m, from: id };
      if (m.to) inCall.get(m.to)?.fn(msg); else toCall(msg, id);
    },
  };
};
window.join = (el, id, name, extra = {}) => mount(document.getElementById(el), {
  roomId: 'r', peerId: id, displayName: name, signal: adapter(id), preferences: { enabled: false },
  joinNotice: true, media: { startCam: true }, onReady: (r) => { (window.rooms ??= {})[id] = r; }, ...extra,
});
window.ready = true;
</script></body></html>`;

function findChromium() {
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(homedir(), '.cache', 'ms-playwright');
  if (!existsSync(cache)) return null;
  for (const dir of readdirSync(cache).filter((d) => d.startsWith('chromium-')).sort().reverse()) {
    for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
      const p = path.join(cache, dir, sub);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

async function waitForServer(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`demo server not ready at ${url}`);
}

async function main() {
  let playwright;
  try {
    playwright = await import('playwright-core');
  } catch {
    console.log('skip: playwright-core not installed');
    return;
  }
  const executablePath = findChromium();
  if (!executablePath) {
    console.log('skip: no cached playwright chromium');
    return;
  }

  writeFileSync(FIXTURE, page);
  const server = spawn(process.execPath, ['demo/serve.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
  });
  let browser;
  try {
    await waitForServer(`http://127.0.0.1:${PORT}/dist/ui/index.js`);
    browser = await playwright.chromium.launch({
      executablePath,
      args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
    });
    const p = await browser.newPage({ viewport: { width: 1000, height: 1900 } });
    await p.goto(`http://127.0.0.1:${PORT}/examples/.ui-features-fixture.html`);
    await p.waitForFunction(() => window.ready);
    const shot = (name) =>
      process.env.SHOT ? p.screenshot({ path: `${process.env.SHOT}/${name}.png` }) : null;

    // 1. approval: accept
    await p.evaluate(() => window.join('a', 'p1', 'Ada'));
    await p.waitForFunction(() => window.rooms?.p1);
    await p.evaluate(() => window.join('b', 'p2', 'Bob'));
    await p.locator('#a .kapi-knock', { hasText: 'Bob wants to join' }).waitFor();
    await p.locator('#b .kapi-waiting').waitFor();
    assert.equal(await p.locator('#a .kapi-tile').count(), 1, 'not in the call before approval');
    await shot('knock');
    await p.locator('#a [data-knock="accept"]').click();
    await p.waitForFunction(() => document.querySelectorAll('#a .kapi-tile').length === 2);
    await p.locator('#b .kapi-waiting').waitFor({ state: 'hidden' });
    // 2. join notice: the person already here sees it, the newcomer does not
    await p.locator('#a .kapi-toast', { hasText: 'Bob joined' }).waitFor();
    assert.equal(await p.locator('#b .kapi-toast:not(.hidden)').count(), 0, 'no notice for the roster');
    console.log('ok: accept + join notice');

    // 3. approval: reject, settled for everyone
    await p.evaluate(() => window.join('c', 'p3', 'Cy'));
    await p.locator('#b .kapi-knock').waitFor();
    await p.locator('#a [data-knock="reject"]').click();
    await p.locator('#c .kapi-toast', { hasText: 'declined' }).waitFor();
    assert.equal(await p.locator('.kapi-knock').count(), 0, 'answered request leaves every screen');
    assert.equal(await p.locator('#a .kapi-tile').count(), 2);
    console.log('ok: reject');

    // 4. background: a second pick while the model loads must not kill the video
    const video = () =>
      p.evaluate(() => {
        const t = window.rooms.p1.localMedia.getVideoTracks()[0];
        return { state: t?.readyState ?? 'none', canvas: !!t && 'canvas' in t };
      });
    await p.evaluate(async () => {
      const r = window.rooms.p1;
      await Promise.all([r.setBackground('blur'), r.setBackground('remove')]);
    });
    assert.deepEqual(await video(), { state: 'live', canvas: true }, 'effect live after quick switch');
    // Off, then on again while loading.
    await p.evaluate(async () => {
      const r = window.rooms.p1;
      await r.setBackground('none');
      const first = r.setBackground('blur');
      await r.setBackground('none');
      await Promise.all([first, r.setBackground('blur')]);
    });
    assert.deepEqual(await video(), { state: 'live', canvas: true }, 'effect live after off/on');
    console.log('ok: background switches');

    // 5. frames keep flowing without requestAnimationFrame (hidden window)
    const flowed = await p.evaluate(async () => {
      window.requestAnimationFrame = () => 0;
      await new Promise((r) => setTimeout(r, 100));
      const before = window.segmented;
      await new Promise((r) => setTimeout(r, 1000));
      return window.segmented - before;
    });
    assert.ok(flowed >= 5, `effect keeps drawing while hidden (got ${flowed} frames/s)`);
    console.log('ok: background without rAF');

    // 6. model fails to load: the UI goes back to what is really running
    await p.evaluate(() => {
      window.failModel = true;
      return window.rooms.p1.setBackground('none');
    });
    await p.locator('#a button[data-id="settings"]').click();
    await p.locator('#a .kapi-settings-tab, #a [role="tab"]', { hasText: 'Effects' }).click();
    await p.locator('#a .kapi-settings-chip[data-bg="blur"]').click();
    await p.locator('#a .kapi-toast', { hasText: 'model offline' }).waitFor();
    await p.locator('#a .kapi-settings-chip[data-bg="none"].is-active').waitFor();
    assert.deepEqual(await video(), { state: 'live', canvas: false }, 'camera restored');
    console.log('ok: background load failure');

    // 7. `beforeunload` is not a departure (the user may choose to stay)
    const left = await p.evaluate(() => {
      window.dispatchEvent(new Event('beforeunload'));
      const early = window.sent.some((m) => m.id === 'p1' && m.type === 'leave');
      window.dispatchEvent(new Event('pagehide'));
      return [early, window.sent.some((m) => m.id === 'p1' && m.type === 'leave')];
    });
    assert.deepEqual(left, [false, true], 'leaves on pagehide only');
    console.log('ok: unload hook');
  } finally {
    await browser?.close();
    server.kill();
    rmSync(FIXTURE, { force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
