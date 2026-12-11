import { createMediaEngine, createBrowserReceive, createBrowserStream, decodeBrowserAudio, safeAudioError, callMediaEngine } from './media-engine.js';

const status = document.getElementById('status');
const permission = document.getElementById('permission');
const stop = document.getElementById('stop');
if (!status || !permission || !stop) throw new Error('Audio bridge page is incomplete.');
const engine = createMediaEngine({
  sdk: window.AgoraRTC,
  createReceive: (callback, onFailure) => createBrowserReceive(callback, new URL('./receive-worklet.js', import.meta.url), onFailure),
  decodeAudio: decodeBrowserAudio,
  createStream: (options) => createBrowserStream(options, new URL('./publish-worklet.js', import.meta.url)),
  notify(event) {
    if (event.type === 'state') {
      status.textContent = event.state.connected ? (event.state.publishing ? `Publishing ${event.state.source}; finite automatic stop active.` : 'Connected for agent audio input. No microphone is open.') : 'Audio disconnected.';
    }
    void window.audioBridgeEvent(event).catch(() => {});
  },
});
window.audioBridgeCall = async (method, input) => {
  permission.textContent = method === 'publishMicrophone' ? 'Microphone requested explicitly. Approve or deny using the browser permission prompt. Stop closes the microphone.' : '';
  try {
    const value = await callMediaEngine(engine, method, input);
    return { ok: true, value };
  } catch (error) {
    const safe = safeAudioError(error);
    return { ok: false, code: safe.code, diagnostics: safe.diagnostics };
  }
};
stop.addEventListener('click', () => { void engine.stopPublishing().catch(() => {}); permission.textContent = 'All audio publishing stopped; no microphone is open.'; });
window.addEventListener('pagehide', () => { void engine.disconnect(); });
window.audioBridgeReady = true;
