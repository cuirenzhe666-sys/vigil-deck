import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFile } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 37992;
const BASE = `http://127.0.0.1:${PORT}`;

function startHookProc(payload) {
  const child = spawn(process.execPath, [path.join(ROOT, 'hooks', 'claude-hook.mjs')], {
    env: Object.assign({}, process.env, {
      VIGIL_PORT: String(PORT),
      VIGIL_APPROVAL_HOLD_MS: '5000'
    }),
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let stdout = '';
  child.stdout.on('data', d => { stdout += String(d); });
  child.stdin.write(JSON.stringify(payload));
  child.stdin.end();
  const done = new Promise(resolve => {
    child.on('exit', code => resolve({ code, stdout }));
  });
  return { child, done, isExited: () => child.exitCode !== null };
}

async function waitFor(cond, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await cond();
    if (v) return v;
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error('waitFor timed out');
}

function rawRequestWithHost(method, hostHeader, pathStr) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: PORT, path: pathStr, method, headers: { Host: hostHeader } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

test('two-way PermissionRequest approval: allow, deny, timeout fallback, and CSRF guards', async (t) => {
  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(PORT)], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { VIGIL_HOOK_TIMEOUT_MS: '2200' }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await waitFor(async () => {
    try { return (await fetch(`${BASE}/api/health`)).ok; } catch { return false; }
  });

  await t.test('ALLOW decision is delivered to a blocking hook subprocess in official JSON format', async () => {
    const h = startHookProc({
      hook_event_name: 'PermissionRequest',
      session_id: 'ap-allow',
      cwd: '/work/demo',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' }
    });
    await new Promise(r => setTimeout(r, 400));
    assert.equal(h.isExited(), false, 'hook must stay blocked while waiting for human decision');

    // meanwhile panel should already show this session as waiting
    const st = await (await fetch(`${BASE}/api/state`)).json();
    const s = st.sessions.find(x => x.id === 'ap-allow');
    assert.ok(s && s.status === 'waiting', 'session appears as waiting in real time');
    assert.equal(s.permission.tool, 'Bash');

    const dec = await fetch(`${BASE}/api/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: BASE },
      body: JSON.stringify({ sessionId: 'ap-allow', decision: 'allow' })
    }).then(r => r.json());
    assert.equal(dec.ok, true);
    assert.equal(dec.hookNotified, true, 'server found the pending hook request and resolved it');

    const result = await h.done;
    assert.equal(result.code, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'PermissionRequest');
    assert.equal(parsed.hookSpecificOutput.decision.behavior, 'allow');
  });

  await t.test('DENY decision carries rejection message back to Claude Code', async () => {
    const h = startHookProc({
      hook_event_name: 'PermissionRequest',
      session_id: 'ap-deny',
      cwd: '/work/demo',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf dist' }
    });
    await waitFor(async () => {
      const st = await (await fetch(`${BASE}/api/state`)).json();
      return st.sessions.find(x => x.id === 'ap-deny' && x.status === 'waiting');
    });
    await fetch(`${BASE}/api/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: BASE },
      body: JSON.stringify({ sessionId: 'ap-deny', decision: 'deny', message: '太危险，换个安全目录' })
    }).then(r => r.json());
    const result = await h.done;
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.hookSpecificOutput.decision.behavior, 'deny');
    assert.ok(parsed.hookSpecificOutput.decision.message.includes('太危险'));
  });

  await t.test('timeout falls back to {} so terminal prompt resumes (never wedges Claude Code)', async () => {
    const h = startHookProc({
      hook_event_name: 'PermissionRequest',
      session_id: 'ap-timeout',
      cwd: '/work/demo',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi' }
    });
    const result = await h.done; // server timeout is 2200ms
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), {});

    // The panel must stop claiming "waiting for approval" once the hook is released.
    const st = await (await fetch(`${BASE}/api/state`)).json();
    const s = st.sessions.find(x => x.id === 'ap-timeout');
    assert.equal(st.pendingCount, 0);
    assert.equal(s.status, 'idle', 'timed-out request leaves the review queue');
    assert.equal(s.permission, null);
    assert.match(s.lastAction, /超时/);

    // A late click on approve must not pretend the agent was resumed.
    const late = await fetch(`${BASE}/api/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: BASE },
      body: JSON.stringify({ sessionId: 'ap-timeout', decision: 'allow' })
    }).then(r => r.json());
    assert.equal(late.hookNotified, false);
    const after = (await (await fetch(`${BASE}/api/state`)).json()).sessions.find(x => x.id === 'ap-timeout');
    assert.notEqual(after.status, 'working');
    assert.doesNotMatch(after.lastAction, /继续执行/);
  });

  await t.test('Notification with no waiting hook is marked hookless and keeps the card until handled in terminal', async () => {
    const postEv = body => fetch(`${BASE}/api/event`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    await postEv({
      hook_event_name: 'Notification', session_id: 'ap-note', cwd: '/work/demo',
      message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt'
    });
    let s = (await (await fetch(`${BASE}/api/state`)).json()).sessions.find(x => x.id === 'ap-note');
    assert.equal(s.status, 'waiting');
    assert.equal(s.permission.hookless, true);

    const dec = await fetch(`${BASE}/api/decision`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'ap-note', decision: 'allow' })
    }).then(r => r.json());
    assert.equal(dec.hookNotified, false);
    s = (await (await fetch(`${BASE}/api/state`)).json()).sessions.find(x => x.id === 'ap-note');
    assert.equal(s.status, 'waiting', 'an undeliverable approval must not clear the card');
    assert.match(s.lastAction, /未送达/);

    await fetch(`${BASE}/api/decision`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'ap-note', decision: 'terminal' })
    });
    s = (await (await fetch(`${BASE}/api/state`)).json()).sessions.find(x => x.id === 'ap-note');
    assert.equal(s.status, 'idle');
    assert.equal(s.permission, null);
  });

  await t.test('idle_prompt notification does not create an approval card', async () => {
    await fetch(`${BASE}/api/event`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hook_event_name: 'Notification', session_id: 'ap-idle', cwd: '/work/demo',
        message: 'Claude is waiting for your input', notification_type: 'idle_prompt'
      })
    });
    const st = await (await fetch(`${BASE}/api/state`)).json();
    const s = st.sessions.find(x => x.id === 'ap-idle');
    assert.equal(s.status, 'idle');
    assert.equal(s.permission, null);
    assert.equal(st.pendingCount, 0);
  });

  await t.test('PermissionRequest with a 1.1MB Write payload is accepted and its stored copy is capped', async () => {
    const h = startHookProc({
      hook_event_name: 'PermissionRequest',
      session_id: 'ap-big',
      cwd: '/work/demo',
      tool_name: 'Write',
      tool_input: { file_path: '/work/demo/big.txt', content: 'x'.repeat(1100 * 1024) }
    });
    await waitFor(async () => {
      const st = await (await fetch(`${BASE}/api/state`)).json();
      return st.sessions.find(x => x.id === 'ap-big' && x.status === 'waiting');
    });
    const st = await (await fetch(`${BASE}/api/state`)).json();
    const s = st.sessions.find(x => x.id === 'ap-big');
    assert.ok(JSON.stringify(s).length < 80 * 1024, 'stored permission input is capped, got ' + JSON.stringify(s).length);

    const dec = await fetch(`${BASE}/api/decision`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'ap-big', decision: 'allow' })
    }).then(r => r.json());
    assert.equal(dec.hookNotified, true);
    const result = await h.done;
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.decision.behavior, 'allow');
  });

  await t.test('oversized request body returns 413 instead of resetting the connection', async () => {
    const big = JSON.stringify({ sessionId: 'x', decision: 'allow', pad: 'x'.repeat(2 * 1024 * 1024) });
    const res = await fetch(`${BASE}/api/decision`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: big
    });
    assert.equal(res.status, 413);
    const j = await res.json();
    assert.equal(j.ok, false);
  });

  await t.test('cross-origin and non-local Host requests are rejected with 403', async () => {
    const evilOrigin = await fetch(`${BASE}/api/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ sessionId: 'ap-1', decision: 'allow' })
    });
    assert.equal(evilOrigin.status, 403);

    const crossSite = await fetch(`${BASE}/api/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ sessionId: 'ap-1', decision: 'allow' })
    });
    assert.equal(crossSite.status, 403);

    const evilHostStatus = await rawRequestWithHost('GET', 'evil.example.com', '/api/state');
    assert.equal(evilHostStatus, 403);
  });
});

test('git diff endpoint reads modified and untracked files in a temp repo', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-git-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  await execFileAsync('git', ['init', tmp]);
  fs.writeFileSync(path.join(tmp, 'app.js'), 'const a = 1;\n');
  await execFileAsync('git', ['-C', tmp, 'add', 'app.js']);
  await execFileAsync('git', ['-C', tmp, '-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'init']);
  fs.writeFileSync(path.join(tmp, 'app.js'), 'const a = 42;\n');
  fs.writeFileSync(path.join(tmp, 'fresh.ts'), 'export const ok = true;\n');

  const PORT2 = 37993;
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(PORT2)], { stdio: 'ignore' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch {} });
  await waitFor(async () => {
    try { return (await fetch(`http://127.0.0.1:${PORT2}/api/health`)).ok; } catch { return false; }
  });

  const data = await fetch(`http://127.0.0.1:${PORT2}/api/git/diff?cwd=${encodeURIComponent(tmp)}`).then(r => r.json());
  assert.equal(data.ok, true);
  assert.equal(data.isGit, true);
  const paths = data.parsed.files.map(f => f.path);
  assert.ok(paths.includes('app.js'), 'modified tracked file present');
  assert.ok(paths.includes('fresh.ts'), 'untracked file included');
  assert.ok(data.parsed.totalAdded >= 2);
});
