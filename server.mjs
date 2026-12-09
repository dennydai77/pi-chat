// pi-chat backend: talk to the Pi coding agent from a web page.
//
//   node server.mjs [--config pi-chat.config.json]
//
// One Pi process (`pi --mode rpc`) per conversation. The page creates a conversation, reads
// its events as a stream and posts prompts; see README.md for the protocol.
//
// What this file guarantees, whatever the page does:
//   * it listens on 127.0.0.1 only;
//   * every request needs the random token made at startup (Authorization header, compared in
//     constant time) and an Origin from the configured list; the token is never read from a URL;
//   * the working directory, the Pi binary and the tool set come from the configuration
//     (or, per user, from the resolveProfile hook), never from a request;
//   * a conversation can only be reached by the user who created it;
//   * the tool set is enforced by Pi itself (`--tools`) and verified against what Pi reports;
//   * Pi processes end when the conversation is deleted, idle, abandoned, or the backend exits.
//
// No dependencies: Node 20+ and a `pi` binary.

import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspectImage } from './pi-chat.js';   // the same check the page runs before it sends an image

const HERE = dirname(fileURLToPath(import.meta.url));
const PROBE = join(HERE, 'probe-extension.ts');
const PROBE_MARK = '__pi_chat_probe__';
const TOOL_NAME = /^[A-Za-z0-9_*:.]+$/;

export const DEFAULTS = Object.freeze({
  piBin: 'pi',                       // command name or path of the Pi CLI
  cwd: '.',                          // working directory of every conversation
  host: '127.0.0.1',                 // not configurable: anything else is refused
  port: 8770,
  origins: ['http://127.0.0.1:5173', 'http://localhost:5173'],
  tools: ['read', 'grep', 'find', 'ls'],   // read-only by default; bash, edit, write must be listed
  approve: false,                    // true: `--approve` (trust the project's own skills and extensions for this run)
  mcp: false,                        // true: let Pi connect its MCP servers
  persistSessions: false,            // true: Pi saves the session as usual
  model: '',                         // optional `--model` pattern
  maxConversations: 3,
  idleMinutes: 15,                   // a conversation nobody talks to is ended after this
  disconnectGraceSeconds: 30,        // ...or this long after its last event stream closed
  maxBodyBytes: 64 * 1024,           // a request body; the text of a message and its text files count here
  maxImages: 4,                      // images per message (0: no images)
  maxImageBytes: 5 * 1024 * 1024,    // one image, decoded; a message with images may be this much larger
  maxFiles: 10,                      // text files per message (0: no files)
  // An image or a file can carry instructions for the model (prompt injection) that no check can
  // find. With a tool that can write or run commands, such instructions could act on this machine:
  attachmentsWithWriteTools: false,  // false: no attachments while any active tool is not read-only
  // When a conversation outgrows the model's window, a local runtime drops the oldest tokens without
  // saying so and the model answers from what is left. New messages are refused before that point:
  contextMinFreeTokens: 8000,        // ...once fewer than this many tokens of the window are free (0: off)
  contextLimit: 0,                   // ...or once this fraction (0-1) of the window is used (0: off)
  smallWindowTokens: 64000,          // below this the page reminds the user, once, that compaction must be set up for the model
  flagUnqueriedData: false,          // true: the page warns when an answer has numbers or rows but the turn made no tool call
  startupSeconds: 30,                // Pi must report its tools within this time
  eventBuffer: 400,                  // events kept per conversation for a reconnecting page
  pageUrl: '',                       // if set, the startup line prints this URL with #chat=<token>
  // Identity hooks (see README, "Identity"). Functions when the server is created from code;
  // from a config file, `hooks` names a module that exports them. All three are optional.
  hooks: '',                         // path of a module exporting authenticate / resolveProfile / audit
  authenticate: null,                // (request) => { userId, role, scopes, name? } | null
  resolveProfile: null,              // (identity) => { tools?, cwd?, env?, maxConversations?, approve?, model? }
  audit: null,                       // ({ time, userId, conversation, action, status }) => void
});

const IDENTITY_ID = /^[A-Za-z0-9._@:-]{1,128}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// what a profile may not set: the identity variables themselves, and the usual ways to hijack a process
const ENV_RESERVED = /^(PI_CHAT_.*|PATH|NODE_OPTIONS|LD_.*|DYLD_.*)$/;
export const LOCAL_USER = Object.freeze({ userId: 'local', role: 'owner', scopes: Object.freeze(['*']), name: '' });

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@*-]{0,199}$/;

/** A `--model` pattern such as "ollama/qwen3:4b" or "sonnet:high". Empty means Pi's own default. */
function checkModel(model) {
  if (typeof model !== 'string' || (model !== '' && !MODEL_NAME.test(model))) {
    throw new Error('model must be a model id or pattern (letters, digits and . _ : / @ * -), or empty for the default');
  }
}

function checkTools(tools) {
  if (!Array.isArray(tools) || !tools.length || !tools.every((t) => typeof t === 'string' && TOOL_NAME.test(t))) {
    throw new Error('tools must be a non-empty list of tool names (letters, digits, _ : . and * for patterns)');
  }
}

/** What authenticate() returned, checked and frozen. Throws on anything that is not a usable identity. */
export function checkIdentity(value) {
  if (!value || typeof value !== 'object') throw new Error('no identity');
  if (typeof value.userId !== 'string' || !IDENTITY_ID.test(value.userId)) throw new Error('userId must be 1-128 characters of letters, digits and . _ @ : -');
  const role = value.role === undefined ? '' : value.role;
  if (typeof role !== 'string' || role.length > 64 || /[^\x20-\x7e]/.test(role)) throw new Error('role must be a short plain string');
  const scopes = value.scopes === undefined ? [] : value.scopes;
  if (!Array.isArray(scopes) || scopes.length > 64 || !scopes.every((x) => typeof x === 'string' && x.length <= 64 && !/[^\x21-\x7e]/.test(x))) {
    throw new Error('scopes must be a list of short strings without spaces');
  }
  const name = value.name === undefined ? '' : value.name;
  if (typeof name !== 'string' || name.length > 80) throw new Error('name must be a string of at most 80 characters');
  return Object.freeze({ userId: value.userId, role, scopes: Object.freeze([...scopes]), name: name.replace(/[\x00-\x1f\x7f]/g, ' ') });
}

