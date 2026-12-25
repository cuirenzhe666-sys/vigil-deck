const test = require('node:test');
const assert = require('node:assert/strict');
const SM = require('../src/shared/state-machine.js');

function run(state, ev) {
  return SM.applyEvent(state, ev);
}

test('prompt moves session into working with lastPrompt recorded', () => {
  let st = SM.createState();
  st = run(st, { type: 'session_start', sessionId: 's1', cwd: '/work/api', ts: 1000 }).state;
  const r = run(st, { type: 'prompt', sessionId: 's1', prompt: '修复登录超时并补测试', ts: 2000 });
  const s = r.state.sessions.s1;
  assert.equal(s.status, 'working');
  assert.equal(s.label, 'api');
  assert.equal(s.lastPrompt, '修复登录超时并补测试');
});

test('permission Notification triggers waiting + one approval_needed effect', () => {
  let st = SM.createState();
  st = run(st, { type: 'prompt', sessionId: 's1', cwd: '/w/web', prompt: '装依赖', ts: 1000 }).state;
  const r1 = run(st, {
    hook_event_name: 'Notification',
    session_id: 's1',
    cwd: '/w/web',
    message: 'Claude needs your permission to use Bash',
    ts: 5000
  });
  assert.equal(r1.state.sessions.s1.status, 'waiting');
  assert.equal(r1.state.sessions.s1.permission.tool, 'Bash');
  assert.equal(r1.effects.length, 1);
  assert.equal(r1.effects[0].type, 'approval_needed');

  const r2 = run(r1.state, {
    hook_event_name: 'Notification',
    session_id: 's1',
    message: 'Claude needs your permission to use Bash',
    ts: 9000
  });
  assert.equal(r2.effects.length, 0, 'should not spam notification while already waiting');
  assert.equal(r2.state.sessions.s1.permission.requestedAt, 5000, 'keeps original request time');
});

test('approval_decision clears permission and resumes working', () => {
  let st = SM.createState();
  st = run(st, { type: 'permission_request', sessionId: 's1', cwd: '/w/web', tool: 'Bash', input: { command: 'npm test' }, ts: 1000 }).state;
  assert.equal(st.sessions.s1.status, 'waiting');
  const r = run(st, { type: 'approval_decision', sessionId: 's1', decision: 'approve', ts: 3000 });
  const s = r.state.sessions.s1;
  assert.equal(s.status, 'working');
  assert.equal(s.permission, null);
  assert.equal(s.stats.approvals, 1);
});

test('PostToolUse with non-zero exitCode marks failure and streak triggers stuck at threshold', () => {
  let st = SM.createState();
  st = run(st, { type: 'prompt', sessionId: 's1', cwd: '/w/api', prompt: '跑测试', ts: 1000 }).state;
  for (let i = 1; i <= 2; i++) {
    const r = run(st, { type: 'post_tool', sessionId: 's1', tool: 'Bash', input: { command: 'npm run build' }, response: { exitCode: 1 }, ts: 1000 + i * 100 });
    st = r.state;
    assert.equal(st.sessions.s1.status, 'working', `streak ${i} should still be working`);
    assert.equal(r.effects.filter(e => e.type === 'stuck').length, 0);
  }
  const r3 = run(st, { type: 'post_tool', sessionId: 's1', tool: 'Bash', input: { command: 'npm run build' }, response: { exitCode: 1 }, ts: 1400 });
  assert.equal(r3.state.sessions.s1.status, 'stuck');
  assert.equal(r3.effects.filter(e => e.type === 'stuck').length, 1);

  const r4 = run(r3.state, { type: 'post_tool', sessionId: 's1', tool: 'Bash', input: { command: 'npm run build' }, response: { exitCode: 1 }, ts: 1500 });
  assert.equal(r4.effects.filter(e => e.type === 'stuck').length, 0, 'stuck alert only once per episode');

  const r5 = run(r4.state, { type: 'post_tool', sessionId: 's1', tool: 'Bash', input: { command: 'npm run build' }, response: { exitCode: 0 }, ts: 1600 });
  assert.equal(r5.state.sessions.s1.status, 'working', 'success recovers from stuck');
});

test('Stop emits task_done and clears waiting', () => {
  let st = SM.createState();
  st = run(st, { type: 'notification', sessionId: 's1', cwd: '/w/docs', message: 'Claude needs your permission' , ts: 1000 }).state;
  const r = run(st, { hook_event_name: 'Stop', session_id: 's1', last_assistant_message: '已完成 12 个文件更新', ts: 2000 });
  assert.equal(r.state.sessions.s1.status, 'done');
  assert.equal(r.state.sessions.s1.permission, null);
  assert.equal(r.effects[0].type, 'task_done');
});

