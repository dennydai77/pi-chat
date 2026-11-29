// node --test test/*.test.mjs
//
// The identity hooks: who a request belongs to, what that user's conversations may do,
// and that one user can never reach another user's conversation.

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkIdentity, checkProfile, createServer, loadConfig, loadHooks, piEnv, LOCAL_USER } from '../server.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE = join(HERE, 'fake-pi.mjs');
const ORIGIN = 'http://127.0.0.1:5173';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const real = (p) => p.replace(/^\/private/, '');

const USERS = {
  'token-alice': { userId: 'alice', role: 'editor', scopes: ['docs:read', 'docs:write'], name: 'Alice' },
  'token-bob': { userId: 'bob', role: 'viewer', scopes: ['docs:read'], name: 'Bob <b>' },
};

const servers = [];
after(async () => { for (const s of servers) await s.close().catch(() => {}); });

async function start(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-chat-id-'));
  mkdirSync(join(dir, 'alice-area'));
  const log = join(dir, 'fake.log');
  writeFileSync(log, '');
  Object.assign(process.env, { FAKE_PI_LOG: log, FAKE_PI_MODE: '', FAKE_PI_ACTIVE: '' });
  const audit = [];
  const server = createServer({
    piBin: FAKE, cwd: dir, port: 0, startupSeconds: 5, maxConversations: 6,
    authenticate: ({ token }) => USERS[token] ?? null,
    resolveProfile: (identity) => (identity.userId === 'alice'
      ? { tools: ['read', 'grep', 'bash'], cwd: join(dir, 'alice-area'), env: { TEAM_SPACE: 'alpha' }, maxConversations: 2 }
      : { maxConversations: 1 }),
    audit: (entry) => audit.push(entry),
    ...overrides,
  });
  await server.listen();
  servers.push(server);
  const entries = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { server, dir, entries, audit };
}

function call(server, method, path, token, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port: server.port, method, path, headers: { Origin: ORIGIN, ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...extraHeaders } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, text }); });
    });
    req.on('error', reject);
    req.end(data ?? undefined);
  });
}

/** Open the event stream and report the status plus whatever arrives in the first moments. */
function peek(server, id, token, ms = 300) {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port: server.port, path: `/conversations/${id}/events`, headers: { Origin: ORIGIN, Authorization: `Bearer ${token}` } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      setTimeout(() => { req.destroy(); resolve({ status: res.statusCode, text }); }, ms);
    });
    req.end();
  });
}

/** Keep an event stream open and collect what arrives, until close(). */
function follow(server, id, token) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = request({ host: '127.0.0.1', port: server.port, path: `/conversations/${id}/events`, headers: { Origin: ORIGIN, Authorization: `Bearer ${token}` } }, (res) => {
      if (res.statusCode !== 200) { req.destroy(); return reject(new Error(`status ${res.statusCode}`)); }
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let at;
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const line = buffer.slice(0, at).split('\n').find((l) => l.startsWith('data: '));
          buffer = buffer.slice(at + 2);
          if (line) events.push(JSON.parse(line.slice(6)));
        }
      });
      res.on('error', () => {});
      const until = async (done, ms = 5000) => {
        const end = Date.now() + ms;
        while (!done()) {
          if (Date.now() > end) throw new Error(`timed out; saw ${JSON.stringify(events.map((e) => e.type))}`);
          await sleep(10);
        }
      };
      resolve({ events, until, close: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}

// ---- no hooks: unchanged ----

test('without hooks there is one local user and the startup token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-chat-id-'));
  Object.assign(process.env, { FAKE_PI_LOG: join(dir, 'log'), FAKE_PI_MODE: '', FAKE_PI_ACTIVE: '', PI_CHAT_USER_ID: 'spoofed-by-the-environment' });
  const server = createServer({ piBin: FAKE, cwd: dir, port: 0 });
  await server.listen();
  servers.push(server);
  const info = await call(server, 'GET', '/info', server.token);
  assert.deepEqual(info.json.user, { id: 'local', name: '', role: 'owner' });
  assert.equal((await call(server, 'GET', '/info', 'token-alice')).status, 401);
  const made = await call(server, 'POST', '/conversations', server.token);
  assert.equal(made.status, 201);
  const env = JSON.parse(readFileSync(join(dir, 'log'), 'utf8').split('\n')[0]).env;
  assert.equal(env.PI_CHAT_USER_ID, 'local');                  // not what the backend's own environment said
  assert.equal(env.PI_CHAT_ROLE, 'owner');
  assert.equal(env.PI_CHAT_SCOPES, '["*"]');
  assert.equal(env.PI_CHAT_CONVERSATION_ID, made.json.id);
  delete process.env.PI_CHAT_USER_ID;
});