/** The settings of one conversation: the configuration, adjusted by resolveProfile() for this identity. */
export function checkProfile(config, value) {
  const given = value ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) throw new Error('resolveProfile must return an object');
  for (const key of Object.keys(given)) if (!['tools', 'cwd', 'env', 'maxConversations', 'approve', 'model'].includes(key)) throw new Error(`a profile cannot set ${key}`);
  const profile = { tools: given.tools ?? config.tools, cwd: given.cwd ?? config.cwd, env: {}, approve: given.approve ?? config.approve,
    maxConversations: given.maxConversations ?? config.maxConversations, model: given.model ?? config.model };
  checkTools(profile.tools);
  checkModel(profile.model);
  if (typeof profile.cwd !== 'string' || !profile.cwd.startsWith('/') || !existsSync(profile.cwd)) throw new Error('profile cwd must be an existing absolute path');
  if (typeof profile.approve !== 'boolean') throw new Error('profile approve must be true or false');
  if (!Number.isInteger(profile.maxConversations) || profile.maxConversations < 0) throw new Error('profile maxConversations must be a whole number');
  if (given.env !== undefined) {
    if (!given.env || typeof given.env !== 'object' || Array.isArray(given.env)) throw new Error('profile env must be an object');
    for (const [key, v] of Object.entries(given.env)) {
      if (!ENV_NAME.test(key) || ENV_RESERVED.test(key)) throw new Error(`a profile cannot set the environment variable ${key}`);
      if (typeof v !== 'string' || v.length > 4096 || v.includes('\0')) throw new Error(`environment variable ${key} must be a string`);
      profile.env[key] = v;
    }
  }
  return Object.freeze(profile);
}

/**
 * The environment of one Pi process. The identity variables are always set from the
 * authenticated identity, and any PI_CHAT_* inherited from the backend's own environment
 * is dropped first, so nothing outside authenticate() can decide who the user is.
 */
export function piEnv(identity, profile, conversationId, base = process.env) {
  const env = {};
  for (const [key, v] of Object.entries(base)) if (!key.startsWith('PI_CHAT_') && v !== undefined) env[key] = v;
  Object.assign(env, profile.env, {
    PI_CHAT_USER_ID: identity.userId,
    PI_CHAT_ROLE: identity.role,
    PI_CHAT_SCOPES: JSON.stringify(identity.scopes),
    PI_CHAT_USER_NAME: identity.name,
    PI_CHAT_CONVERSATION_ID: conversationId,
  });
  return env;
}

