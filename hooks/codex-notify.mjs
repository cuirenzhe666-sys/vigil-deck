// VigilDeck notify adapter for OpenAI Codex CLI.
// Codex passes one JSON argument to the configured `notify` command.
// Example (~/.codex/config.toml):
// notify = ["node", "/abs/path/to/vigil-deck/hooks/codex-notify.mjs"]

const port = process.env.VIGIL_PORT || '3789';
const arg = process.argv[2] || '';

async function main() {
  let payload = {};
  try {
    payload = JSON.parse(arg);
  } catch {
    payload = { summary: arg };
  }
  const body = Object.assign({ type: 'codex_notify', harness: 'codex' }, payload);
  try {
    await fetch(`http://127.0.0.1:${port}/api/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(1500)
    });
  } catch {
    // Keep notify fire-and-forget; never disrupt Codex.
  }
}

main();