// ---- authenticate ----

test('the hook decides who a request belongs to; the startup token no longer opens anything', async () => {
  const { server } = await start();
  assert.deepEqual((await call(server, 'GET', '/info', 'token-alice')).json.user, { id: 'alice', name: 'Alice', role: 'editor' });
  assert.deepEqual((await call(server, 'GET', '/info', 'token-bob')).json.user, { id: 'bob', name: 'Bob <b>', role: 'viewer' });
  for (const token of [null, 'token-carol', server.token, '']) assert.equal((await call(server, 'GET', '/info', token)).status, 401);
});

test('a hook that throws, or returns something unusable, lets nobody in', async () => {
  for (const authenticate of [() => { throw new Error('db down'); }, async () => { throw new Error('x'); }, () => ({}), () => ({ userId: '' }),
    () => ({ userId: 'a b' }), () => ({ userId: 'ok', scopes: 'all' }), () => ({ userId: 'ok', role: 7 }), () => 'alice', () => ({ userId: '../x' })]) {
    const { server } = await start({ authenticate });
    assert.equal((await call(server, 'GET', '/info', 'token-alice')).status, 401);
    assert.equal((await call(server, 'POST', '/conversations', 'token-alice')).status, 401);
    assert.equal(server.conversations.size, 0);
  }
});

test('identity cannot come from the request: not from the body, not from headers the hook does not read', async () => {
  const { server, entries } = await start();
  const made = await call(server, 'POST', '/conversations', 'token-bob', { userId: 'alice', role: 'admin', scopes: ['*'], tools: ['bash'], cwd: '/', env: { X: '1' } },
    { 'X-User-Id': 'alice', 'X-Role': 'admin' });
  assert.equal(made.status, 201);
  assert.deepEqual(made.json.user, { id: 'bob', name: 'Bob <b>', role: 'viewer' });
  const started = entries()[0];
  assert.equal(started.env.PI_CHAT_USER_ID, 'bob');
  assert.equal(started.env.PI_CHAT_ROLE, 'viewer');
  assert.equal(started.args[3], 'read,grep,find,ls');
});

test('checkIdentity', () => {
  assert.deepEqual(checkIdentity({ userId: 'u@example.com', role: 'r', scopes: ['a:b'], name: 'N\nN', extra: 1 }), { userId: 'u@example.com', role: 'r', scopes: ['a:b'], name: 'N N' });
  assert.deepEqual(checkIdentity({ userId: 'u' }), { userId: 'u', role: '', scopes: [], name: '' });
  assert.ok(Object.isFrozen(LOCAL_USER));
  for (const bad of [null, {}, { userId: 'x'.repeat(129) }, { userId: 'a', scopes: ['has space'] }, { userId: 'a', name: 'x'.repeat(81) }, { userId: 'a\n' }]) {
    assert.throws(() => checkIdentity(bad));
  }
});

// ---- resolveProfile ----

