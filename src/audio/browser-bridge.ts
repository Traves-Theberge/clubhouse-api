// Must initialize privacy checks before Playwright caches diagnostic modes.
import { browserDiagnosticsUnsafe } from '../browser-privacy.js';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { AudioRuntimeError, isRecord, isAudioEvent } from './media-engine.js';
import type { AudioBridge, AudioBridgeMethod, AudioNotify } from './media-types.js';
import type { Browser, BrowserContext, BrowserType, Page, LaunchOptions } from 'playwright';
import type { Server } from 'node:http';

const require = createRequire(import.meta.url);
// Constant CJS interop runs after the privacy snapshot; ESM linking can initialize CJS SDK imports early.
const { chromium }: { chromium: BrowserType } = require('playwright');
const METHODS: Readonly<Record<AudioBridgeMethod, true>> = { connect: true, setPermission: true, invalidate: true, readFrames: true, publishFile: true, publishAgent: true, publishMicrophone: true, publishAgentStream: true, writeAgentAudio: true, stopPublishing: true, disconnect: true };
const PRIVATE_METHODS: Readonly<Partial<Record<AudioBridgeMethod, true>>> = { connect: true, readFrames: true, publishAgent: true, publishFile: true, publishMicrophone: true, publishAgentStream: true, writeAgentAudio: true };
const SOURCE_NAMES = ['bridge-page.js', 'media-engine.js', 'pcm.js', 'receive-worklet.js', 'publish-worklet.js'];
const HTML = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Clubhouse agent audio</title><body><h1>Private agent audio bridge</h1><p id="status">No microphone is open. Agent audio is controlled by the local core service.</p><p id="permission" role="status"></p><button id="stop" type="button">Stop publishing and close microphone</button><script src="sdk.js"></script><script type="module" src="audio/bridge-page.js"></script></body></html>';

