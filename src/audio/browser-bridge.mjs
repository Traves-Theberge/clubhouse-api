import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { AudioRuntimeError } from './media-engine.mjs';

const require = createRequire(import.meta.url);
const METHODS = new Set(['connect', 'setPermission', 'invalidate', 'readFrames', 'publishFile', 'publishAgent', 'publishMicrophone', 'stopPublishing', 'disconnect']);
const SOURCE_NAMES = ['bridge-page.mjs', 'media-engine.mjs', 'pcm.mjs', 'receive-worklet.mjs'];
const HTML = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Clubhouse agent audio</title><body><h1>Private agent audio bridge</h1><p id="status">No microphone is open. Agent audio is controlled by the local core service.</p><p id="permission" role="status"></p><button id="stop" type="button">Stop publishing and close microphone</button><script src="sdk.js"></script><script type="module" src="bridge-page.mjs"></script></body></html>';

export async function createBrowserBridge(notify) {
  let browser, context, page, server;
  const capability = randomBytes(32).toString('hex');
  const cookie = randomBytes(32).toString('hex');
  const root = `/${capability}/`;
  let origin;
  const assets = new Map();
  try {
    for (const name of SOURCE_NAMES) assets.set(`${root}${name}`, await readFile(new URL(name, import.meta.url)));
    // Package main is the standalone UMD SDK; no CDN or arbitrary local-file route exists.
    assets.set(`${root}sdk.js`, await readFile(require.resolve('agora-rtc-sdk-ng')));
    server = createServer((request, response) => {
      const host = new URL(origin).host;
      const requestOrigin = request.headers.origin;
      const fetchSite = request.headers['sec-fetch-site'];
      if (request.method !== 'GET' || request.headers.host !== host || (requestOrigin && requestOrigin !== origin)
        || (fetchSite && !['none', 'same-origin'].includes(fetchSite))) {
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
      const asset = assets.get(request.url);
      if (!asset) { response.writeHead(404); response.end('Not found'); return; }
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }); response.end(asset);
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    origin = `http://127.0.0.1:${server.address().port}`;
    const options = { headless: false, timeout: 30000, args: ['--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] };
    try { browser = await chromium.launch({ ...options, channel: 'chrome' }); }
    catch { browser = await chromium.launch(options); }
    context = await browser.newContext({ permissions: [], acceptDownloads: false });
    // Do not forward/retain browser logs or SDK exceptions. Disable all console output in page.
    await context.addInitScript(() => { for (const name of ['log', 'debug', 'info', 'warn', 'error', 'trace', 'dir', 'table']) console[name] = () => {}; });
    page = await context.newPage();
    page.on('close', () => notify({ type: 'disconnected', reason: 'browser-closed' }));
    browser.on('disconnected', () => notify({ type: 'disconnected', reason: 'browser-closed' }));
    await page.exposeBinding('audioBridgeEvent', (_source, event) => {
      // Events never contain credentials or device labels; only closed state fields cross here.
      if (event && ['state', 'permission-revoked', 'disconnected'].includes(event.type)) notify(event);
    });
    await page.goto(`${origin}${root}`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.audioBridgeReady === true, null, { timeout: 15000 });
    return {
      async call(method, input) {
        if (!METHODS.has(method)) throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
        try {
          const value = input?.bytes instanceof Uint8Array ? { ...input, bytes: Array.from(input.bytes) } : input;
          const result = await page.evaluate(async ({ method, input }) => {
            if (method === 'publishFile' || method === 'publishAgent') input.bytes = Uint8Array.from(input.bytes);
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
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
        await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
        assets.clear();
      },
    };
  } catch {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (server?.listening) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    assets.clear();
    throw new AudioRuntimeError('AUDIO_CONNECT_FAILED', { component: 'browser-bridge', phase: 'bridge-startup' });
  }
}