test('tools, working directory, environment and limits follow the identity', async () => {
  const { server, dir, entries } = await start();
  const a = await call(server, 'POST', '/conversations', 'token-alice');
  const b = await call(server, 'POST', '/conversations', 'token-bob');
  assert.equal(a.status, 201); assert.equal(b.status, 201);
  const [alice, bob] = entries();
  assert.equal(alice.args[3], 'read,grep,bash');
  assert.equal(real(alice.cwd), real(join(dir, 'alice-area')));
  assert.deepEqual(alice.env, { TEAM_SPACE: 'alpha', PI_CHAT_USER_ID: 'alice', PI_CHAT_ROLE: 'editor', PI_CHAT_SCOPES: '["docs:read","docs:write"]',
    PI_CHAT_USER_NAME: 'Alice', PI_CHAT_CONVERSATION_ID: a.json.id });
  assert.equal(bob.args[3], 'read,grep,find,ls');
  assert.equal(real(bob.cwd), real(dir));
  assert.equal(bob.env.TEAM_SPACE, undefined);
  assert.deepEqual(a.json.tools.map((t) => t.name), ['bash', 'grep', 'read']);
  assert.equal(real(a.json.cwd), real(join(dir, 'alice-area')));
  assert.deepEqual((await call(server, 'GET', '/info', 'token-bob')).json.tools, ['read', 'grep', 'find', 'ls']);
  // limits are per user
  assert.equal((await call(server, 'POST', '/conversations', 'token-bob')).status, 429);
  assert.equal((await call(server, 'POST', '/conversations', 'token-alice')).status, 201);
  assert.equal((await call(server, 'POST', '/conversations', 'token-alice')).status, 429);
  assert.equal((await call(server, 'GET', '/info', 'token-alice')).json.conversations, 2);
});

test('the tool check uses the profile of that user', async () => {
  const { server } = await start();
  process.env.FAKE_PI_ACTIVE = 'read,grep,bash';
  assert.equal((await call(server, 'POST', '/conversations', 'token-alice')).status, 201);   // bash is in alice's profile
  const bob = await call(server, 'POST', '/conversations', 'token-bob');                     // ...but not in bob's
  assert.equal(bob.status, 502);
  assert.match(bob.json.error, /not allowed here: bash/);
  process.env.FAKE_PI_ACTIVE = '';
});

test('a profile that is not safe to use starts nothing', async () => {
  const config = loadConfig(null, { cwd: tmpdir() });
  for (const bad of [{ tools: ['+bash'] }, { tools: [] }, { cwd: 'relative' }, { cwd: '/no/such/dir' }, { piBin: '/bin/sh' }, { origins: ['*'] }, { env: { PATH: '/x' } },
    { env: { PI_CHAT_USER_ID: 'admin' } }, { env: { NODE_OPTIONS: '--require x' } }, { env: { 'A B': '1' } }, { env: { A: 1 } }, { env: { DYLD_INSERT_LIBRARIES: 'x' } },
    { maxConversations: -1 }, { approve: 'yes' }, 'str', []]) {
    assert.throws(() => checkProfile(config, bad), undefined, JSON.stringify(bad));
  }
  assert.deepEqual(checkProfile(config, null).tools, ['read', 'grep', 'find', 'ls']);
  const { server, entries } = await start({ resolveProfile: () => ({ env: { PI_CHAT_ROLE: 'admin' } }) });
  assert.equal((await call(server, 'POST', '/conversations', 'token-bob')).status, 500);
  assert.equal(entries().length, 0);
  const throwing = await start({ resolveProfile: () => { throw new Error('nope'); } });
  assert.equal((await call(throwing.server, 'POST', '/conversations', 'token-bob')).status, 500);
  assert.equal(throwing.entries().length, 0);
});

test('the model can follow the identity, under the same rules as the configuration', async () => {
  const config = loadConfig(null, { cwd: tmpdir(), model: 'openai/gpt-default' });
  assert.equal(checkProfile(config, null).model, 'openai/gpt-default');
  assert.equal(checkProfile(config, { model: 'ollama/qwen3:4b-instruct' }).model, 'ollama/qwen3:4b-instruct');
  assert.equal(checkProfile(config, { model: '' }).model, '');
  for (const bad of ['--approve', '-e /tmp/x.ts', 'a b', 'x;rm', 'x'.repeat(201), 7, ['a'], 'a\nb', '$(id)']) {
    assert.throws(() => checkProfile(config, { model: bad }), undefined, JSON.stringify(bad));
    if (typeof bad === 'string') assert.throws(() => loadConfig(null, { cwd: tmpdir(), model: bad }), undefined, JSON.stringify(bad));
  }
  const { server, entries } = await start({ model: 'cloud/big',
    resolveProfile: (identity) => (identity.role === 'viewer' ? { model: 'ollama/small-local' } : {}) });
  assert.equal((await call(server, 'POST', '/conversations', 'token-alice')).status, 201);
  assert.equal((await call(server, 'POST', '/conversations', 'token-bob', { model: 'cloud/expensive' })).status, 201);   // the body is not read
  const [alice, bob] = entries();
  assert.equal(alice.args[alice.args.indexOf('--model') + 1], 'cloud/big');
  assert.equal(bob.args[bob.args.indexOf('--model') + 1], 'ollama/small-local');
  assert.equal((await call(server, 'GET', '/info', 'token-bob')).json.model, 'ollama/small-local');
});

