(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VigilState = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var STATUS_PRIORITY = { waiting: 0, stuck: 1, working: 2, done: 3, idle: 4 };
  var STATUS_LABEL = { waiting: '等你批准', stuck: '疑似卡死', working: '执行中', done: '本轮完成', idle: '空闲' };
  var STREAK_THRESHOLD = 3;
  var CONTEXT_WARN_PCT = 80;

  function nowMs() { return Date.now(); }

  function baseName(p) {
    if (!p) return 'unknown-project';
    var parts = String(p).replace(/[\\/]+$/, '').split(/[\\/]/);
    return parts[parts.length - 1] || String(p);
  }

  function shortPath(p) {
    if (!p) return '';
    var parts = String(p).split(/[\\/]/);
    return parts.slice(-2).join('/');
  }

  var MAX_STORED_TEXT = 6000;

  function clip(s, n) {
    s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  // Keep stored edit content bounded: snapshots are broadcast on every event.
  function capStr(s, max) {
    s = String(s == null ? '' : s);
    if (s.length <= max) return s;
    return s.slice(0, max) + '\n…（已截断 ' + (s.length - max) + ' 字符，完整内容请在终端查看）';
  }

  function capDeep(v, max, depth) {
    depth = depth || 0;
    if (typeof v === 'string') return v.length > max ? v.slice(0, max) + '…（已截断）' : v;
    if (!v || typeof v !== 'object' || depth >= 4) return v;
    if (Array.isArray(v)) return v.map(function (x) { return capDeep(x, max, depth + 1); });
    var out = {};
    for (var k in v) {
      if (Object.prototype.hasOwnProperty.call(v, k)) out[k] = capDeep(v[k], max, depth + 1);
    }
    return out;
  }

  function summarizeTool(tool, input) {
    tool = tool || 'Tool';
    input = input || {};
    if (tool === 'Bash') return '$ ' + clip(input.command || '(command)', 96);
    if (tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit' || tool === 'NotebookEdit') {
      return tool + ' ' + shortPath(input.file_path || input.notebook_path || '');
    }
    if (tool === 'Read') return 'Read ' + shortPath(input.file_path || '');
    if (tool === 'Grep' || tool === 'Glob') return tool + ' ' + clip(input.pattern || '', 48);
    if (tool === 'Task' || tool === 'Agent') return 'SubAgent: ' + clip(input.description || input.prompt || '子任务', 56);
    if (tool === 'WebSearch') return 'WebSearch: ' + clip(input.query || '', 48);
    if (tool === 'WebFetch') return 'WebFetch ' + clip(input.url || '', 56);
    if (tool === 'TodoWrite') return '更新任务清单 (TodoWrite)';
    if (tool === 'AskUserQuestion') {
      var q = Array.isArray(input.questions) && input.questions[0] ? input.questions[0].question : '';
      return '提问：' + clip(q || '需要你选择方案', 72);
    }
    return clip(tool + ' ' + (typeof input === 'string' ? input : ''), 88);
  }

  function isToolError(resp) {
    if (!resp) return false;
    if (typeof resp === 'string') {
      return /Exit code [1-9]|^Error:|^\[ERROR\]|Permission denied|command not found/i.test(resp.slice(0, 400));
    }
    if (typeof resp !== 'object') return false;
    if (resp.is_error === true || resp.error) return true;
    if (typeof resp.exitCode === 'number' && resp.exitCode !== 0) return true;
    if (typeof resp.exit_code === 'number' && resp.exit_code !== 0) return true;
    if (resp.interrupted === true && resp.stderr) return true;
    if (typeof resp.stderr === 'string' && /error|failed|exception/i.test(resp.stderr) && resp.stdout === '') return true;
    return false;
  }

  function pushLog(session, at, level, text) {
    session.events = [{ at: at, level: level || 'info', text: clip(text, 140) }].concat(session.events || []).slice(0, 60);
  }

  function estimateTokens(obj) {
    if (obj == null) return 0;
    var s = typeof obj === 'string' ? obj : JSON.stringify(obj);
    return Math.max(20, Math.round(s.length / 4));
  }

  function makeSession(ev) {
    var ts = ev.ts || nowMs();
    var cwd = ev.cwd || '';
    return {
      id: String(ev.sessionId || ('s-' + ts)),
      harness: ev.harness || 'claude-code',
      label: ev.label || baseName(cwd),
      cwd: cwd,
      branch: ev.branch || null,
      model: ev.model || null,
      status: 'idle',
      statusSince: ts,
      createdAt: ts,
      lastEventAt: ts,
      lastAction: '会话已连接，等待指令',
      lastTool: null,
      lastPrompt: '',
      lastSummary: '',
      permission: null,
      waitReason: null,
      stuckReason: null,
      contextWarned: false,
      contextUsedPct: 6,
      stats: { toolCalls: 0, edits: 0, bashCalls: 0, tokensIn: 0, tokensOut: 0, errors: 0, approvals: 0 },
      recentTools: [],
      editHistory: [],
      outputLogs: [],
      managed: !!ev.managed,
      canSend: !!ev.canSend,
      terminal: { pid: ev.pid || null, title: ev.terminalTitle || null },
      events: []
    };
  }

  function setStatus(session, next, ts) {
    if (session.status !== next) {
      session.status = next;
      session.statusSince = ts;
    }
  }

  function failureStreak(session) {
    var rt = session.recentTools || [];
    if (rt.length === 0 || rt[rt.length - 1].ok) return 0;
    var sig = rt[rt.length - 1].signature;
    var n = 0;
    for (var i = rt.length - 1; i >= 0; i--) {
      if (!rt[i].ok && rt[i].signature === sig) n++;
      else break;
    }
    return n;
  }

  function applyEvent(prevState, rawEv) {
    var ev = rawEv && !rawEv.type && (rawEv.hook_event_name || rawEv.hookEventName || rawEv['last-assistant-message'])
      ? normalizeIncoming(rawEv)
      : rawEv;
    ev = ev || {};
    var state = { sessions: {}, order: (prevState.order || []).slice() };
    for (var k in prevState.sessions) state.sessions[k] = prevState.sessions[k];

    var ts = ev.ts || nowMs();
    var sid = String(ev.sessionId || ev.session_id || '');
    if (!sid) return { state: state, effects: [] };

    var prev = state.sessions[sid];
    var isNew = !prev;
    var s = prev ? Object.assign({}, prev, {
      stats: Object.assign({}, prev.stats),
      recentTools: (prev.recentTools || []).slice(),
      editHistory: (prev.editHistory || []).slice(),
      outputLogs: (prev.outputLogs || []).slice(),
      events: (prev.events || []).slice(),
      permission: prev.permission ? Object.assign({}, prev.permission) : null
    }) : makeSession(ev);

    var effects = [];
    var prevStatus = s.status;
    var prevCtx = s.contextUsedPct || 0;
    s.lastEventAt = ts;
    if (ev.cwd && !s.cwd) s.cwd = ev.cwd;
    if (ev.canSend != null) s.canSend = !!ev.canSend;
    if (ev.managed != null) s.managed = !!ev.managed;
    if (ev.model) s.model = ev.model;
    if (ev.branch) s.branch = ev.branch;
    if (ev.pid) s.terminal.pid = ev.pid;

    var type = ev.type;

    if (type === 'session_start') {
      if (!prev) pushLog(s, ts, 'info', s.managed ? '托管任务已启动' : '会话接入值更台');
      s.terminal.pid = ev.pid || s.terminal.pid;
      if (ev.managed != null) s.managed = !!ev.managed;
      if (ev.canSend != null) s.canSend = !!ev.canSend;
      if (s.status === 'done') setStatus(s, 'idle', ts);
      if (ev.managed) setStatus(s, 'working', ts);
    } else if (type === 'prompt') {
      var text = clip(ev.prompt || '新指令', 100);
      if (/^\/(clear|compact)\b/i.test(String(ev.prompt || '').trim())) {
        s.contextUsedPct = /^\/clear\b/i.test(ev.prompt) ? 5 : 32;
        s.contextWarned = false;
      }
      s.lastPrompt = text;
      s.permission = null;
      s.waitReason = null;
      s.stuckReason = null;
      setStatus(s, 'working', ts);
      s.lastAction = '收到指令：' + text;
      pushLog(s, ts, 'info', '用户指令：' + text);
    } else if (type === 'pre_tool') {
      var tool = ev.tool || 'Tool';
      var summary = summarizeTool(tool, ev.input || {});
      s.lastTool = tool;
      s.lastAction = summary;
      s.permission = null;
      s.waitReason = null;
      if (s.status !== 'stuck') s.stuckReason = null;
      setStatus(s, 'working', ts);
      pushLog(s, ts, 'tool', summary);
    } else if (type === 'post_tool') {
      var t2 = ev.tool || s.lastTool || 'Tool';
      var ok = typeof ev.ok === 'boolean' ? ev.ok : !isToolError(ev.response);
      var sum2 = summarizeTool(t2, ev.input || {});
      s.stats.toolCalls += 1;
      if (t2 === 'Bash') s.stats.bashCalls += 1;
      if (t2 === 'Edit' || t2 === 'Write' || t2 === 'MultiEdit') s.stats.edits += 1;
      if (!ok) s.stats.errors += 1;
      s.stats.tokensIn += typeof ev.tokensIn === 'number' ? ev.tokensIn : estimateTokens(ev.input) + 180;
      s.stats.tokensOut += typeof ev.tokensOut === 'number' ? ev.tokensOut : estimateTokens(ev.response) + 60;

      if (typeof ev.contextUsedPct === 'number') {
        s.contextUsedPct = Math.max(0, Math.min(100, ev.contextUsedPct));
      } else {
        s.contextUsedPct = Math.min(99.5, +(s.contextUsedPct + (t2 === 'Edit' || t2 === 'Write' ? 1.4 : t2 === 'Read' ? 1.1 : 0.8)).toFixed(1));
      }

      var sig = t2 + ':' + sum2;
      s.recentTools.push({ name: t2, signature: sig, ok: ok, at: ts, text: sum2 });
      if (s.recentTools.length > 28) s.recentTools.shift();

      if (t2 === 'Edit' || t2 === 'MultiEdit' || t2 === 'Write' || t2 === 'NotebookEdit') {
        var pth = ev.input && (ev.input.file_path || ev.input.notebook_path);
        if (pth) {
          var newEntries = [];
          if (t2 === 'MultiEdit' && Array.isArray(ev.input.edits) && ev.input.edits.length) {
            ev.input.edits.forEach(function (sub) {
              sub = sub || {};
              newEntries.push({
                file_path: String(pth),
                old_string: capStr(sub.old_string || '', MAX_STORED_TEXT),
                new_string: capStr(sub.new_string || '', MAX_STORED_TEXT),
                tool: 'MultiEdit',
                at: ts
              });
            });
          } else if (t2 === 'NotebookEdit') {
            newEntries.push({
              file_path: String(pth),
              old_string: capStr(ev.input.old_source || '', MAX_STORED_TEXT),
              new_string: capStr(ev.input.new_source || ev.input.content || '', MAX_STORED_TEXT),
              tool: 'NotebookEdit',
              at: ts
            });
          } else {
            newEntries.push({
              file_path: String(pth),
              old_string: capStr(ev.input.old_string || '', MAX_STORED_TEXT),
              new_string: capStr(ev.input.new_string || ev.input.content || '', MAX_STORED_TEXT),
              tool: t2,
              at: ts
            });
          }
          for (var ei = 0; ei < newEntries.length; ei++) s.editHistory.push(newEntries[ei]);
          if (s.editHistory.length > 40) s.editHistory.shift();
        }
      }

      s.lastTool = t2;
      s.lastAction = sum2 + (ok ? '' : ' (失败)');
      pushLog(s, ts, ok ? 'tool' : 'error', (ok ? '' : '[失败] ') + sum2);

      var streak = failureStreak(s);
      if (streak >= STREAK_THRESHOLD) {
        var reason = '同一调用连续失败 ' + streak + ' 次，疑似重试风暴';
        if (s.status !== 'stuck') {
          effects.push({
            type: 'stuck',
            sessionId: sid,
            title: '防烧穿警报 · ' + s.label,
            body: s.label + ' ' + reason + '：' + clip(sum2, 64)
          });
        }
        s.stuckReason = reason;
        setStatus(s, 'stuck', ts);
      } else {
        if (s.status === 'stuck') s.stuckReason = null;
        if (s.status !== 'waiting') setStatus(s, 'working', ts);
      }

      if (s.contextUsedPct >= CONTEXT_WARN_PCT && !s.contextWarned && prevCtx < CONTEXT_WARN_PCT) {
        s.contextWarned = true;
        effects.push({
          type: 'context_high',
          sessionId: sid,
          title: '上下文告警 · ' + s.label,
          body: '上下文已占用约 ' + Math.round(s.contextUsedPct) + '%，建议适时 /compact 或开新会话'
        });
      }
    } else if (type === 'notification' || type === 'permission_request') {
      var msg = ev.message || '';
      var ntype = String(ev.notificationType || ev.notification_type || '');
      // Claude Code emits many notification kinds; only these mean "the agent needs a human".
      var ignoredNotice = type === 'notification' && ntype !== '' &&
        !/^(permission_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input)$/i.test(ntype);
      if (ignoredNotice) {
        if (ntype === 'idle_prompt') s.lastAction = '等待你的下一条指令';
      } else {
        var tool3 = ev.tool || null;
        if (type === 'permission_request') tool3 = tool3 || ev.toolName || 'Bash';
        var isQuestion = ntype === 'agent_needs_input' || /^elicitation/i.test(ntype) ||
          tool3 === 'AskUserQuestion' ||
          (/question|ask/i.test(msg) && !/permission/i.test(msg)) ||
          (!ntype && /waiting for your input/i.test(msg));
        var pInput = ev.input || {};
        var pSummary = tool3 ? summarizeTool(tool3, pInput) : clip(msg || '等待你的输入', 84);
        if (!tool3 && msg) {
          var m = msg.match(/to use ([A-Za-z0-9_]+)/i);
          if (m) tool3 = m[1];
        }
        var detailText = msg || (type === 'permission_request' ? 'Agent 请求执行 ' + (tool3 || '工具') : 'Agent 正在等待你的回复');
        if (/needs your permission/i.test(msg)) detailText = '批准后 Agent 才会继续执行，也可在值更台查看详情';
        else if (/waiting for your input/i.test(msg)) detailText = 'Agent 已暂停在当前步骤，等待你的回复';
        if (type === 'notification' && tool3 && !isQuestion && /^Claude needs your permission/i.test(msg)) {
          pSummary = '请求执行工具：' + tool3;
        }
        var hookless = type === 'notification' && !!ev.hookless;
        if (hookless) {
          detailText = '该请求未挂起值更台 Hook（可能已超时退回终端，或未安装 PermissionRequest Hook），请到终端确认';
          if (!isQuestion) pSummary = '请在终端确认：' + (tool3 || '工具调用');
        }
        s.permission = {
          kind: isQuestion ? 'question' : 'permission',
          tool: tool3,
          input: pInput && Object.keys(pInput).length ? capDeep(pInput, MAX_STORED_TEXT) : null,
          requestId: prev && prev.permission && prev.permission.requestId && prev.permission.summary === pSummary
            ? prev.permission.requestId
            : (ev.requestId || ev.request_id || ('pr-' + ts + '-' + Math.floor(Math.random() * 10000))),
          summary: pSummary,
          detail: clip(detailText, 200),
          hookless: hookless,
          requestedAt: prev && prev.status === 'waiting' && prev.permission ? prev.permission.requestedAt : ts
        };
        s.waitReason = isQuestion ? 'question' : 'permission';
        if (!tool3 && !msg) s.lastAction = '等待你的输入';
        else s.lastAction = s.permission.summary;
        pushLog(s, ts, 'warn', s.lastAction);
        setStatus(s, 'waiting', ts);
        if (prevStatus !== 'waiting') {
          effects.push({
            type: 'approval_needed',
            sessionId: sid,
            title: (isQuestion ? 'Agent 向你提问 · ' : (hookless ? '需在终端确认 · ' : '等待批准 · ')) + s.label,
            body: s.label + '：' + clip(pSummary, 80)
          });
        }
      }
    } else if (type === 'stop' || type === 'done') {
      s.permission = null;
      s.waitReason = null;
      s.stuckReason = null;
      if (ev.summary) s.lastSummary = clip(ev.summary, 220);
      setStatus(s, 'done', ts);
      var doneText = s.lastSummary ? '本轮完成：' + s.lastSummary : '本轮任务已完成，等待你的下一条指令';
      s.lastAction = s.lastSummary ? '完成：' + clip(s.lastSummary, 72) : '本轮完成，等待新指令';
      pushLog(s, ts, 'ok', doneText);
      if (prevStatus !== 'done') {
        effects.push({
          type: 'task_done',
          sessionId: sid,
          title: '任务完成 · ' + s.label,
          body: clip(s.lastSummary || (s.label + ' 已完成本轮工作，可以验收了'), 90)
        });
      }
    } else if (type === 'approval_decision') {
      var decision = ev.decision === 'approve' ? 'approve' : 'deny';
      if (ev.delivered === false) {
        // No blocking hook was waiting: never pretend the agent received the decision.
        s.lastAction = '该请求未送达 Agent，请到终端确认';
        pushLog(s, ts, 'warn', (decision === 'approve' ? '面板批准' : '面板拒绝') + '未送达 Agent：该请求已退回终端或并非权限请求，请在终端处理');
      } else if (s.permission) {
        s.permission = null;
        s.waitReason = null;
        s.stats.approvals += 1;
        s.lastDecision = { decision: decision, at: ts, reason: ev.reason || null };
        if (decision === 'approve') {
          setStatus(s, 'working', ts);
          s.lastAction = '已批准，继续执行…';
          pushLog(s, ts, 'ok', ev.viaPanel ? '你在值更台批准并直接放行了该操作' : '你在值更台批准了该操作');
        } else {
          setStatus(s, 'working', ts);
          s.lastAction = '已拒绝该请求，Agent 正在调整方案…';
          pushLog(s, ts, 'warn', ev.reason ? ('你拒绝了该操作：' + ev.reason) : '你拒绝了该操作，Agent 将换方案');
        }
      } else if (ev.reason) {
        s.lastAction = '已拒绝：' + clip(ev.reason, 60);
      }
    } else if (type === 'approval_release') {
      // The blocking hook was released without a panel decision (timeout or "handle in terminal").
      if (s.permission && (!ev.requestId || s.permission.requestId === ev.requestId)) {
        var timedOut = ev.reason === 'timeout';
        s.permission = null;
        s.waitReason = null;
        setStatus(s, 'idle', ts);
        s.lastAction = timedOut ? '审批超时，已退回终端确认' : '已退回终端手动确认';
        pushLog(s, ts, 'warn', timedOut ? '审批等待超时，Hook 已释放，Agent 回到终端提示' : '你选择了退回终端手动确认该请求');
      }
    } else if (type === 'managed_exit') {
      s.permission = null;
      s.waitReason = null;
      setStatus(s, 'idle', ts);
      s.lastAction = '托管进程异常退出（退出码 ' + (ev.code == null ? '未知' : ev.code) + '）';
      pushLog(s, ts, 'error', s.lastAction);
      effects.push({
        type: 'task_failed',
        sessionId: sid,
        title: '托管任务失败 · ' + s.label,
        body: s.label + ' 的托管进程异常退出（退出码 ' + (ev.code == null ? '未知' : ev.code) + '），请到终端查看日志'
      });
    } else if (type === 'log') {
      var lineText = String(ev.text == null ? '' : ev.text).replace(/\r/g, '');
      if (lineText) {
        s.outputLogs.push({ at: ts, stream: ev.stream || 'stdout', text: lineText.slice(0, 500) });
        if (s.outputLogs.length > 150) s.outputLogs.shift();
        if (ev.updateAction) s.lastAction = clip(lineText, 90);
        if (ev.alert) {
          effects.push({ type: 'task_failed', sessionId: sid, title: ev.alertTitle || '运行提示 · ' + s.label, body: clip(lineText, 120) });
        }
      }
    } else if (type === 'ack_stuck') {
      s.stuckReason = null;
      setStatus(s, 'idle', ts);
      s.lastAction = '已人工接管，暂停重试告警';
      pushLog(s, ts, 'warn', '你已接管该会话并忽略本次卡死告警');
    } else if (type === 'idle' || type === 'clear_session') {
      if (type === 'clear_session') {
        delete state.sessions[sid];
        state.order = state.order.filter(function (id) { return id !== sid; });
        return { state: state, effects: effects };
      }
      s.permission = null;
      setStatus(s, 'idle', ts);
    }

    if (s.contextUsedPct < CONTEXT_WARN_PCT - 10) s.contextWarned = false;
    if (isNew) {
      state.order.push(sid);
      pushLog(s, ts, 'info', s.harness === 'codex' ? 'Codex 会话接入' : '会话接入');
    }
    state.sessions[sid] = s;
    return { state: state, effects: effects };
  }

  function listSessions(state) {
    return Object.keys(state.sessions || {}).map(function (id) { return state.sessions[id]; });
  }

  function sortSessions(sessions, ts) {
    var now = ts || nowMs();
    return sessions.slice().sort(function (a, b) {
      var pa = STATUS_PRIORITY[a.status] != null ? STATUS_PRIORITY[a.status] : 9;
      var pb = STATUS_PRIORITY[b.status] != null ? STATUS_PRIORITY[b.status] : 9;
      if (pa !== pb) return pa - pb;
      if (a.status === 'waiting') {
        var ta = a.permission ? a.permission.requestedAt : a.statusSince;
        var tb = b.permission ? b.permission.requestedAt : b.statusSince;
        return ta - tb;
      }
      return (b.lastEventAt || 0) - (a.lastEventAt || 0);
    });
  }

  function summarizeState(state) {
    var list = listSessions(state);
    var counts = { working: 0, waiting: 0, done: 0, idle: 0, stuck: 0 };
    var tokensIn = 0, tokensOut = 0, tools = 0, maxWait = 0;
    var now = nowMs();
    list.forEach(function (s) {
      counts[s.status] = (counts[s.status] || 0) + 1;
      tokensIn += s.stats.tokensIn || 0;
      tokensOut += s.stats.tokensOut || 0;
      tools += s.stats.toolCalls || 0;
      if (s.status === 'waiting') {
        var since = s.permission ? s.permission.requestedAt : s.statusSince;
        maxWait = Math.max(maxWait, Math.max(0, now - since));
      }
    });
    return {
      total: list.length,
      counts: counts,
      needsYou: counts.waiting + counts.stuck,
      tokensIn: tokensIn,
      tokensOut: tokensOut,
      tools: tools,
      maxWaitMs: maxWait
    };
  }

  function normalizeIncoming(raw, receivedAt) {
    raw = raw || {};
    var ts = raw.ts || receivedAt || nowMs();
    var hk = raw.hook_event_name || raw.hookEventName || '';
    var cwd = raw.cwd || raw.working_directory || raw.workingDirectory || '';
    var sid = raw.session_id || raw.sessionId || raw.thread_id || '';
    if (!sid) sid = 'local-' + (baseName(cwd || 'default'));
    var tool = raw.tool_name || raw.toolName || raw.tool || null;
    var input = raw.tool_input || raw.toolInput || raw.input || null;
    var base = { sessionId: String(sid), cwd: cwd, ts: ts, harness: raw.harness || 'claude-code', model: raw.model || null };

    if (hk) {
      if (hk === 'SessionStart') return Object.assign(base, { type: 'session_start', pid: raw.pid || null });
      if (hk === 'UserPromptSubmit') return Object.assign(base, { type: 'prompt', prompt: raw.prompt || '' });
      if (hk === 'PreToolUse') return Object.assign(base, { type: 'pre_tool', tool: tool, input: input || {} });
      if (hk === 'PostToolUse' || hk === 'PostToolUseFailure') {
        return Object.assign(base, {
          type: 'post_tool', tool: tool, input: input || {}, response: raw.tool_response || raw.toolResponse || raw.error,
          ok: hk === 'PostToolUseFailure' ? false : undefined
        });
      }
      if (hk === 'Notification') return Object.assign(base, {
        type: 'notification', message: raw.message || '',
        notificationType: raw.notification_type || raw.notificationType || '',
        hookless: raw.hookless === true,
        tool: tool, input: input
      });
      if (hk === 'PermissionRequest') return Object.assign(base, { type: 'permission_request', tool: tool, input: input || {} });
      if (hk === 'Stop' || hk === 'SubagentStop') {
        return Object.assign(base, { type: 'stop', summary: raw.last_assistant_message || raw.summary || '' });
      }
    }

    if (raw.type === 'agent-turn-complete' || raw.type === 'turn-complete') {
      var msgs = raw['input-messages'] || raw.inputMessages || [];
      return Object.assign(base, {
        type: 'stop',
        harness: 'codex',
        summary: raw['last-assistant-message'] || raw.summary || '',
        lastPrompt: Array.isArray(msgs) && msgs.length ? msgs[msgs.length - 1] : undefined
      });
    }
    if (raw.type === 'codex_notify') {
      return Object.assign(base, { type: 'stop', harness: 'codex', summary: raw.summary || '' });
    }
    if (raw.type) {
      var out = Object.assign({}, raw);
      out.sessionId = String(sid);
      out.ts = ts;
      if (!out.harness) out.harness = base.harness;
      return out;
    }
    return Object.assign(base, { type: 'notification', message: '收到外部状态上报' });
  }

  return {
    STATUS_PRIORITY: STATUS_PRIORITY,
    STATUS_LABEL: STATUS_LABEL,
    STREAK_THRESHOLD: STREAK_THRESHOLD,
    CONTEXT_WARN_PCT: CONTEXT_WARN_PCT,
    MAX_STORED_TEXT: MAX_STORED_TEXT,
    createState: function () { return { sessions: {}, order: [] }; },
    applyEvent: applyEvent,
    listSessions: listSessions,
    sortSessions: sortSessions,
    summarizeState: summarizeState,
    summarizeTool: summarizeTool,
    normalizeIncoming: normalizeIncoming
  };
});
