// Plays the blast's sound away from the website: on the built-in speakers
// (output devices are only reachable from a top-level extension page), or
// whenever the website's autoplay policy blocks sound in the overlay.
//
// Where it runs depends on the browser:
//   * Chrome: in the offscreen document (offscreen/offscreen.js).
//   * Firefox: right in the background page, which has a DOM there.
import { resolveVideoUrl } from './media-db.js';
import { createPlayer } from './youtube.js';
import { attachBoost, chooseOutput, openSpeaker } from './loudness.js';
import { loopClip } from './loop.js';

let audio = null;
let audioCtx = null;
let currentUrl = null;
let ytPlayer = null;
let speaker = null;
// The device a YouTube video's sound is really coming out of, once it is.
let speakerLabel = null;

export function stop() {
  generation++;
  audio?.pause();
  audio?.remove();
  audio = null;
  audioCtx?.close();
  audioCtx = null;
  ytPlayer?.destroy();
  ytPlayer = null;
  speaker?.close();
  speaker = null;
  speakerLabel = null;
  if (currentUrl?.startsWith('blob:')) URL.revokeObjectURL(currentUrl);
  currentUrl = null;
}

// Whether a blast is sounding right now.
export function status() {
  if (ytPlayer) return { playing: ytPlayer.state === 1, device: speakerLabel };
  return { playing: !!audio && !audio.paused && audio.currentTime > 0 };
}

// Bumped by every play/stop, so a slow play() that got overtaken gives up.
let generation = 0;

// Resolves to { device }: the name of the output it's playing on, or null for the default.
export async function play({ video: choice, youtube, clip = null, boostDb = 0, outputMode = 'default', outputDevice = null }) {
  stop();
  const mine = ++generation;

  // YouTube's audio lives in a cross-origin frame, which knows nothing of our
  // output devices. So for the speakers, the frame sends the sound here.
  if (choice === 'youtube' && youtube?.id) {
    let holdBack = false;
    let onSamples = null;
    const letGo = () => {
      holdBack = false;
      ytPlayer?.loud();
    };
    if (outputMode !== 'default') {
      const output = await chooseOutput(outputMode, outputDevice);
      const opened = output && (await openSpeaker(output.id));
      if (mine !== generation) {
        opened?.close();
        return { device: null };
      }
      // The overlay can play it on the current output itself, picture and all.
      if (!opened) throw new Error('no speakers to play on');
      speaker = opened;
      // Stay quiet until the sound is ours, or it starts in the headphones.
      // If that doesn't happen, headphones it is.
      holdBack = true;
      setTimeout(() => mine === generation && holdBack && letGo(), 6000);
      onSamples = (channels, rate) => {
        speaker?.feed(channels, rate);
        speakerLabel = output.label;
      };
    }
    ytPlayer = createPlayer(document.body, youtube, {
      loop: true,
      boostDb,
      onSamples,
      onSound: letGo,
      onReady: () => {
        if (holdBack) ytPlayer.mute();
        else ytPlayer.loud();
        ytPlayer.play();
      },
      onState: (state) => state === 1 && !holdBack && ytPlayer?.loud(),
    });
    return { device: null };
  }
  if (choice === 'youtube') choice = 'default';

  // A fresh element each time: an element can only be wired into Web Audio once.
  const el = (audio = document.createElement('audio'));
  document.body.append(el);
  loopClip(el, clip || {});
  const url = (currentUrl = await resolveVideoUrl(choice));
  if (mine !== generation) return { device: null };
  el.src = url;
  el.volume = 1;

  const output = await chooseOutput(outputMode, outputDevice);
  const sinkId = output?.id || '';
  const ctx = await attachBoost(el, { boostDb, sinkId });
  if (mine !== generation) {
    ctx?.close();
    return { device: null };
  }
  audioCtx = ctx;
  // No Web Audio (boost off)? The element can still pick the device itself.
  if (!ctx && sinkId) await el.setSinkId(sinkId).catch(() => {});
  await el.play();
  return { device: output?.label || null };
}