test('piEnv always writes the identity itself', () => {
  const env = piEnv({ userId: 'u', role: 'r', scopes: ['s'], name: '' }, { env: { KEEP: '1' } }, 'conv', { HOME: '/h', PI_CHAT_USER_ID: 'root', PI_CHAT_ANYTHING: 'x' });
  assert.deepEqual(env, { HOME: '/h', KEEP: '1', PI_CHAT_USER_ID: 'u', PI_CHAT_ROLE: 'r', PI_CHAT_SCOPES: '["s"]', PI_CHAT_USER_NAME: '', PI_CHAT_CONVERSATION_ID: 'conv' });
});

// ---- ownership ----

test("one user's token cannot read or operate another user's conversation", async () => {
  const { server, entries } = await start();
  const mine = (await call(server, 'POST', '/conversations', 'token-alice')).json.id;
  await call(server, 'POST', `/conversations/${mine}/prompt`, 'token-alice', { message: 'secret plans' });
  await sleep(200);

  const stolen = await peek(server, mine, 'token-bob');
  assert.equal(stolen.status, 404);
  assert.ok(!stolen.text.includes('secret plans'));
  assert.equal((await call(server, 'POST', `/conversations/${mine}/prompt`, 'token-bob', { message: 'do something' })).status, 404);
  assert.equal((await call(server, 'POST', `/conversations/${mine}/abort`, 'token-bob')).status, 404);
  assert.equal((await call(server, 'DELETE', `/conversations/${mine}`, 'token-bob')).status, 404);
  // the same answer as for an id that does not exist, so ids cannot be probed
  const ghost = await call(server, 'DELETE', '/conversations/does-not-exist', 'token-bob');
  assert.deepEqual((await call(server, 'DELETE', `/conversations/${mine}`, 'token-bob')).json, ghost.json);

  assert.ok(!entries().some((e) => e.prompt === 'do something'));
  assert.equal(server.conversations.size, 1);                          // still alive, still alice's
  const own = await peek(server, mine, 'token-alice');
  assert.equal(own.status, 200);
  assert.ok(own.text.includes('secret plans'));
  assert.equal((await call(server, 'DELETE', `/conversations/${mine}`, 'token-alice')).status, 200);
});

test('two users talking at the same time each get only their own messages, events and context use', async () => {
  const PROFILES = {
    alice: { tools: ['read', 'bash'], env: { FAKE_PI_CONTEXT: '9000/32768' } },
    bob: { tools: ['grep'], env: { FAKE_PI_CONTEXT: '21000/64000' } },
  };
  const { server, entries } = await start({ resolveProfile: (identity) => PROFILES[identity.userId] });
  const users = ['alice', 'bob'];
  const people = await Promise.all(users.map(async (user) => {
    const made = await call(server, 'POST', '/conversations', `token-${user}`);
    assert.equal(made.status, 201);
    return { user, token: `token-${user}`, id: made.json.id };
  }));
  assert.notEqual(people[0].id, people[1].id);

  // both streams are open before anything is said, and stay open to the end
  const streams = await Promise.all(people.map((p) => follow(server, p.id, p.token)));
  try {
    for (const round of [1, 2]) {
      await Promise.all(people.map(async (p) => {
        const sent = await call(server, 'POST', `/conversations/${p.id}/prompt`, p.token, { message: `only-${p.user}-${round}` });
        assert.equal(sent.status, 200);
      }));
      await Promise.all(streams.map((s) => s.until(() => s.events.filter((e) => e.type === 'turn').length === round
        && s.events.filter((e) => e.type === 'context' && e.tokens !== null).length >= round)));
    }
    await sleep(100);                                                  // anything sent to the wrong stream has arrived by now
  } finally { for (const s of streams) s.close(); }

  const expected = { alice: [9000, 32768], bob: [21000, 64000] };
  for (const [k, p] of people.entries()) {
    const other = people[1 - k];
    const { events } = streams[k];
    const all = JSON.stringify(events);
    assert.deepEqual(events.filter((e) => e.type === 'user').map((e) => e.text), [`only-${p.user}-1`, `only-${p.user}-2`]);
    const said = events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
    for (const round of [1, 2]) assert.ok(said.includes(`you said: only-${p.user}-${round}`));
    assert.ok(!all.includes(`only-${other.user}`), `${p.user} received something of ${other.user}`);
    assert.ok(!all.includes(other.id));
    for (const type of ['turn', 'tool_start', 'tool_end']) assert.equal(events.filter((e) => e.type === type).length, 2, type);
    const context = events.filter((e) => e.type === 'context');
    assert.ok(context.length >= 2);
    for (const e of context) assert.deepEqual([e.tokens, e.window], expected[p.user]);
  }

  // one Pi process each, started as that user, and given only that user's messages
  const started = entries().filter((e) => e.env);
  assert.equal(started.length, 2);
  assert.notEqual(started[0].pid, started[1].pid);
  assert.deepEqual(started.map((e) => [e.env.PI_CHAT_USER_ID, e.env.PI_CHAT_CONVERSATION_ID]).sort(), people.map((p) => [p.user, p.id]).sort());
});

