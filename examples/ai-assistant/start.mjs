// Start the AI assistant page in one step: a small static server for the page, the pi-chat
// backend, and the browser opened on the page with this run's token.
//
//   node examples/ai-assistant/start.mjs
//
// Both servers listen on 127.0.0.1 only. Settings come from pi-chat.config.json in the repo root
// when it exists (cwd, tools, model, ...); the page's own origin is added to its origins.
// Ctrl+C (or closing the Terminal window) ends every conversation and both servers.
//
// Model choice: the page server also answers GET /models and POST /model, both with the same
// token as the backend. The chosen model applies to conversations started after the change,
// through resolveProfile; the page then starts a new conversation.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, loadConfig, loadHooks } from '../../server.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const PAGE_PORT = 5173;
const CONFIG = join(ROOT, 'pi-chat.config.json');

// Only the files the page needs are served: nothing else in the repo is reachable.
const FILES = {
  '/': join(HERE, 'index.html'),
  '/index.html': join(HERE, 'index.html'),
  '/pi-chat.js': join(ROOT, 'pi-chat.js'),
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

function fail(message) {
  console.error(`\n無法啟動：${message}`);
  process.exit(1);
}

function listen(server, port) {
  return new Promise((ok, no) => {
    server.once('error', no);
    server.listen(port, '127.0.0.1', () => ok(server.address().port));
  });
}

// ---- models ----

/** Pi's own settings: which models are enabled and which one is the default. */
function piSettings() {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
  try { return JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')); } catch { return {}; }
}

/** `pi --list-models` as [{ id: "provider/model", provider, context }]. */
function listModels(piBin) {
  return new Promise((ok) => {
    execFile(piBin, ['--list-models'], { timeout: 20000, maxBuffer: 4 << 20 }, (error, stdout) => {
      if (error) return ok([]);
      const rows = stdout.split('\n').slice(1).map((line) => line.trim().split(/\s+/)).filter((r) => r.length >= 3);
      ok(rows.map(([provider, model, context]) => ({ id: `${provider}/${model}`, provider, context })));
    });
  });
}

const glob = (pattern) => new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');

let currentModel = '';      // '' = Pi's own default
let models = [];            // filled at startup
let defaults = {};          // { piDefault: "provider/model" } from Pi's settings

// ---- page server ----

let backend;
const sha = (s) => createHash('sha256').update(String(s)).digest();
const authorized = (req) => {
  const sent = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
  return !!sent && !!backend && !backend.config.authenticate && timingSafeEqual(sha(sent), sha(backend.token));
};
const json = (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));

function readBody(req, limit = 4096) {
  return new Promise((ok, no) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; if (body.length > limit) { no(new Error('too large')); req.destroy(); } });
    req.on('end', () => ok(body));
    req.on('error', no);
  });
}

const pages = http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;

  if (path === '/models' || path === '/model') {
    if (!authorized(req)) return json(res, 401, { error: 'missing or wrong token' });
    if (path === '/models' && req.method === 'GET') return json(res, 200, { current: currentModel, ...defaults, models });
    if (path === '/model' && req.method === 'POST') {
      if (req.headers.origin && req.headers.origin !== origin) return json(res, 403, { error: 'wrong origin' });
      let model;
      try { model = JSON.parse(await readBody(req)).model; } catch { return json(res, 400, { error: 'bad body' }); }
      if (model !== '' && !models.some((m) => m.id === model)) return json(res, 400, { error: 'unknown model' });
      currentModel = model;
      console.log(`  模型    ${currentModel || '（Pi 預設）'}（新對話起生效）`);
      return json(res, 200, { current: currentModel });
    }
    return json(res, 405, { error: 'method not allowed' });
  }

  const file = req.method === 'GET' || req.method === 'HEAD' ? FILES[path] : null;
  if (!file) { res.writeHead(404).end('not found'); return; }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[file.slice(file.lastIndexOf('.'))], 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    res.writeHead(500).end('cannot read file');
  }
});

let pagePort;
try {
  pagePort = await listen(pages, PAGE_PORT);
} catch (error) {
  if (error.code !== 'EADDRINUSE') fail(error.message);
  pagePort = await listen(pages, 0);           // 5173 is taken: any free port will do
}
const origin = `http://127.0.0.1:${pagePort}`;

// ---- backend ----

const file = existsSync(CONFIG) ? CONFIG : null;
try {
  const fromFile = loadConfig(file);
  const hooks = fromFile.hooks ? await loadHooks(fromFile.hooks) : {};
  currentModel = fromFile.model;
  const settings = piSettings();
  const enabled = (Array.isArray(settings.enabledModels) ? settings.enabledModels : []).map(glob);
  models = (await listModels(fromFile.piBin)).map((m) => ({ ...m, enabled: enabled.some((re) => re.test(m.id) || re.test(m.id.split('/').slice(1).join('/'))) }));
  defaults = { piDefault: settings.defaultProvider && settings.defaultModel ? `${settings.defaultProvider}/${settings.defaultModel}` : '' };

  // the chosen model wins over the config's and over any model a hook picks
  const ownProfile = hooks.resolveProfile;
  const resolveProfile = async (identity) => ({ ...(ownProfile ? await ownProfile(identity) : {}), model: currentModel });

  backend = createServer({
    ...hooks,
    resolveProfile,
    ...(file ? {} : { cwd: ROOT }),
    port: 8770,                                  // the page talks to http://127.0.0.1:8770
    origins: [...new Set([origin, ...fromFile.origins])],
    pageUrl: `${origin}/`,
  }, file);
  await backend.listen();
} catch (error) {
  if (error.code === 'EADDRINUSE') fail('8770 埠已被占用，可能已經有一個 pi-chat 在執行。請先關掉它的終端機視窗再試一次。');
  fail(error.message);
}

const { config } = backend;
const url = `${origin}/#chat=${backend.token}`;
console.log('AI 助理已啟動');
console.log(`  頁面    ${url}`);
console.log(`  後端    ${backend.url}`);
console.log(`  工作目錄 ${config.cwd}`);
console.log(`  工具    ${config.tools.join(', ')}`);
console.log(`  模型    ${currentModel || `（Pi 預設${defaults.piDefault ? `：${defaults.piDefault}` : ''}）`}，可選 ${models.length} 個`);
console.log(`  設定檔  ${file ?? '（無，使用預設值）'}`);
console.log('\n關閉這個視窗或按 Ctrl+C 即可結束。');

if (!config.authenticate) {
  const opener = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : ['xdg-open', [url]];
  spawn(opener[0], opener[1], { stdio: 'ignore', detached: true }).on('error', () => console.log(`\n請用瀏覽器開啟：${url}`)).unref();
}

let stopping = false;
async function stop(signal) {
  if (stopping) { backend.killAllNow(); process.exit(1); }
  stopping = true;
  console.log(`\n${signal}：結束 ${backend.conversations.size} 個對話`);
  pages.close();
  await backend.close();
  process.exit(0);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop(signal));
process.on('exit', () => backend.killAllNow());
