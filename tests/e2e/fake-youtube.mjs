// A stand-in for youtube-nocookie.com's embed, so the YouTube sound tests run
// without YouTube: a local https server, and a proxy that sends the browser to
// it. The page speaks the bits of YouTube's postMessage protocol that
// lib/youtube.js uses and, like YouTube, streams through MediaSource under a
// strict CSP. It says nothing about YouTube's real player.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOST = 'www.youtube-nocookie.com';
// Four seconds of a quiet 440 Hz tone.
const TONE = readFileSync(new URL('../fixtures/tone.webm', import.meta.url));

// Video ids that behave differently.
export const NORMAL = 'normal_____';
export const SWAPS_SOURCE = 'swaps______'; // moves to a file on another origin mid-play, once
export const STALLS = 'stalls_____'; // looks fine, but no data ever comes

const PAGE = `<!doctype html><title>fake embed</title><video playsinline></video><script nonce="t">
  const video = document.querySelector('video');
  const id = location.pathname.split('/').pop();
  const q = new URLSearchParams(location.search);
  let listener = null;
  const tell = (event, info) => listener?.source.postMessage(JSON.stringify({ event, info }), listener.origin);
  const info = () => tell('infoDelivery', { muted: video.muted, currentTime: video.currentTime,
    playerState: video.paused ? 2 : video.readyState < 3 ? 3 : 1 });
  const play = () => video.play().catch(() => {});
  addEventListener('message', (e) => {
    if (typeof e.data !== 'string') return;
    const m = JSON.parse(e.data);
    if (m.event === 'listening') { if (!listener) { listener = e; tell('onReady'); info(); } return; }
    if (m.func === 'playVideo') play();
    if (m.func === 'pauseVideo') video.pause();
    if (m.func === 'mute') video.muted = true;
    if (m.func === 'unMute') video.muted = false;
    if (m.func === 'setVolume') video.volume = m.args[0] / 100;
    if (m.func === 'seekTo') video.currentTime = m.args[0];
    info();
  });
  setInterval(info, 250);
  video.addEventListener('playing', () => tell('onStateChange', 1));
  video.addEventListener('ended', () => tell('onStateChange', 0));
  const ms = new MediaSource();
  video.src = URL.createObjectURL(ms);
  ms.addEventListener('sourceopen', async () => {
    if (id === '${STALLS}') return;
    const sb = ms.addSourceBuffer('video/webm; codecs="opus"');
    sb.addEventListener('updateend', () => ms.readyState === 'open' && ms.endOfStream());
    sb.appendBuffer(await (await fetch('/tone.webm')).arrayBuffer());
  });
  if (q.get('autoplay') === '1') play();
  if (id === '${SWAPS_SOURCE}' && !sessionStorage.swapped) setTimeout(() => {
    sessionStorage.swapped = 1;
    video.src = 'https://media.youtube-nocookie.com/tone.webm';
    play();
  }, 5000);
</script>`;

export async function fakeYouTube() {
  const dir = mkdtempSync(join(tmpdir(), 'bkb-cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${HOST}`,
    '-addext', `subjectAltName=DNS:${HOST},DNS:media.youtube-nocookie.com`,
    '-keyout', join(dir, 'key'), '-out', join(dir, 'cert')], { stdio: 'ignore' });
  const tls = createTlsServer({ key: readFileSync(join(dir, 'key')), cert: readFileSync(join(dir, 'cert')) }, (req, res) => {
    if (req.url === '/tone.webm') return res.writeHead(200, { 'content-type': 'video/webm' }).end(TONE);
    if (!req.url.startsWith('/embed/')) return res.writeHead(404).end();
    res.writeHead(200, {
      'content-type': 'text/html',
      'content-security-policy': "script-src 'nonce-t' 'strict-dynamic'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'",
    }).end(PAGE);
  });
  rmSync(dir, { recursive: true, force: true });
  await new Promise((r) => tls.listen(0, '127.0.0.1', r));

  const proxy = createServer((_req, res) => res.writeHead(502).end());
  proxy.on('connect', (req, socket) => {
    socket.on('error', () => {});
    if (!req.url.endsWith('youtube-nocookie.com:443')) return socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    const up = connect(tls.address().port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      up.pipe(socket).pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('close', () => up.destroy());
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  return {
    proxyPort: proxy.address().port,
    close() {
      for (const s of [proxy, tls]) { s.close(); s.closeAllConnections(); }
    },
  };
}
