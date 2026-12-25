import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SM = require('./src/shared/state-machine.js');
const DiffKit = require('./src/shared/diff.js');

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function argVal(flag, fallback) {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
}
const PORT = Number(argVal('--port', process.env.VIGIL_PORT || 3789));
const HOST = argVal('--host', process.env.VIGIL_HOST || '127.0.0.1');
const APPROVAL_TIMEOUT_MS = Number(process.env.VIGIL_HOOK_TIMEOUT_MS || 60000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

const INTERNAL_TYPES = new Set([
  'session_start', 'prompt', 'pre_tool', 'post_tool', 'notification',
  'permission_request', 'stop', 'done', 'approval_decision', 'approval_release',
  'managed_exit', 'idle', 'clear_session', 'ack_stuck', 'log'
]);

const BODY_LIMIT_DEFAULT = 1024 * 1024;
const BODY_LIMIT_HOOK = 16 * 1024 * 1024; // Write/Edit hook payloads carry full file contents

let state = SM.createState();
const startedAt = Date.now();
const clients = new Set();
const pendingApprovals = new Map(); // sessionId -> { resolve, timer, requestId }
const children = new Map(); // sessionId -> { proc, harness, canSend, cwd }

function isLoopbackName(name) {
  if (!name) return false;
  const clean = String(name).toLowerCase().replace(/^\[|\]$/g, '');
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

function checkSecurity(req) {
  // 1. Host header check -> mitigates DNS rebinding attacks against local approval server
  const hostHeader = req.headers.host || '';
  const hostOnly = hostHeader.replace(/:\d+$/, '');
  if (!isLoopbackName(hostOnly)) return { ok: false, reason: 'Blocked non-local Host header (DNS rebinding protection)' };

  // 2. Cross-site write protection -> only loopback origins or non-browser CLI clients may POST
  if (req.method === 'POST') {
    if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
      return { ok: false, reason: 'Blocked cross-site request' };
    }
    const origin = req.headers.origin;
    if (origin) {
      try {
        const u = new URL(origin);
        if (!isLoopbackName(u.hostname)) return { ok: false, reason: 'Blocked cross-origin request' };
      } catch {
        return { ok: false, reason: 'Invalid Origin header' };
      }
    }
  }
  return { ok: true };
}

function snapshot() {
  return { serverTime: Date.now(), startedAt, sessions: SM.listSessions(state), pendingCount: pendingApprovals.size };
}

function broadcast(effects) {
  const payload = `event: state\ndata: ${JSON.stringify({ ...snapshot(), effects: effects || [] })}\n\n`;
  for (const res of clients) {
    try {
      // SSE carries full snapshots: skip a frame for a slow client instead of buffering without bound.
      if (res.writableLength > 2 * 1024 * 1024) continue;
      res.write(payload);
    } catch { clients.delete(res); }
  }
}

function applyAndBroadcast(ev) {
  const r = SM.applyEvent(state, ev);
  state = r.state;
  broadcast(r.effects);
  return r;
}

function settlePending(sessionId, decisionObj) {
  const entry = pendingApprovals.get(sessionId);
  if (!entry) return false;
  pendingApprovals.delete(sessionId);
  clearTimeout(entry.timer);
  entry.resolve(decisionObj);
  return true;
}

function expandHome(p) {
  const s = String(p || '').trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

function readBody(req, limit = BODY_LIMIT_DEFAULT) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let over = false;
    const chunks = [];
    req.on('data', chunk => {
      if (over) return;
      size += chunk.length;
      if (size > limit) {
        over = true;
        const err = new Error('Payload too large');
        err.code = 'TOO_LARGE';
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

function sendJson(res, code, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  res.writeHead(code, headers);
  res.end(body);
}

function sendBodyError(req, res, err) {
  if (err && err.code === 'TOO_LARGE') {
    // Drain what the client is still sending, then close, so the 413 actually reaches it.
    req.resume();
    sendJson(res, 413, { ok: false, error: 'Payload too large' }, { Connection: 'close' });
    return;
  }
  sendJson(res, 400, { ok: false, error: 'Bad request' });
}

function toInternalEvent(raw) {
  if (raw && typeof raw === 'object') {
    const t = raw.type;
    if (t && INTERNAL_TYPES.has(t)) {
      const ev = Object.assign({}, raw);
      if (!ev.sessionId && raw.session_id) ev.sessionId = raw.session_id;
      if (!ev.sessionId && ev.cwd) ev.sessionId = 'local-' + String(ev.cwd).split(/[\\/]/).pop();
      return ev;
    }
  }
  return SM.normalizeIncoming(raw);
}

// A notification that arrives while no PermissionRequest hook is blocked can only be
// answered in the terminal; mark it so the panel never offers a decision it cannot deliver.
function markHookless(ev) {
  if (ev && ev.type === 'notification' && !pendingApprovals.has(String(ev.sessionId))) ev.hookless = true;
  return ev;
}

function execGit(cwd, gitArgs) {
  return new Promise(resolve => {
    execFile('git', ['-C', cwd, ...gitArgs], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code || 1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

async function getGitChanges(cwdInput) {
  const dir = path.resolve(expandHome(cwdInput || ''));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return { ok: false, isGit: false, message: '目录不存在：' + dir };
  }
  const inside = await execGit(dir, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return { ok: false, isGit: false, message: '该目录不是 Git 仓库：' + dir };
  }
  const st = await execGit(dir, ['status', '--porcelain=v1', '-uall']);
  const porcelain = st.stdout;
  let diffRes = await execGit(dir, ['diff', '--no-color', '--unified=3', 'HEAD']);
  if (!diffRes.ok) diffRes = await execGit(dir, ['diff', '--no-color', '--unified=3']);
  let patch = diffRes.stdout || '';

  // Append untracked files as synthetic added-file diffs
  const lines = porcelain.split('\n').filter(Boolean);
  for (const line of lines) {
    const xy = line.slice(0, 2);
    let rel = line.slice(3).trim();
    if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
    const isUntracked = xy === '??';
    const isStagedNew = xy[0] === 'A';
    if (!isUntracked && !isStagedNew) continue;
    if (isStagedNew) {
      const cached = await execGit(dir, ['diff', '--cached', '--no-color', '--unified=3', '--', rel]);
      if (cached.ok && cached.stdout && !patch.includes('b/' + rel)) patch += (patch.endsWith('\n') || !patch ? '' : '\n') + cached.stdout;
      continue;
    }
    const fp = path.join(dir, rel);
    try {
      const stat = fs.statSync(fp);
      if (!stat.isFile() || stat.size > 1024 * 1024) continue;
      const buf = fs.readFileSync(fp);
      if (buf.includes(0)) continue; // binary
      const text = buf.toString('utf8').replace(/\r\n/g, '\n');
      const fLines = text ? text.replace(/\n$/, '').split('\n') : [];
      const safeRel = rel.replace(/\\/g, '/');
      const body = fLines.map(l => '+' + l).join('\n');
      patch += `${patch && !patch.endsWith('\n') ? '\n' : ''}diff --git a/${safeRel} b/${safeRel}\nnew file mode 100644\n--- /dev/null\n+++ b/${safeRel}\n@@ -0,0 +1,${fLines.length} @@\n${body}\n`;
    } catch {}
  }
  return { ok: true, isGit: true, cwd: dir, patch, parsed: DiffKit.parseUnifiedDiff(patch), porcelain };
}

function pushLog(sessionId, text, extra) {
  return applyAndBroadcast(Object.assign({ type: 'log', sessionId, text, ts: Date.now() }, extra || {}));
}

function spawnManagedTask(body) {
  const harness = body.harness === 'codex' ? 'codex' : body.harness === 'custom' ? 'custom' : 'claude-code';
  const dirRaw = expandHome(body.cwd || ROOT);
  const cwd = path.resolve(dirRaw);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    return { ok: false, message: '工作目录不存在：' + cwd };
  }
  const prompt = String(body.prompt || '').trim();
  if (!prompt) return { ok: false, message: '请输入任务指令（Prompt）' };

  let cmd, args, canSend;
  if (harness === 'claude-code') {
    cmd = process.platform === 'win32' ? 'claude.cmd' : 'claude';
    args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
    canSend = true;
  } else if (harness === 'codex') {
    // Prompt goes over stdin, never through the Windows shell: "&", "|", "%VAR%" or a leading
    // "--" must not be interpreted by cmd.exe or by the CLI's argument parser.
    cmd = process.platform === 'win32' ? 'codex.cmd' : 'codex';
    args = ['exec', '--json'];
    canSend = false;
  } else {
    cmd = process.platform === 'win32' ? 'cmd.exe' : 'sh';
    args = process.platform === 'win32' ? ['/c', prompt] : ['-c', prompt];
    canSend = false;
  }

  const sessionId = 'mng-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 999);
  const label = String(body.label || '').trim() || path.basename(cwd);

  applyAndBroadcast({
    type: 'session_start',
    sessionId,
    cwd,
    label,
    branch: body.branch || null,
    harness: harness === 'custom' ? 'claude-code' : harness,
    model: harness === 'claude-code' ? 'claude-code' : harness,
    managed: true,
    canSend,
    ts: Date.now()
  });
  applyAndBroadcast({ type: 'prompt', sessionId, prompt: harness === 'custom' ? '运行命令：' + prompt : prompt, ts: Date.now() });

  let proc;
  try {
    proc = spawn(cmd, args, { cwd, env: Object.assign({}, process.env), shell: process.platform === 'win32' && cmd.endsWith('.cmd'), windowsHide: true });
  } catch (err) {
    pushLog(sessionId, `启动失败：${err.message}（请确认已安装 ${cmd} 并加入 PATH）`, { updateAction: true, alert: true, alertTitle: '任务启动失败' });
    applyAndBroadcast({ type: 'idle', sessionId, ts: Date.now() });
    return { ok: false, message: '启动失败：' + err.message, sessionId };
  }

  const info = { proc, harness, canSend, cwd, exited: false, killed: false, failed: false };
  children.set(sessionId, info);

  if (proc.stdin) proc.stdin.on('error', () => {});

  proc.on('error', err => {
    info.exited = true;
    info.failed = true;
    children.delete(sessionId);
    pushLog(sessionId, `无法启动命令 ${cmd}：${err.message}。请确认已安装对应 CLI 并加入系统 PATH。`, {
      stream: 'stderr', updateAction: true, alert: true, alertTitle: '未找到 ' + cmd
    });
    applyAndBroadcast({ type: 'idle', sessionId, ts: Date.now() });
  });

  const handleLine = line => {
    if (!line.trim()) return;
    if (harness === 'claude-code') {
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'assistant' && msg.message && Array.isArray(msg.message.content)) {
          for (const block of msg.message.content) {
            if (block.type === 'text' && block.text) {
              pushLog(sessionId, block.text, { updateAction: true });
            } else if (block.type === 'tool_use') {
              applyAndBroadcast({ type: 'pre_tool', sessionId, tool: block.name, input: block.input || {}, ts: Date.now() });
            }
          }
          return;
        }
        if (msg.type === 'result') {
          applyAndBroadcast({ type: 'stop', sessionId, summary: String(msg.result || '托管任务已完成'), ts: Date.now() });
          return;
        }
        return;
      } catch {
        pushLog(sessionId, line, { updateAction: true });
      }
    } else {
      try {
        const obj = JSON.parse(line);
        const s = obj.msg || obj.message || obj.text || obj.item?.text || obj.item?.command || '';
        if (s) pushLog(sessionId, typeof s === 'string' ? s : JSON.stringify(s), { updateAction: true });
      } catch {
        pushLog(sessionId, line, { updateAction: true });
      }
    }
  };

  // stdout arrives in arbitrary chunks: buffer until a complete newline-delimited record exists.
  let outBuf = '';
  proc.stdout.on('data', chunk => {
    outBuf += String(chunk);
    const lines = outBuf.split(/\r?\n/);
    outBuf = lines.pop() || '';
    for (const line of lines) handleLine(line);
  });

  let errBuf = '';
  proc.stderr.on('data', chunk => {
    errBuf += String(chunk);
    const lines = errBuf.split(/\r?\n/);
    errBuf = lines.pop() || '';
    for (const line of lines) {
      if (line.trim()) pushLog(sessionId, line.trim(), { stream: 'stderr' });
    }
  });

  proc.on('exit', code => {
    if (outBuf.trim()) handleLine(outBuf);
    outBuf = '';
    if (errBuf.trim()) pushLog(sessionId, errBuf.trim(), { stream: 'stderr' });
    errBuf = '';
    info.exited = true;
    children.delete(sessionId);
    pushLog(sessionId, `托管进程已结束（退出码 ${code}）`, { stream: 'system' });
    if (info.killed || info.failed) return;
    const s = state.sessions[sessionId];
    if (s && s.status !== 'done') {
      if (code === 0) {
        applyAndBroadcast({ type: 'stop', sessionId, summary: '托管任务已完成（退出码 0）', ts: Date.now() });
      } else {
        applyAndBroadcast({ type: 'managed_exit', sessionId, code, ts: Date.now() });
      }
    }
  });

  if (harness === 'claude-code') {
    sendToClaudeStdin(proc, prompt);
  } else if (harness === 'codex') {
    try { proc.stdin.write(prompt + '\n'); proc.stdin.end(); } catch {}
  } else {
    try { proc.stdin.end(); } catch {}
  }

  pushLog(sessionId, `已通过 VigilDeck 启动托管进程：${cmd} ${harness === 'claude-code' ? '(stream-json 交互模式)' : ''}`, { stream: 'system' });
  return { ok: true, sessionId, pid: proc.pid };
}

function sendToClaudeStdin(proc, text) {
  try {
    const msg = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text }] }
    };
    proc.stdin.write(JSON.stringify(msg) + '\n');
    return true;
  } catch {
    return false;
  }
}

async function focusWindow({ label, cwd, pid }) {
  const base = cwd ? path.basename(String(cwd).replace(/[\\/]+$/, '')) : '';
  const needle = String(label || base || '').slice(0, 80);
  if (!needle && !pid) return { ok: false, message: '缺少窗口匹配信息，请手动切到对应终端。' };

  if (process.platform === 'win32') {
    const script = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Win32Focus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
$targetPid = $null
$envPid = [int]$env:VIGIL_PID
if ($envPid -gt 0) {
  $p = Get-Process -Id $envPid
  if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) { $targetPid = $p.Id }
}
if (-not $targetPid) {
  $candidates = Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.Contains($env:VIGIL_LABEL) }
  $preferred = $candidates | Where-Object { $_.ProcessName -match 'WindowsTerminal|Code|Cursor|cmd|powershell|pwsh|wezterm|alacritty' } | Select-Object -First 1
  if (-not $preferred) { $preferred = $candidates | Select-Object -First 1 }
  if ($preferred) { $targetPid = $preferred.Id }
}
if ($targetPid) {
  $p = Get-Process -Id $targetPid
  [Win32Focus]::ShowWindow($p.MainWindowHandle, 9) | Out-Null
  [Win32Focus]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
  Write-Output ("FOCUSED:" + $p.MainWindowTitle)
} else {
  Write-Output "NOT_FOUND"
}`.trim();

    return await new Promise(resolve => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        timeout: 4000,
        env: Object.assign({}, process.env, { VIGIL_LABEL: needle, VIGIL_PID: String(pid || 0) })
      }, (err, stdout) => {
        const out = String(stdout || '').trim();
        if (out.startsWith('FOCUSED:')) {
          resolve({ ok: true, message: '已置顶窗口：' + out.slice(8).slice(0, 60) });
        } else {
          resolve({ ok: false, message: `未找到标题包含「${needle}」的窗口，可尝试手动切到对应终端标签。` });
        }
      });
    });
  }

  if (process.platform === 'darwin') {
    return await new Promise(resolve => {
      execFile('osascript', [
        '-e', 'on run argv', '-e', 'set kw to item 1 of argv', '-e', 'tell application "System Events"',
        '-e', 'set procs to every process whose visible is true', '-e', 'repeat with p in procs', '-e', 'try',
        '-e', 'set ws to every window of p whose name contains kw', '-e', 'if (count of ws) > 0 then',
        '-e', 'set frontmost of p to true', '-e', 'perform action "AXRaise" of item 1 of ws', '-e', 'return "OK"',
        '-e', 'end if', '-e', 'end try', '-e', 'end repeat', '-e', 'end tell', '-e', 'return "NO"', '-e', 'end run', '--', needle
      ], { timeout: 4000 }, (err, stdout) => {
        resolve(String(stdout).trim() === 'OK'
          ? { ok: true, message: `已切到标题包含「${needle}」的窗口` }
          : { ok: false, message: `未自动定位到窗口，请在终端手动切到「${needle}」。` });
      });
    });
  }
  return { ok: false, message: '当前系统暂不支持自动聚焦，请手动切到对应终端窗口。' };
}

function serveStatic(req, res, pathname) {
  const rel = pathname.replace(/^\/+/, '');
  if (!rel || rel.split('/').some(seg => seg.startsWith('.'))) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  const filePath = path.resolve(ROOT, rel);
  if (!filePath.startsWith(ROOT + path.sep) || filePath.endsWith('.gitignore')) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60' });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const sec = checkSecurity(req);
  if (!sec.ok) {
    sendJson(res, 403, { ok: false, error: sec.reason });
    return;
  }

  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = decodeURIComponent(url.pathname);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/web' || pathname === '/web/')) {
    res.writeHead(302, { Location: '/web/index.html' });
    res.end();
    return;
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    sendJson(res, 200, { ok: true, name: 'vigil-deck', version: '0.2.1', uptimeMs: Date.now() - startedAt });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    sendJson(res, 200, snapshot());
    return;
  }

  if (req.method === 'GET' && pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
    clients.add(res);
    const hb = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { clearInterval(hb); clients.delete(res); }
    }, 25000);
    req.on('close', () => { clearInterval(hb); clients.delete(res); });
    return;
  }

  // Hook entry: PermissionRequest waits here for a panel decision; other events pass straight through.
  if (req.method === 'POST' && pathname === '/api/hook') {
    try {
      const body = JSON.parse(await readBody(req, BODY_LIMIT_HOOK) || '{}');
      const hk = body.hook_event_name || body.hookEventName || '';
      const isPermission = hk === 'PermissionRequest' || body.type === 'permission_request';
      const ev = toInternalEvent(body);
      const sid = String(ev.sessionId);
      if (isPermission) ev.type = 'permission_request';
      else markHookless(ev);
      applyAndBroadcast(ev);

      if (!isPermission) {
        sendJson(res, 200, { ok: true });
        return;
      }

      const decision = await new Promise(resolve => {
        const old = pendingApprovals.get(sid);
        if (old) { clearTimeout(old.timer); old.resolve(null); }
        const pending = { resolve, timer: null, requestedAt: Date.now() };
        pending.timer = setTimeout(() => {
          if (pendingApprovals.get(sid) !== pending) return;
          pendingApprovals.delete(sid);
          const cur = state.sessions[sid];
          applyAndBroadcast({
            type: 'approval_release', sessionId: sid, reason: 'timeout',
            requestId: cur && cur.permission ? cur.permission.requestId : null, ts: Date.now()
          });
          resolve(null);
        }, APPROVAL_TIMEOUT_MS);
        pendingApprovals.set(sid, pending);
        broadcast([]);
      });
      sendJson(res, 200, decision ? { decision } : { decision: null });
    } catch (err) {
      sendBodyError(req, res, err);
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/event') {
    try {
      const body = JSON.parse(await readBody(req, BODY_LIMIT_HOOK) || '{}');
      const ev = markHookless(toInternalEvent(body));
      const sid = String(ev.sessionId || '');
      if (ev.type === 'clear_session' || (sid && state.sessions[sid] && state.sessions[sid].status === 'waiting' && (ev.type === 'stop'))) {
        settlePending(sid, null);
      }
      const r = applyAndBroadcast(ev);
      sendJson(res, 200, { ok: true, sessionId: sid || null });
    } catch (err) {
      sendBodyError(req, res, err);
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/decision') {
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const sid = String(body.sessionId || '');
      const rawDec = String(body.decision || '').toLowerCase();
      if (rawDec === 'terminal') {
        const notified = settlePending(sid, null);
        const cur = state.sessions[sid];
        applyAndBroadcast({
          type: 'approval_release', sessionId: sid, reason: 'terminal',
          requestId: cur && cur.permission ? cur.permission.requestId : null, ts: Date.now()
        });
        broadcast([]);
        sendJson(res, 200, { ok: true, hookNotified: notified, mode: 'terminal' });
        return;
      }
      const allow = rawDec === 'allow' || rawDec === 'approve';
      const reason = String(body.message || body.reason || (allow ? '' : 'Rejected in VigilDeck')).slice(0, 300);
      const decisionObj = allow ? { behavior: 'allow' } : { behavior: 'deny', message: reason };
      const hookNotified = settlePending(sid, decisionObj);
      applyAndBroadcast({
        type: 'approval_decision', sessionId: sid, decision: allow ? 'approve' : 'deny',
        reason: allow ? '' : reason, viaPanel: hookNotified, delivered: hookNotified, ts: Date.now()
      });
      broadcast([]);
      sendJson(res, 200, { ok: true, hookNotified, mode: allow ? 'allow' : 'deny' });
    } catch (err) {
      sendBodyError(req, res, err);
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/decision-all') {
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const allow = (body.decision || 'allow') !== 'deny';
      const list = SM.listSessions(state).filter(s => s.status === 'waiting');
      let hookNotifiedCount = 0;
      for (const s of list) {
        const decisionObj = allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'Batch rejected in VigilDeck' };
        const notified = settlePending(s.id, decisionObj);
        if (notified) hookNotifiedCount++;
        applyAndBroadcast({
          type: 'approval_decision', sessionId: s.id, decision: allow ? 'approve' : 'deny',
          viaPanel: notified, delivered: notified, ts: Date.now()
        });
      }
      broadcast([]);
      sendJson(res, 200, { ok: true, count: hookNotifiedCount, skipped: list.length - hookNotifiedCount, total: list.length, hookNotifiedCount });
    } catch (err) {
      sendBodyError(req, res, err);
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/git/diff') {
    const out = await getGitChanges(url.searchParams.get('cwd'));
    sendJson(res, out.ok ? 200 : 400, out);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/spawn') {
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const out = spawnManagedTask(body);
      sendJson(res, out.ok ? 200 : 400, out);
    } catch (err) {
      sendJson(res, 400, { ok: false, message: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/send') {
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const sid = String(body.sessionId || '');
      const text = String(body.text || '').trim();
      const info = children.get(sid);
      if (!info || info.exited || !info.canSend) {
        sendJson(res, 400, { ok: false, message: '该会话不在本机托管的可交互进程内（可能已结束或在独立终端运行）。可直接复制指令到对应终端继续。' });
        return;
      }
      const ok = sendToClaudeStdin(info.proc, text);
      if (ok) {
        applyAndBroadcast({ type: 'prompt', sessionId: sid, prompt: text, ts: Date.now() });
        pushLog(sid, text, { stream: 'user' });
      }
      sendJson(res, ok ? 200 : 400, { ok, message: ok ? '已发送给 Agent' : '发送失败：stdin 已关闭' });
    } catch {
      sendJson(res, 400, { ok: false, message: '请求格式错误' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/kill') {
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const sid = String(body.sessionId || '');
      const info = children.get(sid);
      if (info && info.proc) {
        info.killed = true;
        if (process.platform === 'win32') {
          execFile('taskkill', ['/pid', String(info.proc.pid), '/T', '/F'], { timeout: 5000 }, () => {});
        } else {
          try { info.proc.kill('SIGTERM'); } catch {}
          setTimeout(() => { try { info.proc.kill('SIGKILL'); } catch {} }, 2000);
        }
      }
      settlePending(sid, null);
      applyAndBroadcast({ type: 'idle', sessionId: sid, ts: Date.now() });
      pushLog(sid, '已被你在值更台手动停止');
      broadcast([]);
      sendJson(res, 200, { ok: true });
    } catch {
      sendJson(res, 400, { ok: false });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/reset') {
    for (const [, entry] of pendingApprovals) {
      clearTimeout(entry.timer);
      try { entry.resolve(null); } catch {}
    }
    pendingApprovals.clear();
    for (const [, info] of children) {
      try { info.killed = true; info.proc.kill(); } catch {}
    }
    children.clear();
    state = SM.createState();
    broadcast([]);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/focus') {
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const result = await focusWindow(body);
      sendJson(res, 200, result);
    } catch {
      sendJson(res, 400, { ok: false, message: '请求格式错误' });
    }
    return;
  }

  if (req.method === 'GET') {
    serveStatic(req, res, pathname);
    return;
  }

  sendJson(res, 405, { error: 'Method Not Allowed' });
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  端口 ${PORT} 已被占用。请关闭占用该端口的进程，或换个端口启动：node server.mjs --port ${PORT + 1}\n`);
  } else {
    console.error('\n  服务启动失败：' + err.message + '\n');
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  VigilDeck v0.2.1 · AI 值更台 已启动');
  console.log(`  工作台地址: http://${HOST}:${PORT}`);
  console.log(`  双向审批超时: ${APPROVAL_TIMEOUT_MS / 1000}s（超时自动退回终端确认）`);
  console.log('  仅监听本地回环 + Host/Origin 安全校验。按 Ctrl+C 停止。');
  console.log('');
});

process.on('SIGINT', () => {
  for (const [sid] of children) {
    try { children.get(sid).proc.kill(); } catch {}
  }
  process.exit(0);
});