test('context usage warning fires once when crossing 80%', () => {
  let st = SM.createState();
  st = run(st, { type: 'prompt', sessionId: 's1', cwd: '/w/ml', prompt: 'eval', ts: 1000 }).state;
  const r1 = run(st, { type: 'post_tool', sessionId: 's1', tool: 'Bash', input: { command: 'run' }, contextUsedPct: 82, ts: 1100 });
  assert.equal(r1.effects.filter(e => e.type === 'context_high').length, 1);
  const r2 = run(r1.state, { type: 'post_tool', sessionId: 's1', tool: 'Bash', input: { command: 'run2' }, contextUsedPct: 86, ts: 1200 });
  assert.equal(r2.effects.filter(e => e.type === 'context_high').length, 0);
});

test('/clear prompt resets context usage', () => {
  let st = SM.createState();
  st = run(st, { type: 'post_tool', sessionId: 's1', cwd: '/w/a', tool: 'Bash', contextUsedPct: 88, ts: 1000 }).state;
  st = run(st, { type: 'prompt', sessionId: 's1', prompt: '/clear', ts: 2000 }).state;
  assert.equal(st.sessions.s1.contextUsedPct, 5);
  assert.equal(st.sessions.s1.status, 'working');
});

test('Codex agent-turn-complete notify maps to done', () => {
  const ev = SM.normalizeIncoming({
    type: 'agent-turn-complete',
    cwd: 'C:\\proj\\backend',
    thread_id: 'cx-9',
    'last-assistant-message': 'Migration applied successfully',
    'input-messages': ['run migration']
  }, 12345);
  assert.equal(ev.type, 'stop');
  assert.equal(ev.harness, 'codex');
  const r = run(SM.createState(), ev);
  assert.equal(r.state.sessions['cx-9'].status, 'done');
  assert.equal(r.state.sessions['cx-9'].label, 'backend');
});

test('sortSessions puts waiting (oldest first) and stuck ahead of working', () => {
  let st = SM.createState();
  st = run(st, { type: 'prompt', sessionId: 'w1', cwd: '/a', ts: 100 }).state;
  st = run(st, { type: 'notification', sessionId: 'w1', message: 'Claude needs your permission', ts: 500 }).state;
  st = run(st, { type: 'prompt', sessionId: 'work1', cwd: '/b', ts: 200 }).state;
  st = run(st, { type: 'notification', sessionId: 'w2', cwd: '/c', message: 'Claude needs your permission', ts: 300 }).state;
  const sorted = SM.sortSessions(SM.listSessions(st), 1000).map(s => s.id);
  assert.deepEqual(sorted, ['w2', 'w1', 'work1']);
});

test('clear_session removes session cleanly', () => {
  let st = SM.createState();
  st = run(st, { type: 'session_start', sessionId: 'x', cwd: '/x' }).state;
  st = run(st, { type: 'clear_session', sessionId: 'x' }).state;
  assert.equal(st.sessions.x, undefined);
  assert.deepEqual(st.order, []);
});

test('idle_prompt notification is not treated as an approval request', () => {
  let st = SM.createState();
  st = run(st, { type: 'prompt', sessionId: 's1', cwd: '/w/web', prompt: 'hi', ts: 1000 }).state;
  const r = run(st, {
    hook_event_name: 'Notification', session_id: 's1', message: 'Claude is waiting for your input',
    notification_type: 'idle_prompt', ts: 2000
  });
  assert.equal(r.state.sessions.s1.status, 'working');
  assert.equal(r.state.sessions.s1.permission, null);
  assert.equal(r.effects.length, 0);
});

test('hookless permission_prompt notification is flagged so the panel will not offer approve/deny', () => {
  let st = SM.createState();
  const r = run(st, {
    hook_event_name: 'Notification', session_id: 's1', cwd: '/w/web',
    message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt', hookless: true, ts: 1000
  });
  const p = r.state.sessions.s1.permission;
  assert.equal(r.state.sessions.s1.status, 'waiting');
  assert.equal(p.hookless, true);
  assert.equal(p.tool, 'Bash');
  assert.match(p.detail, /终端/);
});

