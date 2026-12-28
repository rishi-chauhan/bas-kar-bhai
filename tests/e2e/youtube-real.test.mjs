// The boost against the real YouTube player. youtube-sound.test.mjs covers the
// details with a stand-in; this catches YouTube changing something under us.
// Skipped when YouTube can't be reached or won't play for this computer (it
// turns some servers away as bots).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason, launch, online, openOptions } from './browser.mjs';

const skip = skipReason() || ((await online()) ? false : 'YouTube is not reachable');

test('the boost makes a real YouTube video louder', { skip, timeout: 90000 }, async (ctx) => {
  const b = await launch({ fakeDevices: true });
  try {
    const { o } = await openOptions(b);
    // The same few seconds of Big Buck Bunny each time. From the start: YouTube
    // may send a fresh browser profile nothing past a video's first minute.
    const listen = (boostDb) => o.ev(`(async () => {
      const { createPlayer } = await import('/lib/youtube.js');
      const box = document.body.appendChild(document.createElement('div'));
      let on = false; let played = false; let error = null; let sum = 0; let n = 0;
      const player = createPlayer(box, { id: 'aqz-KE-bpKQ', start: 0, end: 15 }, { boostDb: ${boostDb},
        onReady: () => { player.loud(); player.play(); }, onSound: () => (on = true),
        onState: (s) => { if (s === 1) played = true; }, onError: (e) => (error = String(e?.message ?? e)),
        onSamples: ([left]) => { if (left.some((x) => x)) for (const x of left) { sum += x * x; n++; } } });
      for (let i = 0; i < 100 && n < 250000 && !error; i++) await new Promise((r) => setTimeout(r, 200));
      player.destroy(); box.remove();
      return { on, played, error, n, rms: n ? Math.sqrt(sum / n) : 0 };
    })()`, { gesture: true });

    const plain = await listen(0);
    ctx.diagnostic(JSON.stringify({ plain }));
    if (!plain.played) return ctx.skip('YouTube would not play the video here');
    const boosted = await listen(12);
    const db = 20 * Math.log10(boosted.rms / plain.rms);
    ctx.diagnostic(JSON.stringify({ boosted, db }));
    assert.ok(plain.on && plain.rms > 0, 'the sound came through');
    // Less than 12: the limiter holds the loud parts down.
    assert.ok(db > 4, `louder by ${db} dB`);
  } finally {
    b.kill();
  }
});