export function loadConfig(file, overrides = {}) {
  let fromFile = {};
  if (file) {
    fromFile = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof fromFile !== 'object' || fromFile === null || Array.isArray(fromFile)) throw new Error('config must be a JSON object');
  }
  const base = file ? dirname(resolve(file)) : process.cwd();
  const c = { ...DEFAULTS, ...fromFile, ...overrides };
  for (const key of Object.keys(c)) if (!(key in DEFAULTS)) throw new Error(`unknown setting: ${key}`);
  for (const hook of ['authenticate', 'resolveProfile', 'audit']) {
    if (c[hook] !== null && typeof c[hook] !== 'function') throw new Error(`${hook} must be a function (in a config file, use "hooks": "./module.mjs")`);
    if (hook in fromFile) throw new Error(`${hook} cannot be set in a JSON file; use "hooks": "./module.mjs"`);
  }
  if (typeof c.hooks !== 'string') throw new Error('hooks must be the path of a module');
  if (c.hooks) c.hooks = resolve(base, c.hooks);
  if (c.host !== '127.0.0.1') throw new Error('host must be 127.0.0.1');
  c.cwd = resolve(base, String(c.cwd));
  if (!existsSync(c.cwd)) throw new Error(`cwd does not exist: ${c.cwd}`);
  if (!Number.isInteger(c.port) || c.port < 0 || c.port > 65535) throw new Error('port must be 0-65535');
  if (!Array.isArray(c.origins) || !c.origins.every((o) => typeof o === 'string' && /^https?:\/\/[^/*\s]+$/.test(o))) {
    throw new Error('origins must be a list of exact origins like http://127.0.0.1:5173 (no wildcards, no path)');
  }
  checkTools(c.tools);
  checkModel(c.model);
  if (typeof c.contextLimit !== 'number' || !(c.contextLimit >= 0 && c.contextLimit <= 1)) throw new Error('contextLimit must be a number from 0 to 1');
  if (!Number.isInteger(c.contextMinFreeTokens) || c.contextMinFreeTokens < 0) throw new Error('contextMinFreeTokens must be a whole number, 0 or more');
  if (!Number.isInteger(c.smallWindowTokens) || c.smallWindowTokens < 0) throw new Error('smallWindowTokens must be a whole number, 0 or more');
  for (const key of ['maxConversations', 'idleMinutes', 'disconnectGraceSeconds', 'maxBodyBytes', 'startupSeconds', 'eventBuffer']) {
    if (typeof c[key] !== 'number' || !(c[key] > 0)) throw new Error(`${key} must be a positive number`);
  }
  for (const key of ['maxImages', 'maxImageBytes', 'maxFiles']) {
    if (!Number.isInteger(c[key]) || c[key] < 0) throw new Error(`${key} must be a whole number, 0 or more`);
  }
  if (typeof c.flagUnqueriedData !== 'boolean') throw new Error('flagUnqueriedData must be true or false');
  if (typeof c.attachmentsWithWriteTools !== 'boolean') throw new Error('attachmentsWithWriteTools must be true or false');
  if (typeof c.piBin !== 'string' || !c.piBin) throw new Error('piBin must be a command or a path');
  if (c.piBin.includes('/')) c.piBin = resolve(base, c.piBin);
  return Object.freeze(c);
}

/**
 * The number of used tokens at which new messages are refused, or null when both checks are off.
 * With a large window Pi compacts long before this (it starts when 16,384 tokens are left), so the
 * check only ever bites on small windows, where Pi's defaults compact too late.
 */
export function contextLimitAt(config, window) {
  const marks = [];
  if (config.contextMinFreeTokens > 0 && window > config.contextMinFreeTokens) marks.push(window - config.contextMinFreeTokens);
  if (config.contextLimit > 0) marks.push(Math.floor(window * config.contextLimit));
  return marks.length ? Math.min(...marks) : null;
}

/** Does a tool name match one of the configured names or patterns ("demo_*")? */
export function toolAllowed(name, allowed) {
  return allowed.some((pattern) => {
    if (!pattern.includes('*')) return pattern === name;
    const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return re.test(name);
  });
}

/** `config` supplies the server-wide switches, `profile` (default: the config itself) what this conversation may do. */
export function piArgs(config, profile = config) {
  const args = ['--mode', 'rpc', '--tools', profile.tools.join(','), profile.approve ? '--approve' : '--no-approve', '-e', PROBE];
  if (!config.persistSessions) args.push('--no-session');
  if (!config.mcp) args.push('--no-mcp');
  if (profile.model) args.push('--model', profile.model);
  return args;
}

/**
 * Text that is really a tool call the model failed to format: small local models sometimes
 * write the call out as prose (`{"name": "x", "arguments": {...}}`, `</tool_call>`) instead of
 * making it. Shown to a person it is noise; nothing was queried.
 */
export function looksLikeToolCallText(text, toolNames = []) {
  const t = String(text ?? '');
  if (!t.trim()) return false;
  if (/<\/?\s*(tool_call|function_call|tool_use|function)\b[^>]*>|<\|\s*(tool_call|python_tag|function)\b/i.test(t)) return true;
  if (/\[TOOL_CALLS?\]|<function=|✿FUNCTION✿/i.test(t)) return true;
  // a JSON object naming a tool with arguments, making up most of a short reply
  const m = t.match(/\{\s*"(?:name|tool|function)"\s*:\s*"([\w.:-]+)"\s*,\s*"(?:arguments|parameters|args|input)"\s*:\s*[{[]/);
  if (m && (toolNames.length === 0 || toolNames.includes(m[1])) && t.replace(/\s+/g, '').length < 600) return true;
  return false;
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text);

function resultText(result) {
  if (!result || !Array.isArray(result.content)) return '';
  return result.content.map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : part?.type === 'image' ? '[image]' : '')).join('');
}

// ---- attachments ----

/** The image types Pi passes to a model, each with the bytes its files start with. */
const IMAGE_TYPES = {
  'image/png': (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47,
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': (b) => b.length > 6 && b.toString('latin1', 0, 4) === 'GIF8',
  'image/webp': (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** A file name fit to show and to quote to the model: one line, no control characters, short. */
function cleanName(name, fallback) {
  const text = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim().slice(0, 200) : '';
  return text || fallback;
}

const reject400 = (message, code) => Object.assign(new Error(message), { status: 400, ...(code ? { code } : {}) });

/**
 * The images of a prompt request, checked: a known type whose bytes match it, within the size
 * and count limits. Returns Pi's ImageContent records and what the chat may show about them.
 */
export function checkImages(value, config) {
  if (value === undefined) return { images: [], shown: [] };
  if (!Array.isArray(value)) throw reject400('images must be a list');
  if (value.length > config.maxImages) throw reject400(config.maxImages ? `at most ${config.maxImages} images per message` : 'images are not accepted here', 'too_many_images');
  const images = [];
  const shown = [];
  value.forEach((item, i) => {
    if (!item || typeof item !== 'object') throw reject400('each image must be an object');
    const { mimeType, data } = item;
    if (!(mimeType in IMAGE_TYPES)) throw reject400('images must be PNG, JPEG, GIF or WebP', 'image_type');
    if (typeof data !== 'string' || !data || data.length % 4 !== 0 || !BASE64.test(data)) throw reject400('image data must be base64');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > config.maxImageBytes) throw Object.assign(new Error(`an image may be at most ${config.maxImageBytes} bytes`), { status: 413, code: 'image_too_large' });
    if (!IMAGE_TYPES[mimeType](bytes)) throw reject400(`image ${i + 1} is not a ${mimeType} file`, 'image_type');
    const hidden = inspectImage(bytes, mimeType);
    if (hidden) throw reject400(`image ${i + 1}: ${hidden}`, 'image_hidden_data');
    images.push({ type: 'image', data, mimeType });
    shown.push({ kind: 'image', name: cleanName(item.name, `image-${i + 1}`), mimeType, bytes: bytes.length });
  });
  return { images, shown };
}

/** The text files of a prompt request: names and UTF-8 text, quoted into the message for Pi. */
export function checkFiles(value, config) {
  if (value === undefined) return { files: [], shown: [] };
  if (!Array.isArray(value)) throw reject400('files must be a list');
  if (value.length > config.maxFiles) throw reject400(config.maxFiles ? `at most ${config.maxFiles} files per message` : 'files are not accepted here', 'too_many_files');
  const files = value.map((item, i) => {
    if (!item || typeof item !== 'object' || typeof item.text !== 'string') throw reject400('each file must have its text');
    if (item.text.includes('\0')) throw reject400('files must be text', 'file_type');
    return { name: cleanName(item.name, `file-${i + 1}`), text: item.text };
  });
  return { files, shown: files.map((f) => ({ kind: 'file', name: f.name, bytes: Buffer.byteLength(f.text) })) };
}

/** What Pi gets: the message, then each file between lines that name it. */
export function withFiles(message, files) {
  if (!files.length) return message;
  const quoted = files.map((f) => `<<< 附件：${f.name} >>>\n${f.text.replace(/\n?$/, '\n')}<<< 附件結束：${f.name} >>>`);
  return [message, ...quoted].filter(Boolean).join('\n\n');
}

class Conversation {
  constructor(server, id, identity, profile) {
    this.server = server;
    this.id = id;
    this.config = server.config;
    this.owner = identity.userId;  // the only user who can reach this conversation
    this.identity = identity;
    this.profile = profile;        // tools, cwd, env for this user
    this.events = [];            // { seq, event }
    this.seq = 0;
    this.streams = new Set();
    this.state = 'starting';     // starting | idle | running | closed
    this.tools = null;           // what Pi reported
    this.pending = new Map();    // rpc id -> { resolve, reject }
    this.nextRpc = 1;
    this.buffer = '';
    this.closed = false;
    this.lastUsed = Date.now();
    this.graceTimer = null;
    this.context = null;         // { tokens, window, percent } as Pi last reported it
    this.turnText = '';          // what the model has said in the current run
    this.turnTools = 0;          // tool calls in the current run
    this.lastPrompt = '';
    this.images = null;          // does the model take images? true / false / null (not known)
    this.ready = new Promise((ok, fail) => { this._ready = ok; this._fail = fail; });
    this.ready.catch(() => {});
    this.exited = new Promise((done) => { this._exited = done; });

    this.child = spawn(this.config.piBin, piArgs(this.config, profile), {
      cwd: profile.cwd,
      env: piEnv(identity, profile, id),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,            // its own process group, so the tools it starts can be ended with it
    });
    this.child.on('error', (error) => this.fail(`cannot start Pi: ${error.message}`));
    this.child.on('exit', (code, signal) => {
      this.exitedAlready = true;
      this._exited();
      if (!this.closed) this.fail(`Pi exited (${signal ?? `code ${code}`})${this.stderrTail ? `: ${this.stderrTail}` : ''}`);
    });
    this.stderrTail = '';
    this.child.stderr.on('data', (chunk) => { this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-600).trim(); });
    this.child.stdout.on('data', (chunk) => this.onData(chunk));
    this.child.stdin.on('error', () => {});
    this.startTimer = setTimeout(() => this.fail('Pi did not report its tools in time'), this.config.startupSeconds * 1000);
    this.resetGrace();           // nobody is listening yet
  }

  // ---- Pi -> us ----

  onData(chunk) {
    // records end with LF only; U+2028/2029 inside JSON strings are not record boundaries
    this.buffer += chunk.toString('utf8');
    let at;
    while ((at = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, at).replace(/\r$/, '');
      this.buffer = this.buffer.slice(at + 1);
      if (!line) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      try { this.onRecord(record); } catch (error) { this.emit({ type: 'error', text: `internal error: ${error.message}` }); }
    }
    if (this.buffer.length > 32 * 1024 * 1024) this.fail('Pi sent an oversized record');
  }

  onRecord(r) {
    switch (r.type) {
      case 'response': {
        const waiting = this.pending.get(r.id);
        if (waiting) {
          this.pending.delete(r.id);
          if (r.success) waiting.resolve(r.data ?? {});
          else waiting.reject(new Error(r.error || 'Pi rejected the command'));
        }
        return;
      }
      case 'extension_ui_request': return this.onUi(r);
      case 'agent_start':
        this.state = 'running';
        this.turnText = '';
        this.turnTools = 0;
        return this.emit({ type: 'status', state: 'running' });
      case 'agent_settled': {
        this.state = 'idle';
        // one line about the turn as a whole: how many queries stood behind the answer
        const malformed = this.turnTools === 0 && looksLikeToolCallText(this.turnText, (this.tools ?? []).map((t) => t.name));
        if (malformed) this.emit({ type: 'malformed_tool_call', text: clip(this.turnText, 400), retry: this.lastPrompt });
        if (this.turnText || this.turnTools) this.emit({ type: 'turn', toolCalls: this.turnTools, malformed });
        this.emit({ type: 'status', state: 'idle' });
        return this.refreshContext();
      }
      case 'compaction_start':
        return this.emit({ type: 'compaction', phase: 'start', reason: String(r.reason ?? '') });
      case 'compaction_end': {
        const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
        this.emit({ type: 'compaction', phase: 'end', reason: String(r.reason ?? ''), aborted: r.aborted === true,
          tokensBefore: n(r.result?.tokensBefore), tokensAfter: n(r.result?.estimatedTokensAfter),
          error: r.errorMessage ? clip(String(r.errorMessage), 300) : null });
        return this.refreshContext();
      }
      case 'message_update': {
        const e = r.assistantMessageEvent ?? {};
        if (e.type === 'text_delta' && typeof e.delta === 'string') { this.turnText += e.delta; return this.emit({ type: 'text', delta: e.delta }); }
        if (e.type === 'text_end') return this.emit({ type: 'text_end' });
        if (e.type === 'thinking_start') return this.emit({ type: 'status', state: 'thinking' });
        return;
      }
      case 'message_end': {
        const m = r.message ?? {};
        if (m.role === 'assistant' && m.usage && typeof m.usage === 'object') {
          const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
          const model = [m.provider, m.model].filter((x) => typeof x === 'string' && x).join('/').slice(0, 200);
          this.emit({ type: 'usage', input: n(m.usage.input), output: n(m.usage.output), cacheRead: n(m.usage.cacheRead), cost: n(m.usage.cost?.total), model });
        }
        if (m.role === 'assistant' && (m.stopReason === 'error' || m.stopReason === 'aborted')) {
          return this.emit(m.stopReason === 'aborted' ? { type: 'aborted' } : { type: 'error', text: String(m.errorMessage || 'the model returned an error') });
        }
        return;
      }
      case 'tool_execution_start':
        this.turnTools += 1;
        return this.emit({ type: 'tool_start', id: String(r.toolCallId), name: String(r.toolName), args: clip(JSON.stringify(r.args ?? {}, null, 1) ?? '', 4000) });
      case 'tool_execution_end': {
        const full = resultText(r.result);
        // `chars` is the size of the whole result: what reaches the page is cut, what reached the model was not
        return this.emit({ type: 'tool_end', id: String(r.toolCallId), name: String(r.toolName), isError: r.isError === true,
          text: clip(full, 8000), chars: full.length, ms: typeof r.durationMs === 'number' ? Math.round(r.durationMs) : null });
      }
      default:
    }
  }

  onUi(r) {
    if (r.method === 'notify' && typeof r.message === 'string' && r.message.startsWith(PROBE_MARK)) return this.onProbe(r.message.slice(PROBE_MARK.length));
    if (r.method === 'notify') return this.emit({ type: 'notice', level: ['warning', 'error'].includes(r.notifyType) ? r.notifyType : 'info', text: clip(String(r.message ?? ''), 2000) });
    if (['select', 'confirm', 'input', 'editor'].includes(r.method)) {
      // dialogs are not supported yet: answer "cancelled" at once, and say so in the chat
      this.write({ type: 'extension_ui_response', id: r.id, cancelled: true });
      return this.emit({ type: 'notice', level: 'warning', text: `extension 要求輸入，已自動取消：${clip(String(r.title ?? r.method), 200)}` });
    }
    // setStatus, setWidget, setTitle, set_editor_text: nothing to show
  }

  /** Pi's own report of its active tools. Anything outside the allowlist ends the conversation. */
  onProbe(json) {
    let report;
    try { report = JSON.parse(json); } catch { return this.fail('unreadable tool report from Pi'); }
    const active = Array.isArray(report.active) ? report.active.filter((t) => typeof t === 'string') : null;
    if (!active) return this.fail('unreadable tool report from Pi');
    const extra = active.filter((name) => !toolAllowed(name, this.profile.tools));
    if (extra.length) return this.fail(`Pi has tools that are not allowed here: ${extra.join(', ')}`);
    const readOnly = new Set(Array.isArray(report.readOnly) ? report.readOnly : []);
    const tools = active.sort().map((name) => ({ name, readOnly: readOnly.has(name) || ['read', 'grep', 'find', 'ls'].includes(name) }));
    const first = this.tools === null;
    this.tools = tools;
    if (first) {
      clearTimeout(this.startTimer);
      // what the model takes as input decides whether images can be sent; unknown is left to Pi
      this.rpc({ type: 'get_state' }, 5000).then((state) => {
        const input = state?.model?.input;
        if (Array.isArray(input)) this.images = input.includes('image');
      }).catch(() => {}).finally(() => {
        if (this.closed) return;
        this.state = 'idle';
        this.emit({ type: 'ready', tools, cwd: this.profile.cwd, options: { flagUnqueriedData: this.config.flagUnqueriedData }, attachments: this.attachments });
        this._ready();
      });
    }
  }

  /**
   * Ask Pi how full the context window is, and tell the page. `tokens` is null right after a
   * compaction, until the next answer reports real usage.
   */
  refreshContext() {
    if (this.closed) return;
    this.rpc({ type: 'get_session_stats' }, 5000).then((stats) => {
      const u = stats?.contextUsage;
      if (!u || typeof u.contextWindow !== 'number' || !(u.contextWindow > 0)) return;
      const tokens = typeof u.tokens === 'number' ? u.tokens : null;
      this.context = { tokens, window: u.contextWindow, percent: tokens === null ? null : Math.round((tokens / u.contextWindow) * 1000) / 10,
        limitAt: contextLimitAt(this.config, u.contextWindow), small: u.contextWindow < this.config.smallWindowTokens };
      this.emit({ type: 'context', ...this.context });
    }).catch(() => {});
  }

  /** True when the conversation has used so much of its window that another turn is not safe. */
  get full() {
    const c = this.context;
    return c !== null && c.tokens !== null && c.limitAt !== null && c.tokens >= c.limitAt;
  }

  // ---- us -> Pi ----

  write(record) {
    if (this.closed || !this.child.stdin.writable) return false;
    this.child.stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  }

  rpc(command, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const id = `c${this.nextRpc++}`;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Pi did not answer')); }, timeoutMs);
      this.pending.set(id, {
        resolve: (data) => { clearTimeout(timer); resolve(data); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      if (!this.write({ ...command, id })) { this.pending.delete(id); clearTimeout(timer); reject(new Error('conversation is closed')); }
    });
  }

  /** What the page may attach to a message in this conversation. */
  get attachments() {
    const blockedBy = this.attachmentsBlockedBy;
    if (blockedBy.length) return { images: 0, imageBytes: 0, imagesKnown: this.images !== null, files: 0, textBytes: 0, blockedBy };
    return { images: this.images === false ? 0 : this.config.maxImages, imageBytes: this.config.maxImageBytes, imagesKnown: this.images !== null,
      files: this.config.maxFiles, textBytes: this.config.maxBodyBytes };
  }

  /** The active tools that are not read-only, when they turn attachments off (see attachmentsWithWriteTools). */
  get attachmentsBlockedBy() {
    if (this.config.attachmentsWithWriteTools || !this.tools) return [];
    return this.tools.filter((t) => !t.readOnly).map((t) => t.name);
  }

  async prompt(message, { images = [], files = [], shown = [] } = {}) {
    await this.ready;
    this.lastUsed = Date.now();
    if ((images.length || files.length) && message.startsWith('/')) throw reject400('a /command cannot have attachments');
    const blockedBy = this.attachmentsBlockedBy;
    if ((images.length || files.length) && blockedBy.length) {
      throw Object.assign(new Error(`attachments are off while these tools are active: ${blockedBy.join(', ')} (attachmentsWithWriteTools)`), { status: 400, code: 'attachments_blocked' });
    }
    if (images.length && this.images === false) {
      throw Object.assign(new Error('this model does not take images'), { status: 400, code: 'images_unsupported' });
    }
    // A model that is fed more than its window holds does not fail: the runtime drops the oldest
    // tokens and the model answers from what is left, confidently and wrongly. Refuse before that.
    if (this.full && !message.startsWith('/')) {
      const error = new Error(`context is ${this.context.percent}% full (${this.context.tokens} of ${this.context.window} tokens, limit ${this.context.limitAt}): start a new conversation`);
      error.code = 'context_full';
      this.emit({ type: 'context_full', ...this.context });
      throw error;
    }
    this.emit({ type: 'user', text: message, ...(shown.length ? { attachments: shown } : {}) });   // names and sizes only, never the data
    if (!message.startsWith('/')) this.lastPrompt = message;
    const command = { type: 'prompt', message: withFiles(message, files) || (images.length ? '（請看附上的圖片）' : '') };
    if (images.length) command.images = images;
    // while a run is going, an ordinary message is queued to steer it; /commands run at once
    if (this.state === 'running' && !message.startsWith('/')) command.streamingBehavior = 'steer';
    const data = await this.rpc(command);
    if (data.disposition === 'handled') this.emit({ type: 'handled' });
    return { disposition: data.disposition ?? 'started' };
  }

  async abort() {
    await this.ready;
    this.lastUsed = Date.now();
    await this.rpc({ type: 'abort' }, 30000);
    return {};
  }

  // ---- event streams ----

  emit(event) {
    if (this.closed && event.type !== 'closed') return;
    const entry = { seq: ++this.seq, event };
    this.events.push(entry);
    if (this.events.length > this.config.eventBuffer) this.events.shift();
    const frame = `id: ${entry.seq}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const res of this.streams) res.write(frame);
  }

  attach(res, after) {
    clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this.lastUsed = Date.now();
    for (const entry of this.events) if (entry.seq > after) res.write(`id: ${entry.seq}\ndata: ${JSON.stringify(entry.event)}\n\n`);
    if (this.closed) return res.end();
    this.streams.add(res);
    res.on('close', () => {
      this.streams.delete(res);
      if (!this.streams.size) this.resetGrace();
    });
  }

  resetGrace() {
    clearTimeout(this.graceTimer);
    if (this.closed) return;
    this.graceTimer = setTimeout(() => this.close('no page is connected'), this.config.disconnectGraceSeconds * 1000);
    this.graceTimer.unref?.();
  }

  // ---- ending ----

  fail(reason) {
    if (this.closed) return;
    this._fail(new Error(reason));
    this.emit({ type: 'error', text: reason });
    this.close(reason);
  }

  /** End the Pi process and everything it started. Resolves when it is gone. */
  close(reason = 'closed') {
    if (!this.closed) {
      this.closed = true;
      this.state = 'closed';
      clearTimeout(this.startTimer);
      clearTimeout(this.graceTimer);
      this._fail(new Error(reason));
      for (const waiting of this.pending.values()) waiting.reject(new Error(reason));
      this.pending.clear();
      this.emit({ type: 'closed', reason });
      for (const res of this.streams) res.end();
      this.streams.clear();
      this.server.conversations.delete(this.id);
      if (this.child.pid) this.server.groups.add(this.child.pid);
      try { this.child.stdin.end(); } catch { /* already gone */ }          // asks Pi for an orderly shutdown
      const timers = [
        setTimeout(() => this.signal('SIGTERM'), 1500),
        setTimeout(() => this.signal('SIGKILL'), 5000),
      ];
      // Pi leaving is not the end of it: a tool may have started something that is still
      // running (a server from bash, say). Its process group outlives Pi, so end the group too.
      this.gone = this.exited.then(() => {
        for (const t of timers) clearTimeout(t);
        return this.endGroup();
      });
    }
    return this.gone;
  }

  /** Signal Pi's whole process group. Returns false when nothing is left in it. */
  signal(name) {
    if (!this.child.pid) return false;
    try { process.kill(-this.child.pid, name); return true; } catch { return false; }
  }

  /** After Pi has exited: TERM whatever remains in its group, then KILL what ignores that. */
  async endGroup() {
    const pid = this.child.pid;
    if (!pid) return;
    if (this.signal('SIGTERM')) {
      for (let i = 0; i < 20 && this.signal(0); i++) await new Promise((r) => setTimeout(r, 50));
      if (this.signal(0)) {
        this.signal('SIGKILL');
        for (let i = 0; i < 20 && this.signal(0); i++) await new Promise((r) => setTimeout(r, 50));
      }
    }
    if (!this.signal(0)) this.server.groups.delete(pid);
  }
}

/** For a config file with `"hooks": "./module.mjs"`: import it and return its hook functions. */
export async function loadHooks(file) {
  const module = await import(pathToFileURL(file).href);
  const hooks = {};
  for (const name of ['authenticate', 'resolveProfile', 'audit']) {
    if (module[name] !== undefined) {
      if (typeof module[name] !== 'function') throw new Error(`${file}: ${name} must be a function`);
      hooks[name] = module[name];
    }
  }
  return hooks;
}

export function createServer(overrides = {}, configFile = null) {
  const config = loadConfig(configFile, overrides);
  if (config.hooks && !config.authenticate && !config.resolveProfile && !config.audit) {
    throw new Error('this configuration names a hooks module: load it with loadHooks() and pass the functions, or start the server from the command line');
  }
  const token = randomBytes(32).toString('base64url');
  const tokenDigest = createHash('sha256').update(token).digest();
  const conversations = new Map();
  const groups = new Set();     // process groups of conversations that are ending but may not be empty yet
  const api = { config, token, conversations, groups, port: config.port };

  const bearer = (req) => {
    const header = req.headers.authorization;
    return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : null;
  };

  /** Who is asking? Without an authenticate hook: whoever holds the startup token, as one local user. */
  async function identify(req, path) {
    const sent = bearer(req);
    if (!config.authenticate) {
      if (sent === null) return null;
      // hashing first makes both buffers the same length, whatever was sent
      return timingSafeEqual(createHash('sha256').update(sent).digest(), tokenDigest) ? LOCAL_USER : null;
    }
    try {
      const answer = await config.authenticate({ token: sent, headers: { ...req.headers }, method: req.method, path, origin: req.headers.origin });
      return answer ? checkIdentity(answer) : null;
    } catch {
      return null;                                  // a hook that throws has not let anyone in
    }
  }

  async function profileFor(identity) {
    return checkProfile(config, config.resolveProfile ? await config.resolveProfile(identity) : null);
  }

  function record(entry) {
    if (!config.audit) return;
    try {
      Promise.resolve(config.audit(entry)).catch(() => {});
    } catch {
      // an audit log that fails must not fail the request
    }
  }

  const cors = (origin) => ({
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
  });

  function send(res, status, body, origin) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(origin ? cors(origin) : {}) });
    res.end(text);
  }

  function readBody(req, limit = config.maxBodyBytes) {
    return new Promise((resolveBody, reject) => {
      const declared = Number(req.headers['content-length'] ?? 0);
      if (declared > limit) return reject(Object.assign(new Error('request body too large'), { status: 413 }));
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
          reject(Object.assign(new Error('request body too large'), { status: 413 }));
          req.destroy();
        } else chunks.push(chunk);
      });
      req.on('end', () => {
        if (!size) return resolveBody({});
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not an object');
          resolveBody(value);
        } catch {
          reject(Object.assign(new Error('body must be a JSON object'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  async function handle(req, res) {
    // one audit line per request, written when the response is done
    const trail = { time: new Date().toISOString(), userId: null, conversation: null, action: `${req.method} ?`, status: 0 };
    res.on('finish', () => record({ ...trail, status: res.statusCode }));
    res.on('close', () => { if (!res.writableFinished && trail.action === 'events') record({ ...trail, action: 'events closed', status: res.statusCode }); });
    const origin = req.headers.origin;
    const originOk = typeof origin === 'string' && config.origins.includes(origin);
    // the Host header must be ours too: a page on another name that resolves to 127.0.0.1 is refused
    const host = String(req.headers.host ?? '');
    const hostOk = host === `127.0.0.1:${api.port}` || host === `localhost:${api.port}`;
    if (!originOk || !hostOk) { trail.action = 'refused origin'; return send(res, 403, { error: 'origin not allowed' }); }

    if (req.method === 'OPTIONS') {                       // CORS preflight: no token on these
      res.writeHead(204, { ...cors(origin), 'Access-Control-Allow-Methods': 'GET, POST, DELETE',
        'Access-Control-Allow-Headers': 'authorization, content-type, last-event-id', 'Access-Control-Max-Age': '600' });
      return res.end();
    }
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.search) return send(res, 400, { error: 'query strings are not accepted' }, origin);   // nothing, and certainly no token, travels in a URL
    const parts = url.pathname.split('/').filter(Boolean);
    const route = `${req.method} ${parts[0] ?? ''}${parts.length > 1 ? '/:id' : ''}${parts[2] ? `/${parts[2]}` : ''}`;
    trail.action = { 'GET info': 'info', 'POST conversations': 'create', 'GET conversations/:id/events': 'events', 'POST conversations/:id/prompt': 'prompt',
      'POST conversations/:id/abort': 'abort', 'DELETE conversations/:id': 'delete' }[route] ?? 'unknown';

    const identity = await identify(req, url.pathname);
    if (!identity) return send(res, 401, { error: 'missing or wrong token' }, origin);
    trail.userId = identity.userId;
    if (parts.length > 3) return send(res, 404, { error: 'not found' }, origin);
    const who = { id: identity.userId, name: identity.name, role: identity.role };
    const mine = () => [...conversations.values()].filter((c) => c.owner === identity.userId).length;

    if (route === 'GET info') {
      const profile = await profileFor(identity);
      return send(res, 200, { user: who, cwd: profile.cwd, tools: profile.tools, model: profile.model, approve: profile.approve, maxConversations: profile.maxConversations,
        idleMinutes: config.idleMinutes, conversations: mine() }, origin);
    }
    if (route === 'POST conversations') {
      // what this user may do is decided here, on the server, from the identity alone; the request body is not read
      const profile = await profileFor(identity);
      if (conversations.size >= config.maxConversations) return send(res, 429, { error: `at most ${config.maxConversations} conversations at a time` }, origin);
      if (mine() >= profile.maxConversations) return send(res, 429, { error: `at most ${profile.maxConversations} conversations at a time for this user` }, origin);
      const id = randomBytes(12).toString('base64url');
      trail.conversation = id;
      const conversation = new Conversation(api, id, identity, profile);
      conversations.set(id, conversation);
      try {
        await conversation.ready;
      } catch (error) {
        return send(res, 502, { error: error.message }, origin);
      }
      return send(res, 201, { id, tools: conversation.tools, cwd: profile.cwd, user: who, options: { flagUnqueriedData: config.flagUnqueriedData },
        attachments: conversation.attachments }, origin);
    }

    // someone else's conversation looks exactly like one that does not exist
    const found = parts[0] === 'conversations' ? conversations.get(parts[1]) : undefined;
    const conversation = found && found.owner === identity.userId ? found : undefined;
    if (found && !conversation) trail.action = `${trail.action} (not the owner)`;
    if (!conversation) return send(res, 404, { error: 'not found' }, origin);
    trail.conversation = conversation.id;

    if (route === 'GET conversations/:id/events') {
      const after = Number(req.headers['last-event-id'] ?? 0) || 0;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', ...cors(origin) });
      res.write(': connected\n\n');
      conversation.attach(res, after);
      return;
    }
    if (route === 'POST conversations/:id/prompt') {
      // images are base64 in the body: it may be larger by that much, the rest still counts against maxBodyBytes
      const body = await readBody(req, config.maxBodyBytes + config.maxImages * (Math.ceil(config.maxImageBytes / 3) * 4 + 1024));
      let attached;
      try {
        const images = checkImages(body.images, config);
        const files = checkFiles(body.files, config);
        if (typeof body.message !== 'string') throw reject400('message must be a string');
        if (!body.message.trim() && !images.images.length && !files.files.length) throw reject400('message must be a non-empty string');
        const textBytes = Buffer.byteLength(body.message) + files.files.reduce((n, f) => n + Buffer.byteLength(f.text), 0);
        if (textBytes > config.maxBodyBytes) throw Object.assign(new Error(`the message and its files may be at most ${config.maxBodyBytes} bytes of text`), { status: 413, code: 'text_too_large' });
        attached = { images: images.images, files: files.files, shown: [...images.shown, ...files.shown] };
      } catch (error) {
        return send(res, error.status ?? 400, { error: error.message, ...(error.code ? { code: error.code } : {}) }, origin);
      }
      try {
        return send(res, 200, await conversation.prompt(body.message.trim() ? body.message : '', attached), origin);
      } catch (error) {
        return send(res, error.status ?? 409, { error: error.message, ...(error.code ? { code: error.code } : {}) }, origin);
      }
    }
    if (route === 'POST conversations/:id/abort') {
      try {
        return send(res, 200, await conversation.abort(), origin);
      } catch (error) {
        return send(res, 409, { error: error.message }, origin);
      }
    }
    if (route === 'DELETE conversations/:id') {
      await conversation.close('ended by the page');
      return send(res, 200, {}, origin);
    }
    return send(res, 404, { error: 'not found' }, origin);
  }

  const http = createHttpServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.end();
      const origin = typeof req.headers.origin === 'string' && config.origins.includes(req.headers.origin) ? req.headers.origin : null;
      send(res, error.status ?? 500, { error: error.status ? error.message : 'internal error' }, origin);
    });
  });
  http.requestTimeout = 0;      // event streams stay open
  http.headersTimeout = 10000;

  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const c of conversations.values()) {
      for (const res of c.streams) res.write(': ping\n\n');
      if (now - c.lastUsed > config.idleMinutes * 60000 && c.state !== 'running') c.close(`idle for ${config.idleMinutes} minutes`);
    }
  }, Math.min(15000, Math.max(100, config.idleMinutes * 60000 / 2)));
  heartbeat.unref();

  api.listen = () => new Promise((ok, fail) => {
    http.once('error', fail);
    http.listen(config.port, '127.0.0.1', () => {
      api.port = http.address().port;
      api.url = `http://127.0.0.1:${api.port}`;
      ok(api);
    });
  });

  /** End every Pi process, then stop listening. */
  api.close = async () => {
    clearInterval(heartbeat);
    await Promise.all([...conversations.values()].map((c) => c.close('the backend is shutting down')));
    http.closeAllConnections?.();
    await new Promise((done) => http.close(() => done()));
  };

  /** Last resort for a process that is exiting right now: no waiting, just end the groups. */
  api.killAllNow = () => {
    for (const c of conversations.values()) c.signal('SIGKILL');
    for (const pid of groups) { try { process.kill(-pid, 'SIGKILL'); } catch { /* empty */ } }
  };

  return api;
}

// ---- command line ----

async function main() {
  const at = process.argv.indexOf('--config');
  const file = at >= 0 ? process.argv[at + 1] : process.env.PI_CHAT_CONFIG || null;
  let server;
  try {
    const named = loadConfig(file).hooks;
    server = createServer(named ? await loadHooks(named) : {}, file);
    await server.listen();
  } catch (error) {
    console.error(`pi-chat: ${error.message}`);
    process.exit(1);
  }
  const { config } = server;
  console.log(`pi-chat listening on ${server.url} (127.0.0.1 only)`);
  console.log(`  cwd    ${config.cwd}`);
  console.log(`  tools  ${config.tools.join(', ')}`);
  console.log(`  origins ${config.origins.join(', ')}`);
  // the token goes after "#": browsers never send that part to any server
  if (config.authenticate) console.log('  auth   authenticate hook (the startup token is not used)');
  else if (config.pageUrl) console.log(`  open   ${config.pageUrl}#chat=${server.token}`);
  else console.log(`  token  ${server.token}`);

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) { server.killAllNow(); process.exit(1); }   // a second signal: stop waiting
    stopping = true;
    console.log(`\npi-chat: ${signal}, ending ${server.conversations.size} conversation(s)`);
    await server.close();
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop(signal));
  process.on('exit', () => server.killAllNow());
  process.on('uncaughtException', (error) => { console.error(error); server.killAllNow(); process.exit(1); });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
