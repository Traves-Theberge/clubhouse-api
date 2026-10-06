import { createMediaEngine, createBrowserReceive, decodeBrowserAudio, safeAudioError } from './media-engine.mjs';

const status = document.getElementById('status');
const permission = document.getElementById('permission');
const engine = createMediaEngine({
  sdk: window.AgoraRTC,
  createReceive: (callback) => createBrowserReceive(callback, new URL('./receive-worklet.mjs', import.meta.url)),
  decodeAudio: decodeBrowserAudio,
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
    let value;
    if (method === 'setPermission' && input && typeof input === 'object') value = await engine.setPermission(input.canPublish, { revoked: input.revoked === true });
    else value = await engine[method](input);
    return { ok: true, value };
  } catch (error) {
    const safe = safeAudioError(error);
    return { ok: false, code: safe.code, diagnostics: safe.diagnostics };
  }
};
document.getElementById('stop').addEventListener('click', () => { void engine.stopPublishing().catch(() => {}); permission.textContent = 'All audio publishing stopped; no microphone is open.'; });
window.addEventListener('pagehide', () => { void engine.disconnect(); });
window.audioBridgeReady = true;