test('approval_release on timeout clears the card instead of leaving it waiting', () => {
  let st = SM.createState();
  st = run(st, { type: 'permission_request', sessionId: 's1', cwd: '/w/web', tool: 'Bash', input: { command: 'rm -rf build' }, ts: 1000 }).state;
  const rid = st.sessions.s1.permission.requestId;
  const r = run(st, { type: 'approval_release', sessionId: 's1', reason: 'timeout', requestId: rid, ts: 61000 });
  const s = r.state.sessions.s1;
  assert.equal(s.status, 'idle');
  assert.equal(s.permission, null);
  assert.match(s.lastAction, /超时/);
  assert.equal(s.stats.approvals, 0);
});

test('approval_release ignores a stale requestId and keeps the newer request', () => {
  let st = SM.createState();
  st = run(st, { type: 'permission_request', sessionId: 's1', cwd: '/w/web', tool: 'Bash', input: { command: 'npm test' }, ts: 1000 }).state;
  const r = run(st, { type: 'approval_release', sessionId: 's1', reason: 'timeout', requestId: 'pr-old', ts: 2000 });
  assert.equal(r.state.sessions.s1.status, 'waiting');
  assert.ok(r.state.sessions.s1.permission);
});

test('approval_decision with delivered:false never claims the agent was resumed', () => {
  let st = SM.createState();
  st = run(st, { type: 'permission_request', sessionId: 's1', cwd: '/w/web', tool: 'Bash', input: { command: 'npm test' }, ts: 1000 }).state;
  const r = run(st, { type: 'approval_decision', sessionId: 's1', decision: 'approve', viaPanel: false, delivered: false, ts: 2000 });
  const s = r.state.sessions.s1;
  assert.equal(s.status, 'waiting');
  assert.ok(s.permission, 'card stays until the terminal resolves it');
  assert.equal(s.stats.approvals, 0);
  assert.doesNotMatch(s.lastAction, /继续执行/);
});

test('managed_exit marks a failed managed process as idle with a task_failed effect', () => {
  let st = SM.createState();
  st = run(st, { type: 'session_start', sessionId: 'm1', cwd: '/w/api', managed: true, ts: 1000 }).state;
  const r = run(st, { type: 'managed_exit', sessionId: 'm1', code: 2, ts: 2000 });
  const s = r.state.sessions.m1;
  assert.equal(s.status, 'idle');
  assert.match(s.lastAction, /退出码 2/);
  assert.equal(r.effects.filter(e => e.type === 'task_failed').length, 1);
});

test('MultiEdit and NotebookEdit are recorded per edit so the review view is not empty', () => {
  let st = SM.createState();
  st = run(st, { type: 'session_start', sessionId: 's1', cwd: '/p', ts: 1 }).state;
  st = run(st, {
    type: 'post_tool', sessionId: 's1', tool: 'MultiEdit', ts: 2, response: 'ok',
    input: { file_path: '/p/a.js', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] }
  }).state;
  st = run(st, {
    type: 'post_tool', sessionId: 's1', tool: 'NotebookEdit', ts: 3, response: 'ok',
    input: { notebook_path: '/p/n.ipynb', new_source: 'print(1)', edit_mode: 'replace' }
  }).state;
  const eh = st.sessions.s1.editHistory;
  assert.equal(eh.length, 3);
  assert.deepEqual(eh.filter(e => e.tool === 'MultiEdit').map(e => [e.old_string, e.new_string]), [['a', 'b'], ['c', 'd']]);
  assert.equal(eh[2].file_path, '/p/n.ipynb');
  assert.equal(eh[2].new_string, 'print(1)');
});

test('large Write content is truncated in editHistory and permission input to keep snapshots small', () => {
  const big = 'x'.repeat(300 * 1024);
  let st = SM.createState();
  st = run(st, {
    type: 'permission_request', sessionId: 's1', cwd: '/p', tool: 'Write', ts: 1,
    input: { file_path: '/p/big.txt', content: big }
  }).state;
  const stored = st.sessions.s1.permission.input.content.length;
  assert.ok(stored < SM.MAX_STORED_TEXT + 80, 'permission input is capped, got ' + stored);
  st = run(st, { type: 'post_tool', sessionId: 's1', tool: 'Write', input: { file_path: '/p/big.txt', content: big }, response: 'ok', ts: 2 }).state;
  const eh = st.sessions.s1.editHistory[0];
  assert.ok(eh.new_string.length < SM.MAX_STORED_TEXT + 80, 'edit history is capped, got ' + eh.new_string.length);
  assert.match(eh.new_string, /已截断/);
  const snapBytes = JSON.stringify(SM.listSessions(st)).length;
  assert.ok(snapBytes < 40 * 1024, 'snapshot stays small, got ' + snapBytes);
});
