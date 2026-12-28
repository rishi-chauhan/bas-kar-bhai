// The boost and the speaker choice for YouTube videos, against a stand-in for
// YouTube's embed (see fake-youtube.mjs).
// Run with: npm run test:e2e

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skipReason, launch, serve, connect, waitFor, sleep, openOptions } from './browser.mjs';
import { fakeYouTube, NORMAL, STALLS, SWAPS_SOURCE } from './fake-youtube.mjs';

let skip = skipReason();
try { execFileSync('openssl', ['version']); } catch { skip ||= 'openssl not found'; }

if (skip) {
  test('YouTube sound tests', { skip }, () => {});
} else {
  const yt = await fakeYouTube();
  const site = mkdtempSync(join(tmpdir(), 'bkb-yt-'));
  const web = await serve(site);
  const b = await launch({ httpsProxy: yt.proxyPort, fakeDevices: true });
  const chromeOnly = b.kind === 'chrome' ? {} : { skip: 'Firefox has no speakers mode' };

  try {
    const { t: optT, o } = await openOptions(b);
    const ev = o.ev;

    // Firefox needs an audio device (a virtual one will do) for Web Audio to run.
    const audio = await ev(`(async () => { const ctx = new AudioContext(); await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 5000))]);
      const { state } = ctx; ctx.close(); return state; })()`, { gesture: true });
    const boostOnly = audio === 'running' ? {} : { skip: 'this machine has no audio output' };

    // Plays the video in the settings page for a moment, taking over its sound.
    const listen = (boostDb) => ev(`(async () => {
      const { createPlayer } = await import('/lib/youtube.js');
      const box = document.body.appendChild(document.createElement('div'));
      let on = false; let sum = 0; let n = 0; let peak = 0;
      const player = createPlayer(box, { id: '${NORMAL}' }, { loop: true, boostDb: ${boostDb},
        onReady: () => { player.loud(); player.play(); }, onSound: () => (on = true),
        onSamples: ([left]) => { if (left.some((x) => x)) for (const x of left) { sum += x * x; n++; peak = Math.max(peak, Math.abs(x)); } } });
      for (let i = 0; i < 50 && n < 70000; i++) await new Promise((r) => setTimeout(r, 200));
      player.destroy(); box.remove();
      return { on, n, peak, rms: Math.sqrt(sum / n) };
    })()`, { gesture: true });

    await test('the boost makes a YouTube video louder by the chosen amount, without clipping', boostOnly, async (ctx) => {
      const plain = await listen(0);
      const six = await listen(6);
      const eighteen = await listen(18);
      ctx.diagnostic(JSON.stringify({ plain, six, eighteen }));
      const db = (r) => 20 * Math.log10(r.rms / plain.rms);
      assert.ok(plain.on && plain.rms > 0.02, 'the tone came through');
      assert.ok(Math.abs(db(six) - 6) < 1, `+6 dB measured as ${db(six)}`);
      assert.ok(db(eighteen) > 14 && eighteen.peak <= 1, `+18 dB measured as ${db(eighteen)}, peak ${eighteen.peak}`);
    });

    await test("websites' own embeds are left alone, even with our marker and a forged request", async () => {
      writeFileSync(join(site, 'embeds.html'), `<!doctype html><title>embeds</title>
        <script>
          window.replies = []; window.states = [];
          window.go = () => { for (const q of ['autoplay=1', 'autoplay=1&bkb=1']) {
            const f = document.body.appendChild(document.createElement('iframe'));
            f.allow = 'autoplay'; f.src = 'https://www.youtube-nocookie.com/embed/${NORMAL}?' + q;
          } return true; };
          addEventListener('message', (e) => e.data?.bkb ? replies.push(e.data.bkb) : JSON.parse(e.data).info?.playerState === 1 && states.push(e.source === frames[0] ? 0 : 1));
          setInterval(() => { for (const f of document.querySelectorAll('iframe')) {
            f.contentWindow.postMessage('{"event":"listening"}', '*');
            f.contentWindow.postMessage({ bkb: 'sound', boostDb: 18, tap: true }, '*');
          } }, 200);
        </script>`);
      const t = await b.open(`http://127.0.0.1:${web.port}/embeds.html`);
      const p = await connect(t, 'embeds');
      await waitFor(() => p.ev(`document.readyState === 'complete' && !!window.go`), { what: 'page load' });
      await p.ev('go()', { gesture: true });
      await waitFor(() => p.ev(`states.includes(0) && states.includes(1)`), { what: 'embeds playing' });
      await sleep(1500);
      assert.deepEqual(await p.ev(`replies`), []);
      await b.close(t.id);
      await b.activate(optT.id);
    });

    await test('if YouTube moves to a source Web Audio would silence, the video restarts without the boost', boostOnly, async () => {
      const r = await ev(`(async () => {
        const { createPlayer } = await import('/lib/youtube.js');
        const box = document.body.appendChild(document.createElement('div'));
        let on = 0; let onBefore = 0; let ready = 0;
        const player = createPlayer(box, { id: '${SWAPS_SOURCE}' }, { loop: true, boostDb: 12,
          onReady: () => { ready++; onBefore = on; player.loud(); player.play(); }, onSound: () => on++ });
        for (let i = 0; i < 50 && !(ready === 2 && player.state === 1); i++) await new Promise((r) => setTimeout(r, 200));
        await new Promise((r) => setTimeout(r, 5000));
        // It dips into "buffering" for a moment on every loop.
        for (let i = 0; i < 50 && player.state !== 1; i++) await new Promise((r) => setTimeout(r, 100));
        const out = { boosted: onBefore > 0, boostedAgain: on > onBefore, ready, state: player.state, muted: player.muted };
        player.destroy(); box.remove();
        return out;
      })()`, { gesture: true });
      assert.deepEqual(r, { boosted: true, boostedAgain: false, ready: 2, state: 1, muted: false });
    });

    // --- A real blast with a YouTube video
    const status = () => ev(`chrome.runtime.sendMessage({ type: 'BKB_AUDIO_STATUS' })`);
    async function blast(name, patch, { clicked = true } = {}) {
      writeFileSync(join(site, name), '<!doctype html><title>limited</title>');
      await ev(`(async () => {
        const { DEFAULT_SETTINGS, todayKey } = await import('/lib/common.js');
        await chrome.storage.local.set({ nag: null, usage: { [todayKey()]: { '127.0.0.1': 999 } }, settings: { ...DEFAULT_SETTINGS,
          limits: [{ site: '127.0.0.1', minutes: 1 }], video: 'youtube', youtube: { id: '${NORMAL}', start: 0, end: 0 }, ...${JSON.stringify(patch)} } });
        return true; })()`);
      const t = await b.open(`http://127.0.0.1:${web.port}/${name}`);
      const page = await connect(t, name);
      await b.activate(t.id);
      await page.front();
      // Browsers only let a site make noise once it has been clicked.
      if (clicked) await page.ev('true', { gesture: true });
      await ev(`chrome.runtime.sendMessage({ type: 'BKB_REFRESH' }).then(() => true)`);
      const frame = await waitFor(async () => (await b.targets()).find((x) => x.type === 'iframe' && x.url.includes('overlay.html?token=')), { what: 'overlay' });
      const f = await connect(frame, 'overlay');
      await f.ev(`(() => { window.seen = {}; addEventListener('message', (e) => {
        if (e.data?.bkb) return void (seen[e.data.bkb] = true);
        const { info } = JSON.parse(e.data); if (info?.playerState !== undefined) { seen.state = info.playerState; seen.muted = info.muted; } }); return true; })()`);
      return {
        seen: () => f.ev('seen'),
        siren: () => f.ev(`(() => { const v = document.getElementById('video');
          return { playing: !v.hidden && !v.paused && v.currentTime > 0, muted: v.muted, youtube: !!document.querySelector('#screen iframe') }; })()`),
        hint: () => f.ev(`document.getElementById('soundHint').hidden ? null : document.getElementById('soundHint').textContent`),
        async end() {
          await f.ev(`document.getElementById('closeTab').click(), true`, { gesture: true });
          await waitFor(async () => !(await b.targets()).some((x) => x.id === t.id), { what: 'tab closed' });
        },
      };
    }

    await test('blast on the current output: boosted right in the overlay', boostOnly, async () => {
      const x = await blast('here.html', { outputMode: 'default' });
      const s = await waitFor(async () => { const s = await x.seen(); return s.state === 1 && s['sound-on'] && s; }, { what: 'boosted video' });
      assert.equal(s.muted, false);
      assert.equal((await status()).playing, false);
      await x.end();
    });

    await test('blast on the speakers with none to be found: plays in the overlay', boostOnly, async () => {
      const x = await blast('nospeakers.html', { outputMode: 'auto' });
      const s = await waitFor(async () => { const s = await x.seen(); return s.state === 1 && s['sound-on'] && s; }, { what: 'boosted video' });
      assert.equal(s.muted, false);
      assert.equal((await status()).playing, false);
      await x.end();
    });

    for (const outputMode of b.kind === 'chrome' ? ['default', 'auto'] : ['default']) {
      await test(`a video that stalls without an error gives way to the siren (${outputMode})`, async () => {
        const x = await blast(`stalls-${outputMode}.html`, { outputMode, youtube: { id: STALLS, start: 0, end: 0 } });
        const s = await waitFor(async () => { const s = await x.siren(); return s.playing && s; }, { timeout: 20000, what: 'siren' });
        assert.equal(s.youtube, false);
        // For the speakers, the sound comes from the background and the picture is silent.
        await waitFor(async () => (await status()).playing === (outputMode === 'auto'), { what: 'sound in the right place' });
        assert.equal(s.muted, outputMode === 'auto');
        await x.end();
      });
    }

    await test('blast on a site nobody has clicked: Chrome plays it in the background instead', chromeOnly, async () => {
      const x = await blast('unclicked.html', { outputMode: 'default' }, { clicked: false });
      await waitFor(async () => (await status()).playing, { timeout: 12000, what: 'background sound' });
      const s = await waitFor(async () => { const s = await x.seen(); return s.state === 1 && s; }, { what: 'picture' });
      assert.equal(s.muted, true);
      await x.end();
      await waitFor(async () => !(await status()).playing, { what: 'sound stopped' });
    });

    await test('blast on a chosen device: the sound plays there and the overlay is silent', chromeOnly, async (ctx) => {
      const devices = await ev(`import('/lib/loudness.js').then((m) => m.requestOutputs())`, { gesture: true });
      const device = devices.at(-1);
      ctx.diagnostic(JSON.stringify(devices.map((d) => d.label)));
      // Get the offscreen page up, to watch what it sends where.
      await ev(`chrome.runtime.sendMessage({ type: 'BKB_PLAY_AUDIO', video: 'default' })`);
      const off = await connect(await waitFor(async () => (await b.targets()).find((x) => x.url.endsWith('/offscreen/offscreen.html')), { what: 'offscreen page' }), 'offscreen');
      await off.ev(`(() => { window.sent = { peak: 0, sinks: [] }; const { start } = AudioBufferSourceNode.prototype;
        AudioBufferSourceNode.prototype.start = function (...a) {
          for (const v of this.buffer.getChannelData(0)) sent.peak = Math.max(sent.peak, Math.abs(v));
          if (!sent.sinks.includes(this.context.sinkId)) sent.sinks.push(this.context.sinkId);
          sent.state = this.context.state;
          return start.apply(this, a); }; return true; })()`);

      const x = await blast('there.html', { outputMode: 'manual', outputDevice: device, boostDb: 12 });
      const st = await waitFor(async () => { const s = await status(); return s.playing && s.device && s; }, { timeout: 12000, what: 'sound on the device' });
      const sent = await waitFor(async () => { const s = await off.ev('sent'); return s.peak > 0.05 && s; }, { what: 'sound that is not silence' });
      const s = await waitFor(async () => { const s = await x.seen(); return s.state === 1 && s; }, { what: 'picture' });
      ctx.diagnostic(JSON.stringify({ st, sent, s }));
      assert.equal(st.device, device.label);
      assert.deepEqual(sent.sinks, [device.id]);
      assert.equal(sent.state, 'running');
      assert.equal(s.muted, true);
      await x.end();
      await waitFor(async () => !(await status()).playing, { what: 'sound stopped' });
    });
  } finally {
    b.kill();
    web.close();
    yt.close();
    rmSync(site, { recursive: true, force: true });
  }
}