export async function createBrowserBridge(notify: AudioNotify): Promise<AudioBridge> {
  if (browserDiagnosticsUnsafe()) throw new AudioRuntimeError('AUDIO_CONNECT_FAILED', { component: 'browser-bridge', phase: 'bridge-startup', reason: 'unsafe-browser-logging' });
  let browser: Browser | undefined, context: BrowserContext | undefined, server: Server | undefined;
  const capability = randomBytes(32).toString('hex');
  const cookie = randomBytes(32).toString('hex');
  const root = `/${capability}/`;
  let origin = '';
  const assets = new Map<string, Buffer>();
  try {
    for (const name of SOURCE_NAMES) assets.set(`${root}audio/${name}`, await readFile(new URL(name, import.meta.url)));
    assets.set(`${root}api-types.js`, await readFile(new URL('../api-types.js', import.meta.url)));
    // Package main is the standalone UMD SDK; no CDN or arbitrary local-file route exists.
    assets.set(`${root}sdk.js`, await readFile(require.resolve('agora-rtc-sdk-ng')));
    const bridgeServer = server = createServer((request, response) => {
      const host = new URL(origin).host;
      const requestOrigin = request.headers.origin;
      const fetchSite = request.headers['sec-fetch-site'];
      if (request.method !== 'GET' || request.headers.host !== host || (requestOrigin && requestOrigin !== origin)
        || (fetchSite && (typeof fetchSite !== 'string' || !['none', 'same-origin'].includes(fetchSite)))) {
        response.writeHead(403); response.end('Forbidden'); return;
      }
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Referrer-Policy', 'same-origin');
      response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src https: wss:; worker-src 'self' blob:; media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      response.setHeader('Permissions-Policy', 'microphone=(self), camera=(), display-capture=()');
      if (request.url === root) {
        response.setHeader('Set-Cookie', `bridge=${cookie}; HttpOnly; SameSite=Strict; Path=${root}`);
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(HTML); return;
      }
      if (request.headers.cookie !== `bridge=${cookie}` || request.headers.referer?.startsWith(`${origin}${root}`) !== true) {
        response.writeHead(403); response.end('Forbidden'); return;
      }
      const asset = assets.get(request.url ?? '');
      if (!asset) { response.writeHead(404); response.end('Not found'); return; }
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }); response.end(asset);
    });
    await new Promise<void>((resolve, reject) => { bridgeServer.once('error', reject); bridgeServer.listen(0, '127.0.0.1', resolve); });
    const address = bridgeServer.address();
    if (!address || typeof address === 'string') throw new AudioRuntimeError('AUDIO_CONNECT_FAILED');
    origin = `http://127.0.0.1:${address.port}`;
    // The bridge is a real browser because that is what the RTC SDK runs in.
    // By default it has a window. An embedding application that has its own
    // can ask for none (`hidden`, Chrome's full headless mode) or for the
    // window to be parked off-screen (`offscreen`, the same headed browser).
    const mode = process.env.CLUBHOUSE_AUDIO_WINDOW;
    const parked = mode === 'offscreen' ? ['--window-position=-32000,-32000', '--window-size=480,320'] : [];
    const options: LaunchOptions = { headless: mode === 'hidden', timeout: 30000, args: ['--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', ...parked] };
    try { browser = await chromium.launch({ ...options, channel: 'chrome' }); }
    catch { browser = await chromium.launch(options); }
    const bridgeBrowser = browser;
    const bridgeContext = context = await bridgeBrowser.newContext({ permissions: [], acceptDownloads: false });
    // Do not forward/retain browser logs or SDK exceptions. Disable all console output in page.
    await bridgeContext.addInitScript(() => { for (const name of ['log', 'debug', 'info', 'warn', 'error', 'trace', 'dir', 'table'] as const) console[name] = () => {}; });
    const page: Page = await bridgeContext.newPage();
    page.on('close', () => notify({ type: 'disconnected', reason: 'browser-closed' }));
    page.on('crash', () => notify({ type: 'disconnected', reason: 'browser-crashed' }));
    bridgeBrowser.on('disconnected', () => notify({ type: 'disconnected', reason: 'browser-closed' }));
    await page.exposeBinding('audioBridgeEvent', (_source, event: unknown) => {
      // Validate the event shape; SDK errors are sanitized inside the media engine.
      if (isAudioEvent(event)) notify(event);
    });
    await page.goto(`${origin}${root}`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.audioBridgeReady === true, null, { timeout: 15000 });
    return {
      async call(method: AudioBridgeMethod, input?: unknown) {
        if (!Object.hasOwn(METHODS, method)) throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
        if (PRIVATE_METHODS[method] === true && browserDiagnosticsUnsafe()) {
          throw new AudioRuntimeError('AUDIO_CONNECT_FAILED', { component: 'browser-bridge', phase: method, reason: 'unsafe-browser-logging' });
        }
        try {
          const value = isRecord(input) && input.bytes instanceof Uint8Array ? { ...input, bytes: Array.from(input.bytes) } : input;
          const result = await page.evaluate(async ({ method, input }) => {
            if (method === 'publishFile' || method === 'publishAgent') {
              if (typeof input !== 'object' || input === null || !('bytes' in input) || !Array.isArray(input.bytes) || !input.bytes.every((byte: unknown) => typeof byte === 'number')) return { ok: false as const, code: 'INVALID_AUDIO_INPUT', diagnostics: {} };
              input.bytes = Uint8Array.from(input.bytes as number[]);
            }
            return window.audioBridgeCall(method, input);
          }, { method, input: value });
          if (!result.ok) throw new AudioRuntimeError(result.code, result.diagnostics);
          return result.value;
        } catch (error) {
          if (error instanceof AudioRuntimeError) throw error;
          throw new AudioRuntimeError('AUDIO_CONNECT_FAILED', { component: 'browser-bridge', phase: method });
        }
      },
      async close() {
        await bridgeContext.close().catch(() => {});
        try { await bridgeBrowser.close(); }
        catch { throw new AudioRuntimeError('AUDIO_DISCONNECT_FAILED', { component: 'browser-bridge', phase: 'disconnect' }); }
        await new Promise<void>((resolve) => { bridgeServer.close(() => resolve()); bridgeServer.closeAllConnections(); });
        assets.clear();
      },
    };
  } catch {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    const remainingServer = server;
    if (remainingServer?.listening) await new Promise<void>((resolve) => { remainingServer.close(() => resolve()); remainingServer.closeAllConnections(); });
    assets.clear();
    throw new AudioRuntimeError('AUDIO_CONNECT_FAILED', { component: 'browser-bridge', phase: 'bridge-startup' });
  }
}
