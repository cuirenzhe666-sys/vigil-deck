# VigilDeck · AI 值更台

> **10 parallel agents. One approval inbox. Zero terminal-hopping.**
> **10 个 AI 同时干活，一个收件箱全管完。**

[![CI](https://github.com/cuirenzhe666-sys/vigil-deck/actions/workflows/ci.yml/badge.svg)](https://github.com/cuirenzhe666-sys/vigil-deck/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Runtime Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-blue)](package.json)
[![Version](https://img.shields.io/badge/version-v0.2.1-7c3aed)](package.json)
[![Live Demo](https://img.shields.io/badge/demo-online-22c55e)](https://cuirenzhe666-sys.github.io/vigil-deck/)

![VigilDeck 审批收件箱与代码 Diff 审查](docs/screenshot.png)

## 60 秒读懂 VigilDeck

> 同时开 8 个 Claude Code / Codex，最累的往往不是等模型，而是给 8 个终端当保姆：不知道谁停在 `Allow`，不敢不看 Diff 就批，又怕一关权限就出事。

**VigilDeck 把「审批」和「值守」收进一个本地网页，而且不改变你启动 Agent 的方式。**

| 你会遇到 | VigilDeck 怎么做 |
|---|---|
| 3 个 Agent 卡在 `Allow` 十几分钟才发现 | **审批收件箱**：谁在等、等了多久、在等什么，一屏看完；桌面通知 + 提示音主动叫你 |
| 不看代码就批准，心里发虚 | 审批卡片直接展开红绿 **Diff**（Edit / MultiEdit / Write）或 Bash 命令，看清楚再按 `A` 批准、`D` 拒绝 |
| 拒绝之后 Agent 继续瞎试 | 拒绝理由作为 `deny.message` 回传给模型，让它换方案而不是原地重试 |
| 某个 Agent 卡在报错里反复重试、悄悄烧 Token | 同一调用连续失败 3 次 → **疑似重试风暴**告警；上下文估算 ≥ 80% 预警 |
| 为了省事想关掉权限保护 | 全程只监听 `127.0.0.1`，基于官方 `PermissionRequest` Hook 双向放行；超时自动退回终端确认，**绝不静默放行** |
| 已经在 5 个终端里跑着会话，不想重启 | 一条命令装好 Hooks 就能「收编」现有终端 / IDE 里的 Claude Code 会话（自动备份、可一键卸载） |

**三条命令跑起来：**

```bash
git clone https://github.com/cuirenzhe666-sys/vigil-deck.git && cd vigil-deck
node server.mjs                 # 打开 http://127.0.0.1:3789 ，先看内置交互演示
node scripts/install-hooks.mjs  # 接入你真实终端里的 Claude Code（自动备份、可卸载）
```

**不想装任何东西？** 直接打开在线演示：<https://cuirenzhe666-sys.github.io/vigil-deck/>（纯前端 + 内置模拟数据，不连接本机，点几下就能看懂它能做什么）。

零第三方运行时依赖 · Node.js 18+ 即跑 · MIT 协议 · 100% 本地回环。**如果它帮你少切了几十次终端窗口，点个 Star 就是最好的催更。**


## English Quick Summary

VigilDeck is a local-first mission control and approval inbox for parallel **Claude Code** and **Codex** agents. It combines two workflows most tools keep separate: spawning managed agent processes from the dashboard, and adopting the Claude Code sessions **already running in your own terminals** through official Claude Code Hooks.

- **Two-way approval with inline diff:** Review `Edit` / `MultiEdit` / `Write` diffs or Bash commands in the browser, then approve (`allow`) or reject with a reason (`deny.message`) directly back to Claude Code via `PermissionRequest` hooks.
- **Safe fallback by design:** Unanswered permission requests time out (60s default, configurable) and fall back to `{}` so Claude Code resumes its normal terminal prompt. Non-blocking hook events have a 1.2s budget and always exit `0`.
- **Token burn guard:** Flags repeated tool failures (retry storms, 3 consecutive failures of the same call by default) and high context usage (`>= 80%`), with desktop notifications and Web Audio alerts.
- **Zero runtime dependencies:** Built on Node.js 18+ built-in modules only. Run `node server.mjs` — no `npm install`, Cargo, or `pnpm` required.

```bash
# Run the interactive demo (no config changes, no npm install)
node server.mjs
# Open http://127.0.0.1:3789

# Connect your real Claude Code (run in a second terminal, then restart Claude Code)
node scripts/install-hooks.mjs
```

Full English documentation is right below (expandable), followed by the complete Chinese guide.

### v0.2.1 修复记录

- **审批超时不再脱节**：超时后卡片会离开待办队列并标记「审批超时，已退回终端确认」；迟到的批准不会再把状态改成「已批准，继续执行」。没有挂起 Hook 的请求（已超时或未安装 Hook）标记为「请在终端确认」，只提供「去终端窗口确认 / 已在终端处理」。
- **快照瘦身**：编辑历史与权限输入截断到约 6KB，SSE 慢客户端跳帧；实测 3 次 300KB 写入的快照从约 1056KB 降到 23KB。
- **托管进程**：Codex 的 prompt 改走 stdin（Windows 下 `&`、`|`、`%VAR%` 与 `--version` 不再被 shell 或参数解析器误伤）；stdout 跨 chunk 行缓冲；非 0 退出码标记为「托管进程异常退出」并告警；端口被占用时给出友好提示。
- **Diff 与通知**：「代码审查」对同一文件的多次编辑改为逐条展示（编辑 #1 / #2…），不再合成与磁盘不符的假 Diff；`MultiEdit` / `NotebookEdit` 也会被记录；`Notification` 按 `notification_type` 分类，`idle_prompt` 不再生成审批卡片；提问卡片去掉无效的批准/拒绝按钮。
- **其余**：请求体超限返回 413（不再直接断连）；`/api/reset` 会结束托管子进程；上下文与 Token 数字标注为估算值。
- **已知限制**：本机 API 无鉴权（仅监听回环 + Host/Origin 校验）；`PermissionRequest` 在 `-p` 托管模式下的触发，以及 `codex exec --json` 从 stdin 读取 prompt，尚需在装有真实 CLI 的机器上验证（见 Roadmap）。


<details>
<summary><b>English Full README</b></summary>

## VigilDeck — Approval Inbox & Burn Guard for Parallel Coding Agents

Running 3 to 10 parallel Claude Code or Codex sessions turns you into a full-time terminal tab switcher: some agents sit idle waiting for `Allow`, others silently loop on a failing command and burn tokens, and the temptation to use `--dangerously-skip-permissions` undermines your security model.

VigilDeck gives you **one local approval inbox without disabling permissions**.

### Why VigilDeck?

1. **Two ways to run agents, in one place**
   - **Managed tasks:** Spawn local child processes directly from the web UI (`N` or "New Agent Task"):
     - Claude Code: `claude -p --input-format stream-json --output-format stream-json --verbose` (interactive `stream-json` stdin, supports follow-up messages from the browser).
     - Codex: `codex exec --json` with the prompt written to stdin (JSONL event output, one-shot process; the prompt never touches the Windows shell or argv).
     - Custom: arbitrary shell command via `cmd.exe /c` or `sh -c`.
   - **Adopt existing terminals:** Install Claude Code Hooks once and VigilDeck sees sessions **already running in any external terminal, IDE, or tmux pane** — not just sessions launched by the dashboard.
2. **Real two-way permission approvals, with context**
   - Uses Claude Code's official `PermissionRequest` hook protocol. Clicking Approve or Reject in VigilDeck resolves the pending HTTP request held by the hook process, which writes the official `hookSpecificOutput` decision JSON to stdout.
   - `Edit`, `MultiEdit`, and `Write` requests render an **inline red/green diff preview** (expandable past 24 lines). `Bash` shows a terminal command block. Questions show their options.
   - Add a **rejection reason** — it is returned in `decision.message` so the agent can adjust its plan instead of blindly retrying.
   - Prefer the terminal? Click **Return to terminal** (or let it time out) and Claude Code shows its native prompt as usual.
3. **Token burn guard & proactive alerts**
   - Retry storm detection when the exact same tool call fails 3 times in a row (`STREAK_THRESHOLD = 3`), alerting once per episode and clearing on recovery.
   - Context usage warning when crossing 80% (usage and token counters are heuristic estimates derived from hook payloads unless reported by the harness).
   - Browser system notifications (Notification API), synthesized Web Audio chimes (no audio assets), and an oldest-first approval queue.
4. **Zero dependencies, local-first**
   - Pure Node.js built-ins (`node:http`, `node:fs`, `node:child_process`) and vanilla HTML/CSS/JS.
   - No `npm install`, no Rust toolchain, no cloud relay, no telemetry. Binds to `127.0.0.1` by default.

### Interface Tour (v0.2)

Fixed left navigation with four views, a command palette (`Ctrl/Cmd+K`), and a "New Agent Task" dialog (`N`, with `cwd`, label/branch, prompt template chips, and harness picker):

- **Approval Inbox (default home):** Left queue ("To Handle") with tags (code edit / command permission / question / retry storm) and wait times; right review pane with inline diffs, command blocks, reject-reason input, batch approve, and "Return to terminal". Shortcuts: `J`/`K` navigate, `A` approve, `D` reject.
- **Task Board:** Four swimlanes — To Handle / Working / Ready for Review / Idle — with card quick actions and diff entry points.
- **Session Monitor (Fleet):** KPI stats, filter/search, session card grid, and demo scenario injection controls (approval surge, retry storm, context critical, all done, reset).
- **Code Review (Changes):** Session picker and data-source switch between **session edit history** and **live Git diff** (tracked modifications plus untracked new files via `git status --porcelain -uall` and unified diff). Left file list with `M/A/D` and `+/-` stats; right syntax-highlighted unified diff reader; bottom feedback box that writes directly to a managed, interactive Claude process's stdin, or copies to clipboard and helps focus the window for non-interactive sessions.
- **Detail Drawer:** Three tabs — **Overview / Code Changes / Run Logs** (similar to claude-squad's Preview/Diff toggle). Run Logs streams managed subprocess stdout/stderr in real time, lets you send follow-up instructions to interactive managed Claude sessions, or stop the process (`/api/kill`).
- **Themes, Notifications & Deep Links:** Dark/light theme (`T`), system notifications and Web Audio sounds, and direct URLs such as `http://127.0.0.1:3789/?view=board`, `?view=changes`, and `?view=fleet&demo=action`.

### Comparison with Other Tools

Star counts are approximate figures checked at the time of writing, listed only to indicate community scale. Competitors are excellent tools with different priorities; this table focuses on architectural fit rather than declaring a single winner.

| Capability | VigilDeck (v0.2.1) | t3code (~111k stars) | vibe-kanban (~29k stars) | claudecodeui (~15k stars) | claude-squad (~9k stars) |
|---|---|---|---|---|---|
| Primary form | Local web mission control + Hooks | Cross-device web GUI for agent sessions | Kanban task orchestrator + workspaces | Web/mobile chat UI + terminal | Terminal TUI multiplexer |
| Spawn & manage new agent tasks | Yes (Claude, Codex, custom commands) | Yes | Yes (core workflow) | Yes | Yes (tmux sessions) |
| Adopt Claude Code sessions already running in external terminals | Yes, via official Hooks | Primarily GUI-managed/connected sessions | Primarily board-spawned tasks | Primarily sessions started/resumed in UI | Primarily TUI-spawned tmux instances |
| Web approval of Hook `PermissionRequest` | Yes (`allow` / `deny` JSON to hook) | Built-in session approval flow (not external-terminal Hook adoption) | Built-in task/agent approval flow | Built-in session permission UI | In-terminal confirmation |
| Rejection reason returned to agent | Yes (`decision.message`) | Supported in session chat flows | Supported via follow-up/feedback flows | Supported in session chat | Manual terminal input |
| Timeout fallback to terminal prompt | Yes (server timeout -> `{}` -> native prompt) | N/A (not a blocking external Hook) | N/A (not a blocking external Hook) | N/A (not a blocking external Hook) | N/A (native TUI/terminal flow) |
| Inline diff inside permission approval | Yes (`Edit` / `MultiEdit` / `Write`) | Diff review views available | Diff review & inline comments available | Git/diff views available | Diff preview tab |
| Git diff review + feedback back to agent | Yes (session edits + live Git diff incl. untracked files; stdin send for interactive managed Claude, clipboard/focus otherwise) | Session-focused workflow | Yes (inline comments on diffs, PR flow) | Git management & file views | Diff preview tab; feedback via terminal |
| Retry-storm & context burn guard | Yes (streak >= 3 failures, context >= 80%) | Not the core focus | Not the core focus | Not the core focus | Not the core focus |
| Git worktree isolation per task | Not yet (Roadmap) | Session/workspace dependent | Yes (independent branch/worktree workspaces) | No built-in worktree orchestration | Yes (tmux + git worktree) |
| One-click merge / PR | Not yet (Roadmap) | Not the core focus | Yes (PR creation & merge workflow) | Git management in UI | Manual git workflow |
| Startup footprint | Node 18+ built-ins only; zero `npm install` / build | Node/web app install | Rust toolchain + pnpm build (or prebuilt release) | Node app install | Binary + tmux environment |
| License | MIT | MIT | Apache-2.0 | AGPL-3.0 | AGPL-3.0 |

Repository links:
[pingdotgg/t3code](https://github.com/pingdotgg/t3code) ·
[BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban) ·
[siteboon/claudecodeui](https://github.com/siteboon/claudecodeui) ·
[smtg-ai/claude-squad](https://github.com/smtg-ai/claude-squad)

**Where VigilDeck fits best:** You already run Claude Code in your own terminals and want browser-based Hook approval without changing your workflow — and you also want a one-click local task launcher, token burn guard, and a zero-install Node.js binary-free setup. If you need git worktree isolation per task and one-click PR merging today, vibe-kanban or claude-squad are more mature in that specific workflow.

### Quick Start (30 Seconds, Zero `npm install`)

Requirement: **Node.js 18+**. All state and code stay on your machine.

#### Option 1 — Try the interactive demo (touches no config files)

```bash
git clone https://github.com/cuirenzhe666-sys/vigil-deck.git
cd vigil-deck
node server.mjs
```

Open `http://127.0.0.1:3789` and switch to demo mode (or use the Fleet view's scenario controls). In demo mode, newly spawned tasks simulate a full lifecycle: working -> permission request -> inline diff -> completion. Useful deep links:

- `http://127.0.0.1:3789/?view=board`
- `http://127.0.0.1:3789/?view=changes`
- `http://127.0.0.1:3789/?view=fleet&demo=action`

#### Option 2 — Connect your real Claude Code

In two terminals:

```bash
# Terminal 1: start VigilDeck (default http://127.0.0.1:3789)
node server.mjs

# Terminal 2: install Claude Code hooks into ~/.claude/settings.json
# Creates a timestamped .bak backup, preserves your existing hooks, and is idempotent
node scripts/install-hooks.mjs
# Equivalent to: npm run hooks:install
```

Then:

1. **Restart Claude Code** so it reloads `~/.claude/settings.json`.
2. Open `http://127.0.0.1:3789` and switch from demo mode to live/real monitoring.
3. Trigger any tool call that requires permission. The request appears in **Approval Inbox**; approving or rejecting in the browser takes effect directly in Claude Code.

Uninstall cleanly (removes only VigilDeck's hooks and keeps all your own hooks/settings):

```bash
node scripts/install-hooks.mjs --uninstall
# Equivalent to: npm run hooks:uninstall
```

The installer registers 7 events: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Notification`, `PermissionRequest` (settings timeout `80`s), and `Stop` (all other registered events timeout `5`s). Pass `--settings <path>` to target a custom settings file.

#### Custom port and approval timeouts

| Variable / flag | Default | Meaning |
|---|---|---|
| `VIGIL_PORT` (or `--port`) | `3789` | Server listen port. Hook scripts read `VIGIL_PORT` from the environment **where Claude Code runs** (the installer does not bake a port into the command). |
| `VIGIL_HOOK_TIMEOUT_MS` | `60000` | Server-side maximum time `/api/hook` holds a `PermissionRequest` before returning `decision: null` (falls back to terminal). |
| `VIGIL_APPROVAL_HOLD_MS` | `70000` | Client-side hook script wait target; fetch abort is `holdMs + 5000` (75s default). Keep this slightly above `VIGIL_HOOK_TIMEOUT_MS`. |
| `VIGIL_HOST` (or `--host`) | `127.0.0.1` | Bind address. Keep loopback unless you understand the network exposure (see Security). |

```bash
# macOS / Linux example: use port 3790 and 90s server-side approval timeout
VIGIL_PORT=3790 VIGIL_HOOK_TIMEOUT_MS=90000 node server.mjs

# Start Claude Code with the matching port in its environment
VIGIL_PORT=3790 claude
```

Windows PowerShell:

```powershell
$env:VIGIL_PORT = "3790"; node server.mjs
# In the terminal where you launch Claude Code:
$env:VIGIL_PORT = "3790"; claude
```

#### Codex CLI integration

- **Managed tasks:** Choose **Codex** in "New Agent Task" (`N`) to run `codex exec --json` (prompt via stdin) in your chosen `cwd` and stream logs into the detail drawer. Because `codex exec` is spawned as a non-interactive one-shot run, follow-up stdin is not supported for it; use a new task or send feedback to your own terminal.
- **External terminal notifications:** Add Codex's official `notify` callback to `~/.codex/config.toml` (use your absolute path; forward slashes recommended on Windows):

  ```toml
  notify = ["node", "C:/path/to/vigil-deck/hooks/codex-notify.mjs"]
  ```

  `codex-notify.mjs` forwards `agent-turn-complete` payloads to `/api/event` with a 1.5s fire-and-forget timeout. It reports turn completion only; Codex mid-run permission prompts in external terminals still need to be confirmed in that terminal.

### How Two-Way Approval Works

```mermaid
sequenceDiagram
    autonumber
    participant CC as Claude Code
    participant HK as claude-hook.mjs (child process)
    participant SV as server.mjs (127.0.0.1:3789)
    participant UI as VigilDeck Web UI

    rect rgb(35, 45, 60)
        note over CC,UI: Non-blocking events (SessionStart, PreToolUse, PostToolUse, etc.)
        CC->>HK: Hook JSON on stdin
        HK->>SV: POST /api/event (1.2s timeout)
        SV-->>HK: 200 { ok: true } (or timeout)
        SV-->>UI: SSE event: state (/api/stream)
        HK-->>CC: stdout {} and exit code 0 (never blocks)
    end

    rect rgb(30, 52, 45)
        note over CC,UI: Blocking two-way approval (PermissionRequest)
        CC->>HK: PermissionRequest JSON on stdin
        HK->>SV: POST /api/hook (held open; fetch abort ~75s)
        SV->>SV: pendingApprovals.set(sessionId, resolve + timer)
        SV-->>UI: SSE event: state (session -> waiting)
        alt Approved / Rejected in VigilDeck (or Return to terminal)
            UI->>SV: POST /api/decision { sessionId, decision: allow|deny|terminal, message }
            SV->>SV: settlePending() clears timer and resolves HTTP response
            SV-->>HK: 200 { decision: { behavior: "allow" } } / { behavior: "deny", message } / { decision: null }
        else Timeout (default 60s, VIGIL_HOOK_TIMEOUT_MS)
            SV->>SV: timer fires, removes entry from pendingApprovals
            SV-->>HK: 200 { decision: null }
        end
        alt allow or deny returned by server
            HK-->>CC: stdout hookSpecificOutput { hookEventName: "PermissionRequest", decision } (exit 0)
        else decision is null, server offline, or error
            HK-->>CC: stdout {} (exit 0 -> Claude Code shows native terminal prompt)
        end
    end
```

A successful panel decision produces this exact stdout payload from `hooks/claude-hook.mjs` (no `permissionDecision` wrapper — it follows the official `PermissionRequest` schema):

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PermissionRequest",
    "decision": {
      "behavior": "deny",
      "message": "Too risky: please use a temporary directory instead"
    }
  }
}
```

Timeout layering (designed so the server's fallback fires before the hook client or Claude Code gives up):

`server VIGIL_HOOK_TIMEOUT_MS (60s)` < `hook fetch abort (VIGIL_APPROVAL_HOLD_MS + 5s = 75s)` < `Claude Code settings timeout (80s)` < `hook hard-exit guard (125s)`.

### Security Model

An approval tool can execute shell commands on your machine, so local security boundaries matter:

- **Loopback-only by default:** Binds to `127.0.0.1`. Devices on your Wi-Fi/LAN cannot reach it in the default configuration.
- **Host header allowlist (anti DNS rebinding):** Every request (GET and POST) must carry a `Host` header whose hostname is `127.0.0.1`, `localhost`, or `::1`; anything else gets HTTP 403. A malicious website pointing its domain at `127.0.0.1` cannot read or drive the dashboard via DNS rebinding.
- **CSRF / cross-site write protection on POST:** Requests with `Sec-Fetch-Site: cross-site` are rejected with 403. If an `Origin` header is present, its hostname must be loopback (`127.0.0.1` / `localhost` / `::1`) and syntactically valid; otherwise 403. This stops a random tab in your browser from silently clicking "Approve" on your agent.
  - Honest boundary: like most local dev servers, VigilDeck has no user auth token, so requests *without* an `Origin` header (e.g. `curl`, local CLI tools, or local malware already running as your user) are not blocked by Origin checks. These protections specifically defend against web-browser cross-site attacks.
- **Fail-open to Claude's native prompt, never to auto-approval:** On timeout, unreachable server, invalid JSON, oversized stdin (`> 16MB` guard), or explicit "Return to terminal", the hook exits with code `0` and prints `{}`. Claude Code treats `{}` as "no hook decision" and falls back to its standard permission prompt — never an implicit allow.
- **Non-blocking telemetry:** Non-permission events abort after 1.2s and always exit `0` with `{}`, so VigilDeck being down never stalls your agent.
- **Safe settings installer:** Creates a timestamped `.bak.<timestamp>` copy before writing, merges idempotently, preserves non-VigilDeck hooks and settings, aborts without modifying anything if the existing file is invalid JSON, and removes only VigilDeck entries on `--uninstall`.
- **Static file & command safety:** Static serving rejects any path segment starting with `.` (dotfiles like `.git/config` and `.env`), blocks `.gitignore`, and prevents path traversal outside the repo root. Request bodies are capped at 1MB by default, 16MB for `/api/hook` and `/api/event` because Write/Edit payloads carry whole files. Window focusing (`focusWindow`) passes match strings via environment variables (`VIGIL_LABEL`, `VIGIL_PID`) on Windows PowerShell and as positional arguments to `osascript` on macOS, avoiding shell command interpolation.

### REST & SSE API Reference

All endpoints live on the local server and share the Host/Origin/`Sec-Fetch-Site` checks above.

| Method & path | Purpose |
|---|---|
| `GET /api/health` | Liveness + version (`0.2.1`) |
| `GET /api/state` | Full session snapshot + `pendingCount` |
| `GET /api/stream` | Server-Sent Events stream (`event: state`, 25s heartbeat) |
| `POST /api/hook` | Claude Hook ingress; non-`PermissionRequest` returns immediately, `PermissionRequest` waits in `pendingApprovals` |
| `POST /api/event` | Generic event ingress (including Codex `notify`) |
| `POST /api/decision` | Resolve one approval: `{ sessionId, decision: "allow" \| "deny" \| "terminal", message }` |
| `POST /api/decision-all` | Batch decision for all currently `waiting` sessions (`allow` or `deny`) |
| `GET /api/git/diff?cwd=...` | Live unified diff for tracked + untracked files (skips binary and >1MB untracked files) |
| `POST /api/spawn` | Spawn managed task: `{ harness: "claude-code" \| "codex" \| "custom", cwd, prompt, label, branch }` |
| `POST /api/send` | Write a follow-up user message to an interactive managed Claude process's stdin |
| `POST /api/kill` | Stop a managed subprocess tree (`taskkill /T /F` on Windows, SIGTERM -> SIGKILL on POSIX) |
| `POST /api/focus` | Best-effort focus of an external terminal window (Windows Win32 via PowerShell, macOS AppleScript) |
| `POST /api/reset` | Reset in-memory session state |

### Keyboard Shortcuts

| Key | Action |
|---|---|
| `J` / `K` | Select next / previous item in Approval Inbox |
| `A` | Approve selected permission request |
| `D` | Reject selected permission request |
| `N` | Open "New Agent Task" dialog |
| `Ctrl` / `Cmd` + `K` | Open command palette |
| `O` | Open detail drawer for the selected session |
| `Enter` | Trigger primary action for the current selection / view |
| `M` | Switch demo / live monitoring mode |
| `T` | Toggle dark / light theme |
| `Esc` | Close dialog, command palette, or detail drawer |
| `?` | Show keyboard shortcut help |

### Tests & CI

```bash
npm test   # runs node --test
```

The suite runs 4 test files covering the state machine, diff algorithm, two-way approval protocol (allow, deny with reason, timeout fallback, Host/Origin/`Sec-Fetch-Site` guards, live git diff endpoint), hook installer idempotency/backup/uninstall, real hook subprocesses, and end-to-end SSE streaming.

GitHub Actions runs `npm test` on a full matrix of **Windows + Ubuntu** (`windows-latest`, `ubuntu-latest`) x **Node 20 and 22**.

### Roadmap

**Shipped:**

- [x] Two-way `PermissionRequest` approve / deny with rejection reason pass-back and timeout fallback
- [x] Inline diff previews for permission approvals (`Edit` / `MultiEdit` / `Write`)
- [x] Code Review (Changes) view with session edits and live Git diff (including untracked files)
- [x] Task board view with four swimlanes
- [x] Managed subprocess spawning (Claude Code stream-json / Codex JSON / custom), live logs, follow-up input, and kill
- [x] Command palette, keyboard shortcuts, themes, notifications, and scenario demo controls
- [x] Automated test suite and GitHub Actions CI matrix

**Not yet shipped (honest backlog):**

- [ ] Automatic **git worktree** isolation per task, one-click merge, and PR creation
- [ ] Exact token `usage` extraction from Claude Code transcript files (current token/context numbers are estimates)
- [ ] Electron / Tauri desktop tray app with launch-at-login and global summon hotkey
- [ ] Harness adapters for OpenCode and Gemini CLI
- [ ] Secure LAN pairing for mobile access (current default is strictly loopback-only)

### Contributing & License

Issues and PRs are welcome — especially around worktree isolation, additional harness adapters, and packaging. For local development you only need Node.js 18+ (`npm test` to verify).

If VigilDeck saves you from terminal-hopping, a **Star** helps other developers discover it and directly supports continued work on git worktree isolation and the tray desktop edition.

[MIT](LICENSE) © cuirenzhe666-sys

</details>

---

## 痛点：你不是在写代码，你是在给 8 个终端当保姆

同时并行跑 3～10 个 **Claude Code / Codex**，最折磨人的往往不是模型写得慢，而是人的注意力被切得粉碎：

- **切窗口切到失忆**：切了 8 个终端标签页，才发现 3 个 Agent 十几分钟前就停在 `Allow` 提示上干等；
- **看不清就敢批，不看又过不去**：不看改了哪几行代码就按 `y`，心里发虚；逐个打开文件核对，又慢得离谱；
- **被逼着关掉安全保护**：为了不被频繁打断，忍不住想用 `--dangerously-skip-permissions` —— 代价是 Agent 跑 `rm -rf` 或改乱文件时没有任何拦截；
- **后台悄悄烧穿 Token**：一个 Agent 卡在同一个报错命令里反复重试，上下文越滚越大，等你切过去看时额度已经烧掉一大截。

**VigilDeck（AI 值更台）让你在保留权限保护的前提下，把审批和验收收拢到一个页面。** 它跑在你本机，不用关权限、不用上云，也不用换掉你熟悉的终端工作习惯。

---

## 首屏亮点与四大核心能力

### 四个一句话亮点

1. **两种用法通吃**：既能面板里点一下拉起新的托管 Agent 进程，也能通过官方 Hooks「收编」你已经在各个独立终端、IDE 标签页里跑着的 Claude Code 会话。
2. **双向审批 + 拒绝理由回传**：基于官方 `PermissionRequest` 协议，网页点批准/拒绝直接作用于真实 Claude Code；拒绝理由作为 `deny.message` 回传给模型；超时自动退回终端确认，绝不卡死。
3. **防 Token 烧穿哨兵**：盯住「重试风暴」和上下文膨胀（连续相同调用失败 ≥ 3 次触发卡死告警、上下文估算 ≥ 80% 预警），配合桌面通知、合成提示音和置顶审批队列主动叫你。
4. **零第三方运行时依赖**：只用 Node 18+ 自带模块，克隆下来 `node server.mjs` 秒开。不需要 `npm install`，不需要 Cargo/Rust，也不需要 pnpm。

### 1. 双向审批放行 + 内联代码 Diff 审批

不再是「网页亮个红点，还得切回终端打字批准」的半成品监控：

- **批准直达 Claude Code**：Hook 子进程把 `PermissionRequest` POST 到 `/api/hook` 并挂起 HTTP 连接；你在网页点批准（或按 `A`），服务端通过 `pendingApprovals` 唤醒挂起请求，Hook 收到后向 stdout 输出官方 `hookSpecificOutput.decision` JSON，Claude Code 立即放行该工具调用。
- **Edit / MultiEdit / Write 内联 Diff**：审批面板直接内联展示红绿代码 Diff 预览（超过 24 行可一键展开），看清每一行增删再决定批不批。
- **Bash 命令块与提问选项**：命令权限显示清晰的终端命令块；提问类请求展示问题与选项内容。
- **拒绝并附理由**：在「拒绝理由」输入框里写「别改 lock 文件」「用临时目录重试」，拒绝时通过 `decision.message` 回传给 Agent，让它换方案而不是原地重试。
- **一键退回终端**：拿不准想自己看现场？点「退回终端确认」立即释放挂起的 Hook（返回 `decision: null`），Claude Code 恢复原生的终端确认提示。

### 2. 审批收件箱与批量秒批

左侧固定导航默认就是**审批收件箱**（Approval Inbox）：

- **「待我处理」队列**：按等待时长排序，带「代码修改 / 命令权限 / 提问 / 重试风暴」类型标签和实时等待计时，最急的事永远在最上面。
- **大审查面板**：左选右审，不用来回弹窗。快捷键 `J` / `K` 上下选择、`A` 批准当前项、`D` 拒绝当前项。
- **批量处理**：支持「全部批准」批量放行（服务端 `/api/decision-all` 会把所有处于 `waiting` 的会话一并结算，并统计实际唤醒了多少个挂起的 Hook）。
- **主动提醒**：浏览器系统桌面通知（Notification API）+ Web Audio 实时合成的提示音（无需音频文件），Agent 叫你时不再靠缘分。

> 提醒：Token 计数与上下文占用比例在缺少 Harness 原生上报时由 Hook 载荷启发式估算（代码见 `src/shared/state-machine.js`），用于趋势预警而非精确计费。精确 `usage` 转录提取已列入 Roadmap。

### 3. 代码审查（Changes）与修改意见直达 Agent

在左侧导航进入「代码审查」视图，或在详情抽屉切到「代码改动」Tab：

- **双数据源切换**：会话选择器旁可切换「会话内代码编辑」（按会话聚合 `Edit`/`Write` 历史，合并同一文件多次修改）与真实模式下的「实时 Git Diff」。
- **实时 Git Diff 不漏新文件**：服务端读取 `git diff HEAD`（不可用时回退 `git diff`），并解析 `git status --porcelain=v1 -uall`，把**未跟踪的新文件**也合成为标准新增文件 patch（自动跳过二进制和超过 1MB 的文件）。
- **专业 Diff 阅读器**：左侧变更文件列表（`M` / `A` / `D` 状态与 `+/-` 增删行数），右侧语法高亮的 unified diff。
- **修改意见闭环**：底部「把修改意见发给 Agent」输入框 —— 对支持交互的托管 Claude Code 进程，直接作为 `stream-json` 用户消息写入子进程 stdin（`/api/send`）；对 Codex `exec` 一次性任务、自定义命令或非托管的外部终端会话，自动复制到剪贴板并协助切回对应窗口手动发送，不假装发出去。

![VigilDeck 代码审查与 Git Diff](docs/changes.png)

### 4. 任务看板与托管进程派发

- **任务看板（四列泳道）**：「待我处理 / 执行中 / 待验收 / 空闲待命」四列一目了然，卡片提供快捷操作和 Diff 入口。

  ![VigilDeck 任务看板](docs/board.png)

- **顶栏「新建 Agent 任务」（快捷键 `N`）**：弹窗中选择 Claude Code / Codex / 自定义命令，填写工作目录 `cwd`（支持 `~` 展开）、标签/分支和 Prompt（内置预置模板 chips 一键填充）。
- **真实托管子进程（`spawnManagedTask`）**：
  - Claude Code 以 `claude -p --input-format stream-json --output-format stream-json --verbose` 启动（Windows 下调用 `claude.cmd`），通过 stdin 持续发送 `type: "user"` 消息，因此支持后续追问和修改意见直发；stdout 中的 `assistant` 文本、`tool_use` 和 `result` 会被解析成实时动作和日志。
  - Codex 以 `codex exec --json` 启动（prompt 走 stdin，不经过 Windows shell），并解析 JSONL 输出；自定义命令通过 `cmd.exe /c`（Windows）或 `sh -c`（macOS/Linux）执行。
- **详情抽屉 3 个 Tab**：「概览 / 代码改动 / 运行日志」（类似 Claude Squad 的 Preview / Diff 切换）。「运行日志」实时滚动托管进程的终端输出，可直接追加指令或点「停止」结束进程（`/api/kill`，Windows 用 `taskkill /pid ... /T /F` 清理进程树，POSIX 先 SIGTERM 后 SIGKILL）。

### 其余界面细节：会话监控、告警演示与直达链接

「会话监控」视图提供 KPI 统计、关键词筛选/搜索、会话卡片网格，以及演示场景注入控制（**审批潮、重试风暴、上下文告急、全部完成、重置**）。演示模式下点击「新建 Agent 任务」也会立即生成模拟任务，完整跑通「干活 → 请求权限 → 完成出 Diff」流程，适合不写一行真实代码就录屏或评估交互。

![并发审批潮与防重试烧穿告警](docs/screenshot-action.png)

也可以直接用 URL 参数直达对应演示场景（无需手动点菜单）：

- `http://127.0.0.1:3789/?view=board` —— 直达任务看板
- `http://127.0.0.1:3789/?view=changes` —— 直达代码审查
- `http://127.0.0.1:3789/?view=fleet&demo=action` —— 直达会话监控并注入告警场景

---

## 竞品对比：VigilDeck 的生态位在哪里

Star 数为查询时的约数，仅作社区规模参考。这些项目都非常优秀，只是解决的问题和交互入口不同：

| 维度 | VigilDeck（v0.2.1） | [t3code](https://github.com/pingdotgg/t3code)（约 11.1 万 Star） | [vibe-kanban](https://github.com/BloopAI/vibe-kanban)（约 2.9 万 Star） | [claudecodeui](https://github.com/siteboon/claudecodeui)（约 1.5 万 Star） | [claude-squad](https://github.com/smtg-ai/claude-squad)（约 9 千 Star） |
|---|---|---|---|---|---|
| 核心定位 | 本地审批收件箱 + 防烧穿哨兵 + 双模式值更台 | 跨电脑/手机接管 Claude Code、Codex 会话 GUI | 看板派发任务、隔离工作区与 PR 合并 | Web/移动端聊天界面、终端与 Git 管理 | 终端 TUI 多实例管理（tmux + worktree） |
| 面板内托管新建 Agent 任务 | 支持（Claude stream-json / Codex exec / 自定义命令） | 支持（GUI 托管会话） | 支持（看板任务派发为核心） | 支持（Web 会话内发起） | 支持（tmux 托管实例） |
| 收编独立终端里已运行的 Claude Code | 支持（官方 Hooks 上报，含权限请求） | 以面板/远程接管的会话为主 | 以看板派发的任务为主 | 以 UI 内启动/恢复的会话为主 | 以 TUI 启动的 tmux 实例为主 |
| 网页直接审批 Hook 权限（`allow`/`deny`） | 支持（官方 `PermissionRequest` 回包） | 内置会话权限交互（非外部终端 Hook 挂起） | 内置任务/会话审批流 | 内置会话权限交互 UI | 在终端/TUI 内确认 |
| 拒绝理由回传给 Agent | 支持（`decision.message` 直达 Hook） | 在会话对话流中支持追问反馈 | 支持 Diff inline comments / 追加指令 | 在会话对话流中支持反馈 | 需在对应终端手动输入 |
| 审批超时自动退回终端 | 支持（默认 60s 返回 `{}`，恢复原生终端提示） | 不涉及（非外部 Hook 挂起架构） | 不涉及（非外部 Hook 挂起架构） | 不涉及（非外部 Hook 挂起架构） | 不涉及（原生终端流程） |
| 审批面板内联代码 Diff | 支持（`Edit` / `MultiEdit` / `Write` 审批时直接显示） | 提供会话 Diff 视图 | 提供 Diff 审查与 inline comments | 提供文件/Git Diff 视图 | 提供 Preview / Diff Tab |
| Git Diff 审查与意见回传 | 支持（会话改动 + 实时 Git Diff 含未跟踪文件；交互式托管 Claude 直发 stdin，其他复制并协助聚焦窗口） | 偏会话托管与协作，非看板 Diff 审查定位 | 支持（Diff inline comments 发回 Agent） | 提供 Git 管理与 Diff 查看 | Diff Tab 预览，意见经终端回传 |
| 防重试烧 Token / 上下文预警哨兵 | 支持（同调用连败 ≥ 3 次告警、上下文 ≥ 80% 预警、通知+音效） | 非核心定位 | 非核心定位 | 非核心定位 | 非核心定位 |
| Git Worktree 隔离每个任务 | 暂不支持（见 Roadmap） | 视会话/工作区配置而定 | 支持（独立分支工作区） | 无内建 worktree 编排 | 支持（tmux + git worktree） |
| 一键合并 / PR | 暂不支持（见 Roadmap） | 非核心定位 | 支持（PR 创建与合并流程） | 内置 Git 管理操作 | 需手动 Git 流程 |
| 零第三方依赖启动体验 | 仅需 Node 18+，`node server.mjs` 直跑，无需 install/编译 | 需安装 Node Web 应用及依赖 | 需 Rust 工具链 + pnpm 构建（或使用预编译版本） | 需安装 Node 应用及依赖 | 需二进制程序与 tmux 环境 |
| 开源协议 | MIT | MIT | Apache-2.0 | AGPL-3.0 | AGPL-3.0 |

**一句话选型建议**：

- 想要「每个任务独立 git worktree + 一键提 PR 合并」，且能接受 Rust + pnpm 构建或下载对应发行版：**vibe-kanban** 在这条链路上非常成熟。
- 想要终端里的 tmux/worktree 多实例隔离：**claude-squad** 很纯粹；想要跨手机接管会话 GUI 可以看 **t3code**；想要完整 Web 聊天 + Shell + 文件树体验可以看 **claudecodeui**。
- 如果你的痛点是「**我已经在好几个终端里跑着 Claude Code，不想改变启动方式，又想在一个网页里看着 Diff 批权限、写拒绝理由、防止后台死循环烧 Token，最好下载下来不装依赖就能跑**」——这就是 VigilDeck 专门占的位置。

---

## 30 秒快速上手

唯一前置要求：本机安装 **Node.js 18 或更高版本**（运行时零第三方依赖，克隆后**不需要**执行 `npm install`）。接真实 Claude Code 另需本机已安装 `claude` CLI。

### 方式一：零配置体验交互演示（不碰任何本机配置）

```bash
git clone https://github.com/cuirenzhe666-sys/vigil-deck.git
cd vigil-deck
node server.mjs
# 也可以执行 npm start，等价于 node server.mjs
```

浏览器打开 `http://127.0.0.1:3789`（访问 `/` 会 302 跳转到 `/web/index.html`）。切换到演示模式即可体验模拟会话；点右上角「新建 Agent 任务」（`N`）在演示模式下会立即生成一个跑完整生命周期的模拟任务。也可以去「会话监控」点「审批潮」「重试风暴」「上下文告急」测试告警链路。

### 方式二：接入真实 Claude Code（两条命令）

开两个终端，在项目目录分别执行：

```bash
# 终端 1：启动值更台（监听 127.0.0.1:3789）
node server.mjs

# 终端 2：安装官方 Hooks 到 ~/.claude/settings.json（自动备份、幂等、保留你自己的 Hooks）
node scripts/install-hooks.mjs
# 等价于 npm run hooks:install
```

然后完成两步生效：

1. **重启 Claude Code**（退出当前 `claude` 会话并重新打开），让它重新加载 `~/.claude/settings.json`。
2. 浏览器打开 `http://127.0.0.1:3789`，切到**实时/真实监控模式**（非演示模拟数据）。之后在 Claude Code 里触发一个需要权限的工具调用，就能在「审批收件箱」里看到 Diff 并直接点批准/拒绝。

卸载同样只需一条命令（只删除指向 `claude-hook.mjs` 的 Hook 配置，你自己原有的 Hook 和 `model` 等配置原样保留）：

```bash
node scripts/install-hooks.mjs --uninstall
# 等价于 npm run hooks:uninstall
```

补充说明：

- 安装器共写入 7 个官方 Hook 事件：`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Notification`、`PermissionRequest`、`Stop`。其中 `PermissionRequest` 的 Claude Code 侧 `timeout` 设为 **80 秒**，其余事件为 **5 秒**。
- 如需指定其他配置文件测试，可加 `--settings /path/to/settings.json`。

### 自定义端口与审批超时（`VIGIL_PORT` / `VIGIL_HOOK_TIMEOUT_MS`）

| 环境变量 / 参数 | 默认值 | 作用与注意点 |
|---|---|---|
| `VIGIL_PORT`（或启动参数 `--port`） | `3789` | 服务端监听端口。**注意**：安装器写入 settings 的命令不硬编码端口；`claude-hook.mjs` 每次运行时读取自身环境变量 `VIGIL_PORT`，所以自定义端口时要保证**运行 Claude Code 的终端环境**里也有同一个 `VIGIL_PORT`。 |
| `VIGIL_HOOK_TIMEOUT_MS` | `60000`（60s） | 服务端挂起 `PermissionRequest` 等待人工审批的最长时间，超时后返回 `decision: null` 让 Hook 输出 `{}` 回退终端。 |
| `VIGIL_APPROVAL_HOLD_MS` | `70000`（70s） | Hook 子进程 HTTP 等待预算基准（实际 `AbortSignal.timeout` 为 `holdMs + 5000`，默认 75s）。修改服务端超时时保持它大于 `VIGIL_HOOK_TIMEOUT_MS` 即可。 |

macOS / Linux：

```bash
# 服务端使用 3790 端口、90 秒审批超时
VIGIL_PORT=3790 VIGIL_HOOK_TIMEOUT_MS=90000 node server.mjs

# 启动 Claude Code 的终端里带上相同端口（也可以先 export VIGIL_PORT=3790）
VIGIL_PORT=3790 claude
```

Windows PowerShell：

```powershell
# 终端 1：启动服务端
$env:VIGIL_PORT = "3790"; $env:VIGIL_HOOK_TIMEOUT_MS = "90000"; node server.mjs

# 终端 2：启动 Claude Code（Hook 子进程会继承该环境变量）
$env:VIGIL_PORT = "3790"; claude
```

### 接入 Codex CLI

VigilDeck 对 Codex 有两种支持方式，适用边界说清楚：

1. **面板托管派发**：在「新建 Agent 任务」（`N`）里选 **Codex**，VigilDeck 会在指定 `cwd` 执行 `codex exec --json`（prompt 通过 stdin 传入），把 JSONL 输出解析进「运行日志」并展示任务状态。由于该进程是一次性执行（`canSend: false`），运行日志页的续发指令接口不会对它开放；需要追加任务请新建托管任务或在对应终端操作。
2. **收编外部终端的 Codex 完成通知**：编辑 `~/.codex/config.toml`，加入官方 `notify` 配置（把路径换成你的绝对路径，Windows 推荐正斜杠）：

   ```toml
   notify = ["node", "C:/path/to/vigil-deck/hooks/codex-notify.mjs"]
   ```

   `hooks/codex-notify.mjs` 会把 `agent-turn-complete` 事件 POST 到 `/api/event`（1.5s 超时，失败静默忽略，绝不干扰 Codex）。注意：`notify` 只上报「本轮完成」摘要，外部终端里 Codex 运行中途的权限确认仍需在 Codex 终端内完成。

---

## 快捷键完整表格

| 按键 | 作用 |
|---|---|
| `J` / `K` | 在审批收件箱中下移 / 上移选中项 |
| `A` | 批准当前选中的权限请求（Hook 挂起时直接放行真实 Claude Code） |
| `D` | 拒绝当前选中的权限请求（可在输入框附拒绝理由） |
| `N` | 打开「新建 Agent 任务」弹窗 |
| `Ctrl` / `Cmd` + `K` | 打开命令面板（快速跳转视图与执行操作） |
| `O` | 打开选中会话的详情抽屉（概览 / 代码改动 / 运行日志） |
| `Enter` | 执行当前选中项或当前视图的主操作 |
| `M` | 切换「演示模式」与「实时/真实监控模式」 |
| `T` | 切换深色 / 浅色主题 |
| `Esc` | 关闭弹窗、命令面板或详情抽屉 |
| `?` | 打开快捷键帮助弹窗 |

---

## 工作原理与双向审批时序

### 双向审批时序图（Mermaid）

```mermaid
sequenceDiagram
    autonumber
    participant U as 开发者（浏览器）
    participant UI as Web 前端（原生 HTML/JS）
    participant SV as server.mjs（127.0.0.1）
    participant HK as Hook 子进程（claude-hook.mjs）
    participant CC as Claude Code

    Note over CC,SV: 路径 A：非阻塞遥测事件（PreToolUse / PostToolUse / Stop 等）
    CC->>HK: stdin 传入 Hook JSON（非 PermissionRequest）
    HK->>SV: POST /api/event（1.2s 超时）
    SV-->>HK: 立即返回 { ok: true }（服务端不可达则超时/失败）
    HK-->>CC: stdout 输出 {}，退出码 0（立即透传不阻塞）
    SV-->>UI: SSE /api/stream 推送最新 state

    Note over CC,SV: 路径 B：阻塞双向审批（PermissionRequest）
    CC->>HK: stdin 传入 PermissionRequest JSON
    HK->>SV: POST /api/hook（HTTP 请求挂起等待）
    SV->>SV: pendingApprovals 记录 resolve 与超时定时器<br/>（VIGIL_HOOK_TIMEOUT_MS，默认 60000ms）
    SV-->>UI: SSE 实时推送会话状态 -> waiting

    alt 网页批准或拒绝（含拒绝理由）
        U->>UI: 查看内联 Diff，点击批准/拒绝（A / D）
        UI->>SV: POST /api/decision（allow / deny + message）
        SV->>SV: settlePending 清除定时器并 resolve
        SV-->>HK: HTTP 200 返回 { decision: { behavior: "allow" } } 或 deny.message
    else 点击「退回终端确认」或等待超时
        U->>UI: 点击「退回终端确认」（或 60s 无人处理）
        UI->>SV: POST /api/decision { decision: "terminal" }（超时由服务端定时器触发）
        SV-->>HK: HTTP 200 返回 { decision: null }
    end

    alt 收到 allow / deny
        HK-->>CC: stdout 输出官方 hookSpecificOutput JSON（退出码恒 0）<br/>hookSpecificOutput.decision.behavior 生效放行/拒绝
    else 收到 null、服务端未启动、网络异常或超时
        HK-->>CC: stdout 输出 {}（退出码 0）<br/>Claude Code 回退到原生终端权限提示，绝不自动放行
    end
```

用白话拆解一次「网页批准」的完整链路：

1. **Claude Code 拉起 Hook 子进程**：触发 `PermissionRequest` 时，Claude Code 把工具名、`tool_input`（如文件路径与 `old_string`/`new_string`，或 Bash `command`）通过 stdin 传给 `hooks/claude-hook.mjs`。
2. **HTTP 连接挂起在服务端**：Hook 向 `http://127.0.0.1:${VIGIL_PORT}/api/hook` 发 POST。`server.mjs` 识别出 `hook_event_name === 'PermissionRequest'`，先把事件写入共享状态机（网页立刻通过 `/api/stream` SSE 看到卡片进入 `waiting` 并带上 Diff 数据），随后把 Promise 的 `resolve` 存进 `pendingApprovals` Map，**暂不返回 HTTP 响应**。
3. **网页点击批准唤醒 Promise**：你在浏览器点「批准」，`POST /api/decision` 调用 `settlePending(sessionId, { behavior: 'allow' })`，清除超时定时器并 `resolve` 那个挂起的 Promise。若是拒绝，`decisionObj` 为 `{ behavior: 'deny', message: 你的理由 }`。
4. **Hook 输出官方协议 JSON**：`server.mjs` 返回 `{ decision: decisionObj }`，Hook 子进程校验 `behavior` 是 `allow` 或 `deny` 后，向 stdout 打印官方格式（注意外层字段是 `hookSpecificOutput.decision`）并以退出码 `0` 结束：

   ```json
   {"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}
   ```

5. **Claude Code 据此放行**：Claude Code 读取到 Hook 的官方决策 JSON，不再弹出终端确认直接执行工具；若收到 `{}`（空对象），则视为 Hook 无意见，照常显示原生终端确认框。

超时时间分层设计保证「**服务端先回退，Hook 客户端其次，Claude Code 配置超时兜底**」：

`服务端 VIGIL_HOOK_TIMEOUT_MS（默认 60s）` < `Hook fetch 中止时间（VIGIL_APPROVAL_HOLD_MS + 5s，默认 75s）` < `settings.json 的 PermissionRequest timeout（80s）` < `Hook 内部硬退出兜底（125s）`。

非权限事件完全不占这条挂起通道：它们在 Hook 里请求 `/api/event`（1.2s 超时）后立刻输出 `{}` 退出；服务端收到非权限的 `/api/hook` 请求也会立即返回 `{ ok: true }`。共享状态机 `src/shared/state-machine.js` 同时被 Node 服务端和浏览器演示模拟器复用，因此演示里看到的告警和状态流转与真实事件走的是同一套逻辑。

### 主要 REST / SSE 接口一览

| 方法与路径 | 说明 |
|---|---|
| `GET /api/health` | 健康检查与版本号（`0.2.1`） |
| `GET /api/state` | 当前所有会话快照与 `pendingCount`（挂起审批数） |
| `GET /api/stream` | SSE 实时状态流（`event: state`，25 秒心跳保活） |
| `POST /api/hook` | Claude Hook 入口；非 `PermissionRequest` 立即返回，`PermissionRequest` 挂起等待 |
| `POST /api/event` | 通用事件上报入口（含 Codex `notify` 事件归一化） |
| `POST /api/decision` | 单个审批决策：`{ sessionId, decision: "allow" \| "deny" \| "terminal", message }` |
| `POST /api/decision-all` | 批量处理所有当前 `waiting` 状态的会话 |
| `GET /api/git/diff?cwd=...` | 指定目录的实时 Git unified diff（含未跟踪新文件） |
| `POST /api/spawn` | 启动托管任务：`{ harness: "claude-code" \| "codex" \| "custom", cwd, prompt, label, branch }` |
| `POST /api/send` | 向可交互的托管 Claude 子进程 stdin 写入后续用户指令 |
| `POST /api/kill` | 终止托管子进程（Windows `taskkill /T /F`，其他平台 SIGTERM/SIGKILL） |
| `POST /api/focus` | 尽力置顶对应外部终端窗口（Windows Win32 / macOS AppleScript） |
| `POST /api/reset` | 清空内存中的会话状态 |

---

## 安全设计（给极客看的诚实说明）

一个「能在浏览器里批准命令执行」的工具，最该被审视的就是本地攻击面。VigilDeck 的防护和边界如下：

- **默认只绑本机回环地址**：默认 `server.listen(PORT, '127.0.0.1')`，同一局域网/Wi-Fi 下的其他设备无法连接你的审批面板（除非你自己显式用 `--host` / `VIGIL_HOST` 改绑地址）。
- **Host 头白名单防 DNS Rebinding**：所有请求（包括 GET 和 POST）都会检查 `Host` 头的 hostname，只允许 `127.0.0.1`、`localhost`、`::1`，其他一律返回 `403`。恶意网页把自己的域名 A 记录解析到 `127.0.0.1` 也绕不过 Host 校验。
- **Origin 与 `Sec-Fetch-Site` 校验防跨站偷批（重点）**：你浏览网页时，一个恶意标签页无法偷偷向你本机的 VigilDeck 发 POST 批准 Agent 命令 —— 所有 `POST` 请求：
  - 若 `Sec-Fetch-Site` 为 `cross-site`，直接返回 `403`；
  - 若携带 `Origin` 头，必须是合法 URL 且 hostname 属于 `127.0.0.1` / `localhost` / `::1`，否则返回 `403`。
  - **诚实的边界**：这套校验防的是「浏览器里的恶意网站跨站请求」（CSRF）。和多数本地开发服务器一样，VigilDeck 没有账号密码或 Token 鉴权；不带 `Origin` 的本机进程请求（如 `curl`、本地脚本、已经在你电脑上运行的恶意软件）不会被 Origin 规则拦截。不要把端口暴露到公网或不可信局域网。
- **回退永远退到「原生提示」，绝不退到「自动批准」**：超时、服务端没启动、网络错误、stdin 超过 16MB 或显式退回终端时，Hook 一律输出 `{}` 且**退出码恒为 `0`**。在 Claude Code 协议里 `{}` 代表「Hook 不做决定」，于是照常走终端人工确认 —— 任何故障都不会静默放大权限。
- **非权限事件绝不拖累 Agent**：非 `PermissionRequest` 事件的 HTTP 请求最多等 **1.2 秒**，失败静默吞掉后输出 `{}` 退出。忘了开 `server.mjs` 时，你的 Claude Code 正常跑，毫无卡顿感。
- **配置备份、幂等、不动用户原 Hook**：
  - 每次写入 `~/.claude/settings.json` 前，先生成带时间戳的 `settings.json.bak.<时间戳>` 备份；
  - 安装前先清理旧的 VigilDeck Hook 再写入，重复执行多少次都不会堆叠重复项；
  - 非 VigilDeck 的 Hooks、`model` 等其他顶层配置原样保留；`--uninstall` 只移除命令里包含 `claude-hook.mjs` 的条目；
  - 原配置不是合法 JSON 时直接报错中止，绝不覆盖你的文件。
- **静态文件与请求体防护**：静态服务拒绝任何以 `.` 开头的路径段（挡住 `.git/config`、`.env` 等 dotfiles），额外屏蔽 `.gitignore`、拦截越出项目根目录的路径穿越；POST 请求体默认上限 1MB，`/api/hook` 与 `/api/event` 放宽到 16MB（Write/Edit 负载会带整份文件内容），超出返回 413 并关闭连接。
- **窗口聚焦防命令注入**：Windows 下通过 PowerShell 调 Win32 API 置顶窗口时，窗口匹配词与 PID 通过子进程环境变量（`VIGIL_LABEL`、`VIGIL_PID`）传入，不拼接到脚本字符串里；macOS 下用 `osascript` 的位置参数（`--` 后传参）传递。窗口标题/PID 匹配属于 best-effort（支持 Windows 与 macOS，其他平台返回提示手动切换）。

---

## 测试与质量

```bash
npm test
# package.json 中实际执行：node --test
```

测试基于 Node 内置的 `node:test` 和 `node:assert/strict`，不需要任何测试框架依赖，共运行 4 组测试文件，覆盖：

- `tests/state-machine.test.js`：会话状态流转、权限去重提醒、审批恢复、连续失败 ≥ 3 次触发重试风暴与单次告警去重、80% 上下文告警、`/clear` 重置、Codex `notify` 归一化与优先级排序；
- `tests/diff.test.js`：行级 Diff 计算、纯新增、`Edit`/`Write` 工具输入转 Diff、多文件 unified patch 解析统计、同文件多次编辑合并；
- `tests/approval-protocol.test.mjs`：真实启动服务端与 Hook 子进程验证 `allow` 放行、`deny` 拒绝理由回传、超时回退 `{}`、跨域 Host/Origin/`Sec-Fetch-Site` 403 拦截，以及临时 Git 仓库已修改文件 + 未跟踪新文件的 `/api/git/diff` 读取；
- `tests/e2e.test.mjs`：端到端验证静态页访问与 dotfiles 拦截、真实 Hook 子进程经 `/api/event` 驱动 SSE 流状态变化、Codex `notify` 脚本，以及安装器的幂等、保留原 Hook、生成备份与干净卸载。

CI 由 `.github/workflows/ci.yml` 驱动，在每次推送到 `main` 和 PR 时运行 `npm test`，矩阵为 **Windows + Ubuntu（`windows-latest` / `ubuntu-latest`）× Node 20 / 22**，`fail-fast: false` 确保每个组合都能给出独立结果。

---

## Roadmap（已完成与未完成如实标注）

**已完成：**

- [x] 基于官方 `PermissionRequest` 的双向批准/拒绝与拒绝理由回传、超时退回终端
- [x] 审批内联代码 Diff 预览（`Edit` / `MultiEdit` / `Write`）
- [x] 代码审查（Changes）视图（会话内编辑逐条展示 + 实时 Git Diff 含未跟踪文件）
- [x] 任务看板视图（四列泳道与卡片快捷操作）
- [x] 托管进程派发（Claude stream-json / Codex `--json` / 自定义命令）、运行日志、续发指令与进程停止
- [x] 命令面板与全局快捷键、深浅色主题、桌面通知与 Web Audio 音效
- [x] 覆盖状态机、Diff、双向审批协议、安装器、托管进程与 SSE 的自动化测试 + GitHub Actions CI
- [x] v0.2.1 可用性修复：审批超时状态释放、快照瘦身与背压、Codex prompt 走 stdin、stdout 行缓冲、逐条编辑 Diff、Notification 类型分类

**尚未完成（诚实待办，欢迎一起认领）：**

- [ ] **真实 CLI 端到端验证**：在装有 Claude Code / Codex 的机器上验证 `PermissionRequest` 在 `-p` 托管模式下的触发与放行，以及 `codex exec --json` 从 stdin 读取 prompt
- [ ] **Git Worktree 自动隔离**每个托管任务，以及一键合并与创建 PR
- [ ] **精确 Token usage 提取**（读取 Claude Code 转录文件中的真实 `usage` 字段，替代当前的启发式估算）
- [ ] **Electron / Tauri 系统托盘常驻**、开机自启与全局快捷键唤出桌面版
- [ ] **OpenCode / Gemini CLI 适配**（更多 Harness 的 Hook/事件桥接）
- [ ] **手机端局域网安全配对**（带鉴权的移动审批访问；当前默认严格仅本机回环）

---

## 参与贡献 & Star 引导

欢迎提交 Issue 和 Pull Request，尤其是 Git Worktree 隔离、新的 Harness 适配和桌面托盘打包方向。本地开发只需要 Node.js 18+，改完跑一遍 `npm test` 即可验证核心逻辑。

如果 VigilDeck 帮你少切了几十次终端窗口，欢迎点一颗 **Star** 让更多人看到它 —— 这直接决定我们推进 Worktree 隔离和托盘桌面版的优先级。

## License

[MIT](LICENSE) © cuirenzhe666-sys
