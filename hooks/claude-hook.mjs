// VigilDeck hook for Claude Code (dual-mode).
//  - Non-blocking events: forward to VigilDeck and exit immediately with {}.
//  - PermissionRequest: hold the HTTP connection until the user clicks Approve/Deny
//    in VigilDeck (or timeout). Returns official hookSpecificOutput JSON so Claude
//    Code allows/denies the tool without touching the terminal. On timeout or if
//    VigilDeck is not running, prints {} so Claude falls back to its normal prompt.

const port = process.env.VIGIL_PORT || '3789';
const baseUrl = `http://127.0.0.1:${port}`;

function finish(obj) {
  process.stdout.write(JSON.stringify(obj || {}));
  process.exit(0);
}

const HARD_EXIT_MS = 125000;
const hardTimer = setTimeout(() => finish({}), HARD_EXIT_MS);
if (hardTimer.unref) hardTimer.unref();

// Write/Edit permission payloads can carry a whole file, so allow a generous stdin size.
const MAX_STDIN_BYTES = 16 * 1024 * 1024;
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  raw += chunk;
  if (raw.length > MAX_STDIN_BYTES) finish({});
});
process.stdin.on('error', () => finish({}));
process.stdin.on('end', async () => {
  let parsed = {};
  try { parsed = raw.trim() ? JSON.parse(raw) : {}; } catch { finish({}); return; }

  const isPermission = (parsed.hook_event_name || parsed.hookEventName) === 'PermissionRequest';

  try {
    if (isPermission) {
      const holdMs = Number(process.env.VIGIL_APPROVAL_HOLD_MS || 70000);
      const res = await fetch(`${baseUrl}/api/hook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: raw,
        signal: AbortSignal.timeout(holdMs + 5000)
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.decision && (data.decision.behavior === 'allow' || data.decision.behavior === 'deny')) {
          clearTimeout(hardTimer);
          finish({
            hookSpecificOutput: {
              hookEventName: 'PermissionRequest',
              decision: data.decision
            }
          });
          return;
        }
      }
      clearTimeout(hardTimer);
      finish({});
      return;
    }

    await fetch(`${baseUrl}/api/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: raw,
      signal: AbortSignal.timeout(1200)
    });
  } catch {
    // Server not reachable: never block Claude Code.
  }
  clearTimeout(hardTimer);
  finish({});
});
