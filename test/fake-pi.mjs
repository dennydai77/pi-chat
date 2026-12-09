#!/usr/bin/env node
// A stand-in for `pi --mode rpc`, so the tests need no model and cost nothing.
// It speaks just enough of the protocol: the tool report, prompt, abort, a dialog, tool events.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
const log = (line) => { if (process.env.FAKE_PI_LOG) appendFileSync(process.env.FAKE_PI_LOG, `${JSON.stringify(line)}\n`); };
log({ pid: process.pid, args, cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('PI_CHAT_') || k.startsWith('TEAM_'))) });
if (process.env.FAKE_PI_MODE === 'exit') process.exit(3);
if (process.env.FAKE_PI_MODE === 'stubborn') process.on('SIGTERM', () => {});

const out = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const tools = process.env.FAKE_PI_ACTIVE ? process.env.FAKE_PI_ACTIVE.split(',') : args[args.indexOf('--tools') + 1].split(',');
const report = () => out({ type: 'extension_ui_request', id: `n${Math.random()}`, method: 'notify',
  message: `__pi_chat_probe__${JSON.stringify({ active: tools, readOnly: tools.filter((t) => t.startsWith('demo_')), cwd: process.cwd() })}` });
if (process.env.FAKE_PI_MODE !== 'silent') setTimeout(report, 20);

let running = null;
const settle = () => { running = null; out({ type: 'agent_settled' }); };

function onCommand(c) {
  if (c.type === 'extension_ui_response') return log({ ui: c });
  if (c.type === 'abort') {
    if (running) { clearTimeout(running); out({ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted' } }); settle(); }
    return out({ type: 'response', id: c.id, command: 'abort', success: true });
  }
  if (c.type === 'get_session_stats' && process.env.FAKE_PI_CONTEXT) {
    const [tokens, contextWindow] = process.env.FAKE_PI_CONTEXT.split('/').map(Number);
    return out({ type: 'response', id: c.id, command: c.type, success: true, data: { contextUsage: { tokens, contextWindow, percent: (tokens / contextWindow) * 100 } } });
  }
  if (c.type === 'get_state' && process.env.FAKE_PI_IMAGES) {
    const input = process.env.FAKE_PI_IMAGES === 'yes' ? ['text', 'image'] : ['text'];
    return out({ type: 'response', id: c.id, command: c.type, success: true, data: { model: { provider: 'fake', id: 'fake-1', input } } });
  }
  if (c.type !== 'prompt') return out({ type: 'response', id: c.id, command: c.type, success: false, error: 'unsupported' });
  const m = c.message;
  log({ prompt: m, streamingBehavior: c.streamingBehavior ?? null, ...(c.images ? { images: c.images.map((i) => ({ type: i.type, mimeType: i.mimeType, length: i.data.length })) } : {}) });
  if (m === '/dialog') {
    out({ type: 'extension_ui_request', id: 'dlg-1', method: 'confirm', title: 'Really <b>do</b> it?', message: 'x' });
    return out({ type: 'response', id: c.id, command: 'prompt', success: true, data: { disposition: 'handled' } });
  }
  if (m === '/note') {
    out({ type: 'extension_ui_request', id: 'n-1', method: 'notify', message: 'a note', notifyType: 'warning' });
    return out({ type: 'response', id: c.id, command: 'prompt', success: true, data: { disposition: 'handled' } });
  }
  if (running && !c.streamingBehavior) return out({ type: 'response', id: c.id, command: 'prompt', success: false, error: 'agent is streaming' });
  out({ type: 'response', id: c.id, command: 'prompt', success: true, data: { disposition: running ? 'queued' : 'started' } });
  if (running) return;
  out({ type: 'agent_start' });
  if (m === 'spawn') {
    // a tool that leaves a long-running process behind, like a dev server started from bash
    const child = spawn('sleep', ['300'], { stdio: 'ignore' });
    log({ grandchild: child.pid });
    out({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'sleep 300' } });
    return;                                    // never settles
  }
  if (m === 'slow') { running = setTimeout(settle, 60000); return; }
  if (m === 'broken') {
    // what a small local model sometimes does: the tool call written out as text
    out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'ição {"name": "read", "arguments": {}} </tool_call>' } });
    out({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: '' } });
    return settle();
  }
  if (m === 'chat') {
    out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'There are 3 files.' } });
    out({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: '' } });
    return settle();
  }
  if (m === 'fail') {
    out({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'provider said no' } });
    return settle();
  }
  out({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
  out({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a.py' } });
  out({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', isError: false, durationMs: 3.4,
    result: { content: [{ type: 'text', text: 'x'.repeat(m === 'big' ? 20000 : 5) }] } });
  for (const delta of ['Hello ', '<img src=x onerror=alert(1)> ', `you said: ${m} still one record`]) {
    out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta } });
  }
  out({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 1, content: '' } });
  out({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
  running = setTimeout(settle, 30);
}

let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let at;
  while ((at = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (line.trim()) { try { onCommand(JSON.parse(line)); } catch (e) { out({ type: 'response', command: 'parse', success: false, error: String(e) }); } }
  }
});
process.stdin.on('end', () => { if (process.env.FAKE_PI_MODE !== 'stubborn') process.exit(0); });
