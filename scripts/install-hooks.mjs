// Idempotent installer / uninstaller for VigilDeck Claude Code hooks.
// Usage:
//   node scripts/install-hooks.mjs            # install & merge into ~/.claude/settings.json (with backup)
//   node scripts/install-hooks.mjs --uninstall # remove only VigilDeck hooks
//   node scripts/install-hooks.mjs --settings <path> # custom settings file (useful for testing)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK_SCRIPT = path.join(ROOT, 'hooks', 'claude-hook.mjs');

const EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Notification',
  'PermissionRequest',
  'Stop'
];

const args = process.argv.slice(2);
const uninstall = args.includes('--uninstall');
const sIdx = args.indexOf('--settings');
const settingsPath = sIdx !== -1 && args[sIdx + 1]
  ? path.resolve(args[sIdx + 1])
  : path.join(os.homedir(), '.claude', 'settings.json');

function isOurHook(h) {
  return h && h.type === 'command' && typeof h.command === 'string' && h.command.includes('claude-hook.mjs');
}

function cleanVigilFromEvents(hooksObj) {
  for (const key of Object.keys(hooksObj)) {
    if (!Array.isArray(hooksObj[key])) continue;
    const groups = hooksObj[key]
      .map(group => {
        if (!group || !Array.isArray(group.hooks)) return group;
        const kept = group.hooks.filter(h => !isOurHook(h));
        return Object.assign({}, group, { hooks: kept });
      })
      .filter(group => group && Array.isArray(group.hooks) && group.hooks.length > 0);
    if (groups.length) hooksObj[key] = groups;
    else delete hooksObj[key];
  }
}

function main() {
  let cfg = {};
  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    if (raw.trim()) {
      try {
        cfg = JSON.parse(raw);
      } catch {
        console.error(`配置文件不是合法的 JSON：${settingsPath}\n已中止，未做任何修改。`);
        process.exit(1);
      }
    }
  }

  const backupPath = `${settingsPath}.bak.${new Date().toISOString().replace(/[:.]/g, '-')}`;
  if (fs.existsSync(settingsPath)) {
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.copyFileSync(settingsPath, backupPath);
  }

  if (!cfg.hooks || typeof cfg.hooks !== 'object') cfg.hooks = {};
  cleanVigilFromEvents(cfg.hooks);

  if (!uninstall) {
    const command = `node "${HOOK_SCRIPT}"`;
    for (const ev of EVENTS) {
      if (!Array.isArray(cfg.hooks[ev])) cfg.hooks[ev] = [];
      cfg.hooks[ev].push({
        hooks: [{ type: 'command', command, timeout: ev === 'PermissionRequest' ? 80 : 5 }]
      });
    }
  }

  if (Object.keys(cfg.hooks).length === 0) delete cfg.hooks;

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

  console.log(uninstall ? '已卸载 VigilDeck Hooks（其他 Hooks 保持不变）。' : '已安装 VigilDeck Hooks 到 Claude Code 配置。');
  console.log(`配置文件：${settingsPath}`);
  if (fs.existsSync(backupPath)) console.log(`原配置备份：${backupPath}`);
  if (!uninstall) {
    console.log(`转发脚本：${HOOK_SCRIPT}`);
    console.log(`监听端口：${process.env.VIGIL_PORT || 3789}（如需自定义端口，设置环境变量 VIGIL_PORT 后重启服务端）`);
    console.log('下一步：运行 `node server.mjs`，打开 http://127.0.0.1:3789 切换到「实时监控」，重启 Claude Code 生效。');
  }
}

main();