// ---- audit ----

test('every request leaves one audit line: who, which conversation, what, when', async () => {
  const { server, audit } = await start();
  const id = (await call(server, 'POST', '/conversations', 'token-alice')).json.id;
  await call(server, 'POST', `/conversations/${id}/prompt`, 'token-alice', { message: 'the content is not logged' });
  await call(server, 'POST', `/conversations/${id}/prompt`, 'token-bob', { message: 'x' });
  await call(server, 'GET', '/info', 'wrong');
  await call(server, 'DELETE', `/conversations/${id}`, 'token-alice');
  await sleep(50);
  assert.deepEqual(audit.map((e) => [e.userId, e.conversation === id ? 'conv' : e.conversation, e.action, e.status]), [
    ['alice', 'conv', 'create', 201],
    ['alice', 'conv', 'prompt', 200],
    ['bob', null, 'prompt (not the owner)', 404],
    [null, null, 'info', 401],
    ['alice', 'conv', 'delete', 200],
  ]);
  for (const e of audit) assert.ok(Math.abs(Date.parse(e.time) - Date.now()) < 60000);
  assert.ok(!JSON.stringify(audit).includes('not logged'));
  assert.ok(!JSON.stringify(audit).includes('token-'));
});

test('an audit hook that fails does not fail the request', async () => {
  const { server } = await start({ audit: () => { throw new Error('disk full'); } });
  assert.equal((await call(server, 'GET', '/info', 'token-alice')).status, 200);
  const rejecting = await start({ audit: async () => { throw new Error('later'); } });
  assert.equal((await call(rejecting.server, 'GET', '/info', 'token-alice')).status, 200);
});

// ---- hooks from a config file ----

test('a config file names a hooks module; functions cannot be smuggled in as JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-chat-hooks-'));
  writeFileSync(join(dir, 'hooks.mjs'), 'export const authenticate = ({ token }) => (token === "t" ? { userId: "u1", name: "U" } : null);\nexport const audit = () => {};\n');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ piBin: FAKE, cwd: dir, port: 0, hooks: './hooks.mjs' }));
  const config = loadConfig(join(dir, 'config.json'));
  assert.equal(config.hooks, join(dir, 'hooks.mjs'));
  assert.throws(() => createServer({}, join(dir, 'config.json')), /hooks module/);
  const hooks = await loadHooks(config.hooks);
  assert.deepEqual(Object.keys(hooks).sort(), ['audit', 'authenticate']);
  const server = createServer(hooks, join(dir, 'config.json'));
  await server.listen();
  servers.push(server);
  assert.equal((await call(server, 'GET', '/info', 't')).json.user.name, 'U');
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ cwd: dir, authenticate: 'function(){}' }));
  assert.throws(() => loadConfig(join(dir, 'bad.json')), /authenticate/);
});
