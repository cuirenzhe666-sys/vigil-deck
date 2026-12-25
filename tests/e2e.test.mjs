import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 37991;
const BASE = `http://127.0.0.1:${PORT}`;

async function waitForServer(timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(800) });
      if (r.ok) return true;
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Server did not start in time');
}

function runHookScript(payload) {
  const res = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'claude-hook.mjs')], {
    input: JSON.stringify(payload),
    env: Object.assign({}, process.env, { VIGIL_PORT: String(PORT) }),
    timeout: 6000,
    encoding: 'utf8'
  });
  assert.equal(res.status, 0, `hook exit code should be 0: ${res.stderr}`);
  assert.equal(res.stdout.trim(), '{}');
}

test('end-to-end: server, real hook subprocess, SSE stream, and static security', async (t) => {
  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(PORT)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => {
    try { child.kill('SIGKILL'); } catch {}
  });
  await waitForServer();

  // 1. static page and dotfile guard
  const htmlRes = await fetch(`${BASE}/web/index.html`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('VigilDeck'));

  const secretRes = await fetch(`${BASE}/.git/config`);
  assert.ok(secretRes.status === 403 || secretRes.status === 404);

  // 2. SSE stream subscription BEFORE events
  const sseRes = await fetch(`${BASE}/api/stream`);
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();

  async function readUntil(matchText, timeoutMs = 4000) {
    let buf = '';
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('SSE timeout')), Math.max(50, timeoutMs - (Date.now() - start))));
      const { value, done } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (buf.includes(matchText)) return buf;
    }
    throw new Error('Did not find expected SSE content: ' + matchText + ' in ' + buf);
  }

  await readUntil('"sessions":[]');

  // 3. real hook script via stdin -> forwarded over HTTP
  runHookScript({ hook_event_name: 'UserPromptSubmit', session_id: 'e2e-1', cwd: '/work/pay', prompt: '给登录接口补测试' });
  runHookScript({ hook_event_name: 'Notification', session_id: 'e2e-1', cwd: '/work/pay', message: 'Claude needs your permission to use Bash' });

  const st1 = await (await fetch(`${BASE}/api/state`)).json();
  const sess = st1.sessions.find(s => s.id === 'e2e-1');
  assert.ok(sess, 'session should exist after hook posts');
  assert.equal(sess.status, 'waiting');
  assert.equal(sess.label, 'pay');

  const donePromise = readUntil('"status":"done"');
  await fetch(`${BASE}/api/event`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hook_event_name: 'Stop', session_id: 'e2e-1', last_assistant_message: '5 tests added' })
  });
  await donePromise;
  await reader.cancel().catch(() => {});

  // 4. Codex notify script with argv JSON
  const codexRes = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'codex-notify.mjs'), JSON.stringify({
    type: 'agent-turn-complete', cwd: '/work/cx-proj', thread_id: 'cx-e2e', 'last-assistant-message': 'built'
  })], { env: Object.assign({}, process.env, { VIGIL_PORT: String(PORT) }), timeout: 5000 });
  assert.equal(codexRes.status, 0);
  const st2 = await (await fetch(`${BASE}/api/state`)).json();
  assert.ok(st2.sessions.find(s => s.id === 'cx-e2e' && s.status === 'done'));
});

test('installer is idempotent, preserves other hooks, backs up, and uninstalls cleanly', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-hooks-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const settingsPath = path.join(tmpDir, 'settings.json');

  const original = {
    model: 'sonnet',
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-existing-hook' }] }
      ]
    }
  };
  fs.writeFileSync(settingsPath, JSON.stringify(original, null, 2));

  const installer = path.join(ROOT, 'scripts', 'install-hooks.mjs');
  const run = extra => {
    const r = spawnSync(process.execPath, [installer, '--settings', settingsPath, ...extra], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };

  run([]);
  run([]); // twice -> must not duplicate

  const afterInstall = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(afterInstall.model, 'sonnet');
  const allPre = afterInstall.hooks.PreToolUse.flatMap(g => g.hooks);
  assert.equal(allPre.filter(h => h.command.includes('claude-hook.mjs')).length, 1);
  assert.ok(allPre.some(h => h.command === 'echo user-existing-hook'), 'user hook preserved');
  assert.ok(afterInstall.hooks.Notification, 'Notification hook registered');
  assert.ok(fs.readdirSync(tmpDir).some(f => f.includes('.bak.')), 'backup created');

  run(['--uninstall']);
  const afterUninstall = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(afterUninstall.model, 'sonnet');
  const flatAfter = JSON.stringify(afterUninstall);
  assert.ok(!flatAfter.includes('claude-hook.mjs'), 'all vigil hooks removed');
  assert.ok(flatAfter.includes('echo user-existing-hook'), 'user hook still preserved after uninstall');
});
