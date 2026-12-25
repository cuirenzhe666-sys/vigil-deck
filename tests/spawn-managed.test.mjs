// Regression tests for the managed-process path, driven by fake CLI shims.
// Windows-only: the shims are .cmd files and the original bugs were cmd.exe specific
// (shell injection, chunk-split stdout, exit codes). The core logic is platform-neutral.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 37995;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(cond, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await cond();
    if (v) return v;
    await sleep(80);
  }
  throw new Error('waitFor timed out');
}

test('managed spawn: line buffering, stdin prompt, no shell injection, non-zero exit is a failure', { skip: process.platform !== 'win32' && 'Windows-only fake .cmd shims' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-spawn-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const argsLog = path.join(tmp, 'args.log');
  const pwned = path.join(tmp, 'pwned.txt');

  fs.writeFileSync(path.join(tmp, 'claude.cmd'), '@echo off\r\nnode "%~dp0fake-claude.js"\r\n');
  fs.writeFileSync(path.join(tmp, 'codex.cmd'), '@echo off\r\nnode "%~dp0fake-codex.js" %*\r\n');
  fs.writeFileSync(path.join(tmp, 'fake-claude.js'), `
process.stdin.resume();
const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'HELLO-SPLIT-OK' }] } });
const cut = Math.floor(line.length / 2);
process.stdout.write(line.slice(0, cut));
setTimeout(() => {
  process.stdout.write(line.slice(cut) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo hi' } }] } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', result: 'fake done' }) + '\\n');
  setTimeout(() => process.exit(0), 100);
}, 100);
`);
  fs.writeFileSync(path.join(tmp, 'fake-codex.js'), `
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { input += c; });
process.stdin.on('end', () => {
  require('node:fs').appendFileSync(process.env.AUDIT_ARGS, JSON.stringify(process.argv.slice(2)) + '\\n');
  if (input.includes('EXIT2')) { process.stdout.write(JSON.stringify({ msg: 'boom' }) + '\\n'); process.exit(2); }
  process.stdout.write(JSON.stringify({ msg: 'GOT:' + input.trim() }) + '\\n');
  process.exit(0);
});
`);

  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(PORT)], {
    cwd: ROOT,
    env: {
      ...process.env,
      PATH: tmp + ';' + process.env.PATH,
      PATHEXT: '.CMD;.EXE;.BAT;.COM',
      AUDIT_ARGS: argsLog
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await waitFor(async () => {
    try { return (await fetch(`${BASE}/api/health`)).ok; } catch { return false; }
  });

  const post = (p, body) => fetch(BASE + p, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  }).then(r => r.json());
  const sessionOf = async sid => (await (await fetch(`${BASE}/api/state`)).json()).sessions.find(s => s.id === sid);

  await t.test('a JSON line split across stdout chunks is still parsed (no lost text or tool event)', async () => {
    const r = await post('/api/spawn', { harness: 'claude-code', cwd: tmp, prompt: 'hello', label: 'fake-claude' });
    assert.equal(r.ok, true);
    await waitFor(async () => { const s = await sessionOf(r.sessionId); return s && s.status === 'done'; });
    const s = await sessionOf(r.sessionId);
    const logs = s.outputLogs.map(l => l.text);
    assert.ok(logs.includes('HELLO-SPLIT-OK'), 'assistant text survives chunk boundaries');
    assert.ok(!logs.some(x => x.startsWith('{"type":"assistant"')), 'no raw JSON fragments in the log');
    assert.equal(s.lastTool, 'Bash', 'tool_use block after the split line is processed');
    assert.ok(s.events.some(e => /echo hi/.test(e.text)), 'Bash tool event recorded');
  });

  await t.test('codex prompt travels over stdin: shell metacharacters are not executed', async () => {
    const prompt = `hello & echo PWNED > "${pwned}"`;
    const r = await post('/api/spawn', { harness: 'codex', cwd: tmp, prompt, label: 'fake-codex' });
    assert.equal(r.ok, true);
    await waitFor(async () => { const s = await sessionOf(r.sessionId); return s && s.status === 'done'; });
    const s = await sessionOf(r.sessionId);
    assert.equal(fs.existsSync(pwned), false, 'cmd.exe must never see the prompt');
    assert.ok(s.outputLogs.some(l => l.text.includes('GOT:' + prompt)), 'prompt reaches codex intact');
    const argv = fs.readFileSync(argsLog, 'utf8').trim().split('\n').map(x => JSON.parse(x));
    assert.deepEqual(argv[0], ['exec', '--json'], 'prompt is not in argv');
  });

  await t.test('a prompt starting with "--" is not parsed as a CLI flag', async () => {
    const r = await post('/api/spawn', { harness: 'codex', cwd: tmp, prompt: '--version', label: 'fake-flag' });
    await waitFor(async () => { const s = await sessionOf(r.sessionId); return s && s.status === 'done'; });
    const s = await sessionOf(r.sessionId);
    assert.ok(s.outputLogs.some(l => l.text.includes('GOT:--version')));
    const argv = fs.readFileSync(argsLog, 'utf8').trim().split('\n').map(x => JSON.parse(x));
    assert.deepEqual(argv[argv.length - 1], ['exec', '--json']);
  });

  await t.test('a non-zero exit code is reported as a failure, not as done', async () => {
    const r = await post('/api/spawn', { harness: 'codex', cwd: tmp, prompt: 'EXIT2', label: 'fake-exit2' });
    await waitFor(async () => { const s = await sessionOf(r.sessionId); return s && s.status === 'idle' && /退出码 2/.test(s.lastAction); });
    const s = await sessionOf(r.sessionId);
    assert.equal(s.status, 'idle');
    assert.doesNotMatch(s.lastAction, /^完成/);
  });
});
