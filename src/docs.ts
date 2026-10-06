import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SPEC_FILE } from './contract.js';

const require = createRequire(import.meta.url);
const assets = dirname(require.resolve('swagger-ui-dist/package.json'));
const PORT = 8787;
const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Clubhouse AI — Swagger</title>
  <link rel="stylesheet" href="/swagger-ui.css">
  <link rel="stylesheet" href="/docs.css">
</head>
<body>
  <header class="contract-notice">
    <strong>Clubhouse AI · API contract explorer</strong>
    <p>67 documented operations · unofficial, evidence-labelled contracts · authenticated success schemas not yet verified</p>
    <p>Documentation only. “Try it out” is disabled. Authenticate locally with <code>npm run login</code> and use the MCP service for requests. Never enter session cookies or tokens here.</p>
    <a href="/openapi.json">Download OpenAPI JSON</a>
  </header>
  <main id="swagger-ui"></main>
  <script src="/swagger-ui-bundle.js"></script>
  <script src="/docs-init.js"></script>
</body>
</html>`;
const init = `window.ui = SwaggerUIBundle({
  url: '/openapi.json',
  dom_id: '#swagger-ui',
  deepLinking: true,
  filter: true,
  displayOperationId: true,
  showExtensions: true,
  showCommonExtensions: true,
  docExpansion: 'none',
  supportedSubmitMethods: [],
  persistAuthorization: false,
  validatorUrl: null,
  presets: [SwaggerUIBundle.presets.apis]
});`;
const css = `body { margin: 0; background: #fafafa; }
.contract-notice { padding: 20px max(24px, calc((100vw - 1460px) / 2)); color: #e9edf5; background: #172238; font: 14px/1.5 system-ui, sans-serif; }
.contract-notice strong { font-size: 20px; }
.contract-notice p { margin: 8px 0; }
.contract-notice a { color: #93c5fd; }
.contract-notice code { background: #293851; padding: 2px 5px; border-radius: 3px; }
.swagger-ui .auth-wrapper, .swagger-ui .authorization__btn { display: none; }
.swagger-ui .info { margin: 28px 0; }`;
const inline: Record<string, readonly [string, string]> = {
  '/': ['text/html; charset=utf-8', html],
  '/docs-init.js': ['text/javascript; charset=utf-8', init],
  '/docs.css': ['text/css; charset=utf-8', css],
};
const files: Record<string, readonly [string, string]> = {
  '/openapi.json': ['application/json; charset=utf-8', SPEC_FILE],
  '/swagger-ui.css': ['text/css; charset=utf-8', join(assets, 'swagger-ui.css')],
  '/swagger-ui-bundle.js': ['text/javascript; charset=utf-8', join(assets, 'swagger-ui-bundle.js')],
};

export function createDocsServer(): Server {
  return createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const port = response.socket?.localPort;
    if (![ `127.0.0.1:${port}`, `localhost:${port}` ].includes(request.headers.host ?? '')) {
      response.writeHead(403).end('Loopback host required.');
      return;
    }
    if (!['GET', 'HEAD'].includes(request.method ?? '')) {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end('Documentation is read-only.');
      return;
    }
    try {
      const path = new URL(request.url ?? '/', `http://127.0.0.1:${port}`).pathname;
      const entry = (Object.hasOwn(inline, path) ? inline[path] : undefined) ?? (Object.hasOwn(files, path) ? files[path] : undefined);
      if (!entry) {
        response.writeHead(404).end('Not found.');
        return;
      }
      const [type, source] = entry;
      const body = Object.hasOwn(inline, path) ? Buffer.from(source) : await readFile(source);
      response.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch {
      response.writeHead(500).end('Documentation asset unavailable. Check the installation and openapi.json.');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createDocsServer();
  server.on('error', () => {
    process.stderr.write(`Cannot start Swagger UI on 127.0.0.1:${PORT}. Check whether the port is already in use.\n`);
    process.exitCode = 1;
  });
  server.listen(PORT, '127.0.0.1', () => {
    process.stdout.write(`Clubhouse Swagger UI: http://127.0.0.1:${PORT}\n`);
  });
}
