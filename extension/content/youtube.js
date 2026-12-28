// Runs only inside the extension's own YouTube embeds (the manifest limits it
// to youtube-nocookie.com embeds carrying our bkb=1 marker) and does nothing
// until one of our pages, as the direct parent, asks for it. See createPlayer
// in lib/youtube.js for the other end.
//
//   parent -> { bkb: 'sound', boostDb, tap }   boost the video; with `tap`, hand
//                                              the sound over instead of playing it
//   child  -> { bkb: 'sound-on' }              it worked
//             { bkb: 'samples', channels, rate }  sound, with `tap`
//             { bkb: 'sound-lost' }            the video changed to something Web
//                                              Audio may only play as silence

(() => {
  if (window.parent === window) return;
  const EXT_ORIGIN = new URL(chrome.runtime.getURL('')).origin;
  const reply = (message, transfer = []) => window.parent.postMessage(message, EXT_ORIGIN, transfer);
  let busy = false;
  let on = false;

  // Web Audio silences media from another origin. YouTube streams through
  // blob: URLs, which are fine. Anything else is left alone.
  const usable = (video) => !!video?.currentSrc && new URL(video.currentSrc).origin === location.origin;

  window.addEventListener('message', async (event) => {
    // The browser fills in the origin, so no website can pose as us.
    if (event.origin !== EXT_ORIGIN || event.source !== window.parent || event.data?.bkb !== 'sound') return;
    if (on) reply({ bkb: 'sound-on' });
    if (busy) return;
    const video = document.querySelector('video');
    if (!usable(video)) return;
    busy = true;
    const { boostDb, tap } = event.data;
    try {
      const { attachBoost } = await import(chrome.runtime.getURL('lib/loudness.js'));
      const onSamples = tap && ((channels, rate) => reply({ bkb: 'samples', channels, rate }, channels.map((c) => c.buffer)));
      // It plays on meanwhile, so there's time for a slow audio device to wake
      // up. A null means it never did: the video is untouched, and the next
      // request may try again.
      const ctx = await attachBoost(video, { boostDb, onSamples, patienceMs: 4000 });
      if (!ctx) return void (busy = false);
      on = true;
      reply({ bkb: 'sound-on' });
      const check = () => !usable(video) && reply({ bkb: 'sound-lost' });
      video.addEventListener('loadstart', check);
      check();
    } catch {
      busy = false;
    }
  });
})();
