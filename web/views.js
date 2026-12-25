(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../src/shared/state-machine.js'),
      require('../src/shared/diff.js')
    );
  } else {
    root.VigilViews = factory(root.VigilState, root.VigilDiff);
  }
})(typeof self !== 'undefined' ? self : this, function (SM, DiffKit) {
  'use strict';

  var STATUS_LABEL = (SM && SM.STATUS_LABEL) || {
    waiting: '等你批准', stuck: '疑似卡死', working: '执行中', done: '本轮完成', idle: '空闲'
  };
  var HARNESS_LABEL = { 'claude-code': 'Claude Code', codex: 'Codex', custom: 'Custom' };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function num(n, fallback) {
    n = Number(n);
    return isFinite(n) ? n : (fallback || 0);
  }

  function tsNow(nowTs) {
    return typeof nowTs === 'number' && isFinite(nowTs) ? nowTs : Date.now();
  }

  function fmtDur(ms) {
    var s = Math.max(0, Math.floor(num(ms, 0) / 1000));
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm ' + (s % 60) + 's';
    var h = Math.floor(m / 60);
    return h + 'h ' + (m % 60) + 'm';
  }

  function fmtTokens(n) {
    n = Math.max(0, num(n, 0));
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(Math.round(n));
  }

  function fmtClock(ts) {
    var d = new Date(ts == null ? Date.now() : num(ts, Date.now()));
    function p(n) { return n < 10 ? '0' + n : String(n); }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function icon(name, cls) {
    return '<svg class="icon' + (cls ? ' ' + esc(cls) : '') + '" aria-hidden="true"><use href="#i-' + esc(name) + '"/></svg>';
  }

  function statusKey(status) {
    return STATUS_LABEL[status] ? status : 'idle';
  }

  function badgeHtml(status) {
    var st = statusKey(status);
    return '<span class="badge ' + st + '"><span class="b-dot"></span>' + esc(STATUS_LABEL[st]) + '</span>';
  }

  function harnessTag(h) {
    var codex = h === 'codex';
    var label = HARNESS_LABEL[h] || 'Claude Code';
    return '<span class="harness-tag' + (codex ? ' codex' : '') + '">' + esc(label) + '</span>';
  }

  function sinceOf(s) {
    if (s && s.status === 'waiting' && s.permission && s.permission.requestedAt) return num(s.permission.requestedAt);
    return num(s && s.statusSince, Date.now());
  }

  function timerHtml(s, now) {
    var since = sinceOf(s);
    var prefix = s && s.status === 'stuck' ? '已持续 ' : s && s.status === 'working' ? '运行 ' : s && s.status === 'waiting' ? '等待 ' : '更新 ';
    return '<span class="timer-prefix">' + prefix + '</span><span data-q-timer="' + since + '">' + fmtDur(now - since) + '</span>';
  }

  function pathSpans(path) {
    var p = String(path == null ? '' : path);
    var idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    if (idx < 0) return '<span class="path-base">' + esc(p || '(未指定路径)') + '</span>';
    return '<span class="path-dir">' + esc(p.slice(0, idx + 1)) + '</span><span class="path-base">' + esc(p.slice(idx + 1)) + '</span>';
  }

  function safeToolDiff(tool, input) {
    if (!DiffKit || typeof DiffKit.toolInputToDiff !== 'function') return null;
    try { return DiffKit.toolInputToDiff(tool, input); } catch (e) { return null; }
  }

  function normalizeRowType(type) {
    return type === 'add' || type === 'del' || type === 'meta' ? type : 'context';
  }

  function renderDiffRows(rows) {
    return rows.map(function (r) {
      var type = normalizeRowType(r && r.type);
      var sign = type === 'add' ? '+' : type === 'del' ? '-' : type === 'meta' ? '@@' : ' ';
      var cls = type === 'add' ? 'dl-add' : type === 'del' ? 'dl-del' : type === 'meta' ? 'dl-meta' : 'dl-ctx';
      return '<div class="dl ' + cls + '"><span class="dl-sign">' + sign + '</span><span class="dl-text">' + esc(r && r.text != null ? r.text : '') + '</span></div>';
    }).join('');
  }

  function diffRowsHtml(rows, opts) {
    rows = Array.isArray(rows) ? rows : [];
    opts = opts || {};
    var maxLines = opts.maxLines != null ? Math.max(0, Math.floor(num(opts.maxLines, 0))) : null;
    var inner;
    if (maxLines != null && rows.length > maxLines) {
      var first = rows.slice(0, maxLines);
      var rest = rows.slice(maxLines);
      inner = renderDiffRows(first) +
        '<details class="diff-more"><summary>展开剩余 ' + rest.length + ' 行</summary>' + renderDiffRows(rest) + '</details>';
    } else {
      inner = renderDiffRows(rows);
    }
    if (!inner) inner = '<div class="dl dl-ctx"><span class="dl-sign"> </span><span class="dl-text">（无文本差异）</span></div>';
    return '<div class="diff-block">' + inner + '</div>';
  }

  function diffPills(added, removed) {
    return '<span class="diff-add-pill">+' + num(added, 0) + '</span><span class="diff-del-pill">-' + num(removed, 0) + '</span>';
  }

  function fileDiffCard(file, opts) {
    var kindTag = opts && opts.kind === 'write' ? '<span class="preview-note">写入新文件内容预览</span>' : '';
    return '<div class="diff-file-card">' +
      '<div class="diff-file-head">' +
        '<div class="diff-file-name">' + icon('file') + '<span class="mono">' + pathSpans(file.path) + '</span>' + kindTag + '</div>' +
        '<div class="diff-file-stats">' + diffPills(file.stats ? file.stats.added : file.added, file.stats ? file.stats.removed : file.removed) + '</div>' +
      '</div>' + diffRowsHtml(file.rows, opts) + '</div>';
  }

  function pulseHtml(s) {
    var rt = Array.isArray(s.recentTools) ? s.recentTools.slice(-22) : [];
    var bars = '';
    var i;
    for (i = rt.length; i < 22; i++) bars += '<span class="pulse-placeholder"></span>';
    for (i = 0; i < rt.length; i++) {
      var t = rt[i] || {};
      var h = t.ok ? 8 + ((num(t.at) >> 3) + i * 3) % 14 : 23;
      var cls = 'pulse-bar' + (t.ok ? '' : ' fail') + (i === rt.length - 1 ? ' latest' : '');
      bars += '<span class="' + cls + '" style="height:' + h + 'px" title="' + esc(t.text || t.name || '') + '"></span>';
    }
    return '<div class="pulse-wrap">' +
      '<div class="pulse-caption"><span>工具活动脉冲</span><span>' + (rt.length ? '近 ' + rt.length + ' 次调用' : '暂无工具调用') + '</span></div>' +
      '<div class="pulse-strip">' + bars + '</div></div>';
  }

  function queueKind(s) {
    var p = s.permission || {};
    var tool = p.tool || '';
    if (s.status === 'stuck') return { label: '重试风暴', cls: 'storm', icon: 'flame' };
    if (p.kind === 'question' || tool === 'AskUserQuestion') return { label: '提问', cls: 'question', icon: 'help' };
    if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool) || (p.input && (p.input.old_string != null || p.input.new_string != null))) {
      return { label: '代码修改', cls: 'code', icon: 'diff' };
    }
    return { label: '命令权限', cls: 'bash', icon: 'terminal' };
  }

  function queueList(actionableSessions, selectedSid, nowTs) {
    var list = Array.isArray(actionableSessions) ? actionableSessions : [];
    var now = tsNow(nowTs);
    if (!list.length) {
      return '<div class="queue-empty"><div class="empty-icon">' + icon('check') + '</div>' +
        '<div class="empty-title">待办已全部清空</div>' +
        '<div class="empty-sub">新的审批请求、提问或重试风暴会实时出现在这里。</div></div>';
    }
    return list.map(function (s) {
      var kind = queueKind(s);
      var active = String(s.id) === String(selectedSid);
      var p = s.permission || {};
      var summary = s.status === 'stuck'
        ? (s.stuckReason || s.lastAction || '同一工具连续失败，疑似陷入重试循环')
        : (p.summary || (p.input && p.input.command) || p.detail || s.lastAction || 'Agent 正在等待你的处理');
      var sub = p.tool && kind.cls !== 'bash' ? p.tool + ' · ' : '';
      return '<div class="q-item' + (active ? ' active' : '') + (s.status === 'stuck' ? ' is-stuck' : '') + '" data-qsid="' + esc(s.id) + '" role="button" tabindex="0">' +
        '<div class="q-top"><span class="q-kind q-kind-' + kind.cls + '">' + icon(kind.icon) + esc(kind.label) + '</span>' +
          '<span class="q-wait">' + icon('clock') + timerHtml(s, now) + '</span></div>' +
        '<div class="q-title-row"><strong class="q-label">' + esc(s.label || s.id) + '</strong>' +
          '<span class="q-harness">' + (s.harness === 'codex' ? 'Codex' : 'Claude') + '</span></div>' +
        '<div class="q-summary" title="' + esc(summary) + '">' + esc(sub + summary) + '</div>' +
      '</div>';
    }).join('');
  }

  function reviewBody(s) {
    var html = '';
    var p = s.permission;
    if (s.status === 'stuck') {
      html += '<div class="stuck-alert">' +
        '<div class="stuck-alert-icon">' + icon('flame') + '</div>' +
        '<div class="stuck-alert-main"><div class="stuck-alert-title">防 Token 烧穿警报 · Agent 疑似陷入重试风暴</div>' +
          '<p class="stuck-reason">' + esc(s.stuckReason || '检测到同一调用连续失败') + '</p>' +
          (s.lastAction ? '<div class="stuck-cmd mono">$ ' + esc(String(s.lastAction).replace(/^\$\s+/, '')) + '</div>' : '') +
          '<p class="stuck-advice">建议不要在值更台盲目连续放行：先去终端确认测试或环境根因，或点击「忽略告警」暂停本次告警并人工接管。</p>' +
          '<div class="stuck-btns">' +
            '<button data-ract="focus" data-sid="' + esc(s.id) + '" type="button" class="btn btn-danger-solid">' + icon('terminal') + '去终端查看</button>' +
            '<button data-ract="ack" data-sid="' + esc(s.id) + '" type="button" class="btn btn-ghost">忽略告警</button>' +
          '</div></div></div>';
    }

    if (p) {
      var d = safeToolDiff(p.tool, p.input);
      var input = p.input || {};
      html += '<div class="review-section-head"><div class="section-eyebrow">' + icon('zap') + '审批请求详情</div>' +
        (p.tool ? '<span class="tool-chip mono">' + esc(p.tool) + '</span>' : '') + '</div>';

      if (d) {
        html += fileDiffCard({ path: d.file, rows: d.rows, stats: d.stats }, { maxLines: 24, kind: d.kind });
        if (p.summary) html += '<div class="request-caption">' + esc(p.summary) + (p.detail ? '<span> · ' + esc(p.detail) + '</span>' : '') + '</div>';
      } else if (p.tool === 'Bash' || input.command) {
        var cmd = input.command || p.summary || '';
        html += '<div class="terminal-card">' +
          '<div class="terminal-bar"><div class="term-dots"><span></span><span></span><span></span></div>' +
            '<div class="terminal-title">' + icon('terminal') + 'Bash · 待执行命令预览</div><span class="terminal-tag">Shell</span></div>' +
          '<pre class="terminal-code"><span class="term-dollar">$</span> ' + esc(cmd) + '</pre>' +
          (p.detail ? '<div class="terminal-foot">' + esc(p.detail) + '</div>' : '') + '</div>';
        if (p.summary) html += '<div class="request-caption">' + esc(p.summary) + '</div>';
      } else if (p.kind === 'question') {
        var q0 = Array.isArray(input.questions) && input.questions[0] ? input.questions[0] : {};
        var qText = q0.question || p.summary || p.detail || 'Agent 需要你确认下一步方向';
        html += '<div class="question-card">' +
          '<div class="question-head">' + icon('help') + '<span>Agent 向你提问</span></div>' +
          '<div class="question-text">' + esc(qText) + '</div>';
        if (Array.isArray(q0.options) && q0.options.length) {
          html += '<div class="option-list">';
          q0.options.forEach(function (opt, idx) {
            opt = opt || {};
            html += '<div class="q-option-card"><span class="option-index">' + (idx + 1) + '</span>' +
              '<div><div class="option-label">' + esc(opt.label || opt.value || ('方案 ' + (idx + 1))) + '</div>' +
              (opt.description ? '<div class="option-desc">' + esc(opt.description) + '</div>' : '') + '</div></div>';
          });
          html += '</div>';
        } else if (p.detail && p.detail !== qText) {
          html += '<p class="question-detail">' + esc(p.detail) + '</p>';
        }
        html += '<p class="question-detail">请在终端选择答案；值更台只展示问题和选项，无法回传。</p>';
        html += '</div>';
      } else {
        html += '<div class="generic-permission">' +
          '<div class="gp-tool">' + icon('layers') + '<span>请求调用工具 <b>' + esc(p.tool || 'Tool') + '</b></span></div>' +
          '<div class="gp-summary">' + esc(p.summary || s.lastAction || '请求执行工具权限') + '</div>' +
          (p.detail ? '<div class="gp-detail">' + esc(p.detail) + '</div>' : '') +
          (p.input && Object.keys(p.input).length ? '<pre class="gp-json">' + esc(JSON.stringify(p.input, null, 2)) + '</pre>' : '') +
        '</div>';
      }
    } else if (s.status !== 'stuck') {
      html += '<div class="activity-card">' +
        '<div class="activity-icon">' + icon(s.status === 'done' ? 'check' : 'zap') + '</div>' +
        '<div><div class="activity-title">当前状态：' + esc(STATUS_LABEL[statusKey(s.status)]) + '</div>' +
        '<div class="activity-action mono">' + esc(s.lastAction || '等待 Agent 上报动态') + '</div></div></div>';
    }
    return html;
  }

  function reviewPane(sessionOrNull, mode, nowTs) {
    var now = tsNow(nowTs);
    mode = mode === 'live' ? 'live' : 'sim';
    if (!sessionOrNull) {
      return '<section class="review-card review-zero">' +
        '<div class="zero-rings"><div class="zero-core">' + icon('check') + '</div></div>' +
        '<h3>Inbox Zero · 全部处理完毕</h3>' +
        '<p>当前没有等待你批准的 Agent 请求。你可以继续专注手头工作，或派出一批新的并行任务。</p>' +
        '<div class="zero-tips"><span><kbd>J</kbd><kbd>K</kbd> 切换队列</span><span><kbd>N</kbd> 新建任务</span><span><kbd>Ctrl K</kbd> 命令面板</span></div>' +
      '</section>';
    }

    var s = sessionOrNull;
    var sid = esc(s.id);
    var actionsHtml = '';
    var hint = mode === 'live'
      ? '实时模式：若 Hook 处于等待中，批准/拒绝会直接下发到 Claude Code；超时未处理自动回退终端确认'
      : '演示模式：点击批准可立即观察模拟会话继续执行';
    var pInfo = s.permission || null;
    var isQuestionCard = !!(pInfo && (pInfo.kind === 'question' || pInfo.tool === 'AskUserQuestion'));
    var isHookless = !!(pInfo && pInfo.hookless);
    if (s.status === 'waiting' && isQuestionCard) {
      actionsHtml =
        '<div class="review-btn-row">' +
          '<button data-ract="focus" data-sid="' + sid + '" type="button" class="btn btn-ghost">' + icon('focus') + '去终端窗口回答</button>' +
          (mode === 'live' ? '<button data-ract="terminal" data-sid="' + sid + '" class="btn btn-ghost">标记为已处理</button>' : '') +
        '</div>';
      hint = '这是 Agent 的提问：选项需要在终端里选择，值更台只做展示，无法回传答案。';
    } else if (s.status === 'waiting' && isHookless) {
      actionsHtml =
        '<div class="review-btn-row">' +
          '<button data-ract="focus" data-sid="' + sid + '" type="button" class="btn btn-ghost">' + icon('focus') + '去终端窗口确认</button>' +
          (mode === 'live' ? '<button data-ract="terminal" data-sid="' + sid + '" class="btn btn-ghost">已在终端处理</button>' : '') +
        '</div>';
      hint = '该请求未挂起值更台 Hook（可能已超时退回终端，或未安装 PermissionRequest Hook），请在终端确认。';
    } else if (s.status === 'waiting') {
      actionsHtml =
        '<input id="rejectReasonInput" class="reject-reason-input" type="text" placeholder="拒绝理由（可选，会作为反馈发给 Agent）…">' +
        '<div class="review-btn-row">' +
          '<button data-ract="approve" data-sid="' + sid + '" class="btn btn-approve">批准放行 <kbd>A</kbd></button>' +
          '<button data-ract="deny" data-sid="' + sid + '" class="btn btn-deny">拒绝 <kbd>D</kbd></button>' +
          (mode === 'live' ? '<button data-ract="terminal" data-sid="' + sid + '" class="btn btn-ghost">退回终端确认</button>' : '') +
          '<button data-ract="focus" data-sid="' + sid + '" type="button" class="btn btn-ghost">' + icon('focus') + '去终端窗口</button>' +
        '</div>';
    } else {
      actionsHtml = '<div class="review-btn-row">' +
        '<button data-ract="focus" data-sid="' + sid + '" type="button" class="btn btn-ghost">' + icon('terminal') + '去终端窗口</button>' +
        (s.status === 'stuck' ? '<button data-ract="ack" data-sid="' + sid + '" type="button" class="btn btn-secondary">忽略告警并接管</button>' : '') +
        '<button data-ract="diff" data-sid="' + sid + '" type="button" class="btn btn-ghost">' + icon('diff') + '查看会话改动</button>' +
      '</div>';
    }

    var recentEvents = Array.isArray(s.events) ? s.events.slice(0, 3) : [];
    var activityHtml = recentEvents.length
      ? '<div class="review-activity"><div class="ra-head">Agent 近期动态<span>最近 ' + recentEvents.length + ' 条事件</span></div>' +
        recentEvents.map(function (ev) {
          ev = ev || {};
          return '<div class="ra-row"><span class="ra-dot lv-' + esc(ev.level || 'info') + '"></span><span class="ra-text">' + esc(ev.text) + '</span><span class="ra-time mono">' + fmtClock(ev.at) + '</span></div>';
        }).join('') + '</div>'
      : '';

    return '<section class="review-card">' +
      '<header class="review-head">' +
        '<div class="review-breadcrumb mono" title="' + esc(s.cwd || '') + '">' + icon('folder') + '<span>' + esc(s.cwd || '~/project') + '</span></div>' +
        '<div class="review-title-row">' +
          '<div class="review-title-left"><h2>' + esc(s.label || s.id) + '</h2>' +
            (s.branch ? '<span class="branch-pill mono">' + icon('branch') + esc(s.branch) + '</span>' : '') +
            harnessTag(s.harness) + badgeHtml(s.status) + '</div>' +
          '<div class="review-timer">' + icon('clock') + '<span>' + timerHtml(s, now) + '</span></div>' +
        '</div>' +
      '</header>' +
      '<div class="review-body">' + reviewBody(s) + activityHtml +
        '<div class="context-quote">' +
          '<div class="quote-label">' + icon('message') + '<span>原始任务指令</span>' + (s.model ? '<span class="quote-model mono">' + esc(s.model) + '</span>' : '') + '</div>' +
          '<blockquote>' + esc(s.lastPrompt || '暂无原始任务指令记录') + '</blockquote>' +
          '<div class="quote-meta mono">' + icon('terminal') + '<span>' + esc(s.cwd || '') + '</span></div>' +
        '</div>' +
      '</div>' +
      '<footer class="review-actions">' + actionsHtml +
        '<div class="review-foot-hint"><span>' + esc(hint) + '</span><span class="review-kbd-hint"><kbd>J</kbd><kbd>K</kbd> 切换</span></div>' +
      '</footer>' +
    '</section>';
  }

  function distinctFiles(edits) {
    var map = {};
    (edits || []).forEach(function (e) { if (e && e.file_path) map[e.file_path] = true; });
    return Object.keys(map).length;
  }

  function kbCard(s, now) {
    var edits = Array.isArray(s.editHistory) ? s.editHistory : [];
    var buttons = '';
    if (s.status === 'waiting') {
      buttons = '<button type="button" class="kb-btn kb-approve" data-ract="approve" data-sid="' + esc(s.id) + '">' + icon('check') + '批准</button>' +
        '<button type="button" class="kb-btn kb-deny" data-ract="deny" data-sid="' + esc(s.id) + '">' + icon('x') + '拒绝</button>';
    } else {
      buttons = '<button type="button" class="kb-btn" data-ract="focus" data-sid="' + esc(s.id) + '">' + icon('focus') + '去终端</button>' +
        '<button type="button" class="kb-btn" data-ract="diff" data-sid="' + esc(s.id) + '">' + icon('diff') + '看 Diff</button>';
    }
    return '<article class="kb-card" data-card-sid="' + esc(s.id) + '">' +
      '<div class="kb-top"><strong class="kb-title">' + esc(s.label || s.id) + '</strong>' + badgeHtml(s.status) + '</div>' +
      '<div class="kb-submeta">' + harnessTag(s.harness) +
        (s.branch ? '<span class="kb-branch mono">' + icon('branch') + esc(s.branch) + '</span>' : '') + '</div>' +
      '<div class="kb-action mono" title="' + esc(s.lastAction || '') + '">' + esc(s.lastAction || s.lastPrompt || '等待任务指令') + '</div>' +
      '<div class="kb-meta"><span>' + (edits.length ? edits.length + ' 处文件修改' : '上下文约 ' + Math.round(num(s.contextUsedPct)) + '%') + '</span><span>' + fmtDur(now - sinceOf(s)) + '</span></div>' +
      '<div class="kb-actions">' + buttons + '</div>' +
    '</article>';
  }

  function board(sessions, mode, nowTs) {
    var list = Array.isArray(sessions) ? sessions : [];
    var now = tsNow(nowTs);
    var cols = [
      { cls: 'waiting', title: '待我处理', match: function (s) { return s.status === 'waiting' || s.status === 'stuck'; } },
      { cls: 'working', title: '执行中', match: function (s) { return s.status === 'working'; } },
      { cls: 'done', title: '待验收', match: function (s) { return s.status === 'done'; } },
      { cls: 'idle', title: '空闲待命', match: function (s) { return s.status === 'idle'; } }
    ];
    return '<div class="kanban-board">' + cols.map(function (col) {
      var items = list.filter(col.match);
      var cards = items.length
        ? items.map(function (s) { return kbCard(s, now); }).join('')
        : '<div class="kb-empty">暂无会话卡片</div>';
      return '<section class="kb-col kb-col-' + col.cls + '">' +
        '<header class="kb-col-head"><span class="kb-col-dot"></span><h3>' + col.title + '</h3><span class="kb-count">' + items.length + '</span></header>' +
        '<div class="kb-list">' + cards + '</div></section>';
    }).join('') + '</div>';
  }

  function fleet(sessions, filter, query, nowTs) {
    var list = Array.isArray(sessions) ? sessions : [];
    filter = filter || 'all';
    var q = String(query || '').trim().toLowerCase();
    var now = tsNow(nowTs);
    var filtered = list.filter(function (s) {
      if (filter !== 'all' && s.status !== filter) return false;
      if (!q) return true;
      var hay = [s.label, s.cwd, s.branch, s.lastPrompt, s.lastAction].join(' ').toLowerCase();
      return hay.indexOf(q) !== -1;
    });
    if (!filtered.length) {
      return '<div class="empty-box fleet-empty">' +
        '<div class="empty-icon">' + icon('radar') + '</div>' +
        '<div class="empty-title">' + (list.length ? '没有匹配的会话' : '雷达扫描中 · 暂无会话') + '</div>' +
        '<div class="empty-sub">' + (list.length ? '试试调整状态筛选或搜索关键词。' : '点击「+ 新建 Agent 任务」派发自托管会话，或切到实时监控接入本地 Claude Code。') + '</div></div>';
    }
    return filtered.map(function (s) {
      var st = s.stats || {};
      var ctx = Math.max(0, Math.min(100, num(s.contextUsedPct, 0)));
      var ctxCls = ctx > 90 ? 'danger' : ctx > 80 ? 'warn' : '';
      var edits = Array.isArray(s.editHistory) ? s.editHistory : [];
      var changes = edits.length && DiffKit && DiffKit.historyToFileChanges ? DiffKit.historyToFileChanges(edits) : [];
      var added = 0, removed = 0;
      changes.forEach(function (f) { added += f.added || 0; removed += f.removed || 0; });
      return '<article class="session-card" data-card-sid="' + esc(s.id) + '" data-status="' + statusKey(s.status) + '">' +
        '<div class="sc-head"><div class="sc-title-wrap"><div class="sc-name">' + esc(s.label || s.id) + '</div>' + harnessTag(s.harness) + '</div>' + badgeHtml(s.status) + '</div>' +
        '<div class="sc-meta">' +
          (s.branch ? '<span class="sc-branch mono">' + icon('branch') + esc(s.branch) + '</span>' : '<span class="sc-branch mono">main</span>') +
          '<span class="sc-since">' + timerHtml(s, now) + '</span></div>' +
        '<div class="cmd-box">' + (String(s.lastAction || '').indexOf('$') === 0 ? '' : icon('terminal')) + '<span class="cmd-text mono" title="' + esc(s.lastAction || '') + '">' + esc(s.lastAction || '会话已连接，等待指令') + '</span>' + (s.status === 'working' ? '<span class="caret"></span>' : '') + '</div>' +
        (s.status === 'stuck' && s.stuckReason ? '<div class="stuck-msg">' + icon('alert') + '<span>' + esc(s.stuckReason) + '</span></div>' : '') +
        pulseHtml(s) +
        '<div class="ctx-block"><div class="ctx-labels"><span>Token≈ <b>' + fmtTokens(num(st.tokensIn) + num(st.tokensOut)) + '</b></span><span>上下文≈ <b>' + Math.round(ctx) + '%</b></span></div>' +
          '<div class="ctx-track"><div class="ctx-fill ' + ctxCls + '" style="width:' + ctx.toFixed(1) + '%"></div></div></div>' +
        '<div class="sc-prompt" title="' + esc(s.lastPrompt || '') + '"><b>指令</b> · ' + esc(s.lastPrompt || s.lastSummary || '等待用户下发指令') + '</div>' +
        '<div class="sc-foot"><span class="sc-files">' + (edits.length ? '已修改 ' + distinctFiles(edits) + ' 个文件' : '工具调用 ' + num(st.toolCalls) + ' 次') + '</span>' +
          (edits.length ? '<button type="button" class="sc-diff-btn" data-ract="diff" data-sid="' + esc(s.id) + '">' + icon('diff') + 'Diff +' + added + '/-' + removed + '</button>' : '') + '</div>' +
      '</article>';
    }).join('');
  }

  function changesFiles(files, selectedIndex) {
    files = Array.isArray(files) ? files : [];
    if (!files.length) {
      return '<div class="empty-box compact"><div class="empty-icon">' + icon('diff') + '</div>' +
        '<div class="empty-title">暂无变更文件</div><div class="empty-sub">当前会话还没有代码修改记录，或所选目录没有未提交差异。</div></div>';
    }
    return files.map(function (f, i) {
      f = f || {};
      var st = f.status === 'A' || f.status === 'D' ? f.status : 'M';
      return '<button type="button" class="file-item' + (i === selectedIndex ? ' active' : '') + '" data-cfile="' + i + '" title="' + esc(f.path) + '">' +
        '<span class="file-status st-' + st + '">' + st + '</span>' +
        '<span class="file-path mono">' + pathSpans(f.path) + '</span>' +
        '<span class="file-stats"><span class="fa">+' + num(f.added, 0) + '</span> <span class="fr">-' + num(f.removed, 0) + '</span></span>' +
      '</button>';
    }).join('');
  }

  function changesDiff(fileOrNull, opts) {
    if (!fileOrNull) {
      return '<div class="changes-empty"><div class="empty-icon">' + icon('diff') + '</div>' +
        '<h3>选择文件查看完整 Diff</h3><p>左侧列出当前会话或 Git 工作区的全部代码变更，点击任意文件即可逐行审查。</p></div>';
    }
    var f = fileOrNull;
    var rows;
    if (Array.isArray(f.rows)) {
      rows = f.rows;
    } else {
      rows = [];
      (Array.isArray(f.hunks) ? f.hunks : []).forEach(function (h) {
        h = h || {};
        rows.push({ type: 'meta', text: h.header || '' });
        (Array.isArray(h.lines) ? h.lines : []).forEach(function (l) {
          l = l || {};
          rows.push({ type: normalizeRowType(l.type), text: l.text != null ? l.text : '' });
        });
      });
    }
    var stLabel = f.status === 'A' ? '新增文件' : f.status === 'D' ? '删除文件' : '修改文件';
    return '<div class="changes-diff">' +
      '<div class="diff-pane-head"><div class="diff-pane-path mono">' + icon('file') + '<span>' + pathSpans(f.path) + '</span><em>' + stLabel + '</em></div>' +
        '<div class="diff-file-stats">' + diffPills(f.added, f.removed) + '</div></div>' +
      '<div class="diff-pane-body">' + diffRowsHtml(rows, opts) + '</div>' +
    '</div>';
  }

  function kvRow(k, v) {
    return '<dt>' + esc(k) + '</dt><dd>' + esc(v == null || v === '' ? '-' : v) + '</dd>';
  }

  function drawer(session, tab, mode) {
    var s = session;
    if (!s) return '';
    tab = tab === 'diff' || tab === 'logs' ? tab : 'overview';
    mode = mode === 'live' ? 'live' : 'sim';
    var st = s.stats || {};
    var body = '';

    if (tab === 'overview') {
      var events = Array.isArray(s.events) ? s.events : [];
      var timeline = events.length
        ? events.map(function (ev) {
          ev = ev || {};
          return '<div class="tl-item ' + esc(ev.level || 'info') + '"><div class="tl-time">' + fmtClock(ev.at) + '</div><div class="tl-text">' + esc(ev.text) + '</div></div>';
        }).join('')
        : '<div class="drawer-muted">暂无事件记录</div>';
      body =
        '<div class="drawer-section"><h4>会话信息</h4><dl class="kv-grid">' +
          kvRow('工作目录', s.cwd) + kvRow('Git 分支', s.branch) +
          kvRow('运行 Harness', HARNESS_LABEL[s.harness] || s.harness || 'Claude Code') + kvRow('模型', s.model) +
          kvRow('会话 ID', s.id) + kvRow('接入时长', fmtDur(Date.now() - num(s.createdAt, Date.now()))) +
        '</dl></div>' +
        '<div class="drawer-section"><h4>原始指令</h4><div class="prompt-box">' + esc(s.lastPrompt || '暂无原始指令记录') + '</div></div>' +
        (s.lastSummary ? '<div class="drawer-section"><h4>最近完成摘要</h4><div class="summary-box">' + esc(s.lastSummary) + '</div></div>' : '') +
        '<div class="drawer-section"><h4>运行指标</h4><div class="stat-mini-grid">' +
          '<div class="stat-mini"><div class="v">' + num(st.toolCalls) + '</div><div class="k">工具调用</div></div>' +
          '<div class="stat-mini"><div class="v">' + num(st.edits) + '</div><div class="k">文件修改</div></div>' +
          '<div class="stat-mini"><div class="v">' + num(st.errors) + '</div><div class="k">失败次数</div></div>' +
          '<div class="stat-mini"><div class="v">' + fmtTokens(st.tokensIn) + '</div><div class="k">输入 Token</div></div>' +
          '<div class="stat-mini"><div class="v">' + fmtTokens(st.tokensOut) + '</div><div class="k">输出 Token</div></div>' +
          '<div class="stat-mini"><div class="v">≈ ' + Math.round(num(s.contextUsedPct)) + '%</div><div class="k">上下文占用（估算）</div></div>' +
        '</div></div>' +
        '<div class="drawer-section"><h4>快捷操作</h4><div class="drawer-actions">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-drawer-act="focus">' + icon('focus') + '去终端</button>' +
          (s.managed ? '<button type="button" class="btn btn-danger btn-sm" data-drawer-act="kill">停止托管进程</button>' : '') +
          (mode === 'sim' ? '<button type="button" class="btn btn-ghost btn-sm" data-drawer-act="end">移除会话</button>' : '') +
        '</div></div>' +
        '<div class="drawer-section"><h4>继续给 Agent 发指令</h4><div class="drawer-send-row">' +
          '<input id="drawerPromptInput" type="text" placeholder="例如：补充边界条件测试，并检查类型定义…" autocomplete="off">' +
          '<button type="button" class="btn btn-primary" data-drawer-act="send">发送指令</button></div>' +
          (s.canSend ? '<p class="drawer-muted">该会话由 VigilDeck 托管，消息将直接写入进程 stdin。</p>' : '<p class="drawer-muted">非托管会话若不支持直发，会自动复制指令并尝试切到终端窗口。</p>') + '</div>' +
        '<div class="drawer-section"><h4>事件时间线</h4><div class="timeline">' + timeline + '</div></div>';
    } else if (tab === 'diff') {
      var files = DiffKit && DiffKit.historyToFileChanges ? DiffKit.historyToFileChanges(s.editHistory || []) : [];
      body = '<div class="drawer-section drawer-diff-section">';
      if (!files.length) {
        body += '<div class="drawer-empty">' + icon('diff') + '<p>该会话暂未记录代码修改</p></div>';
      } else {
        body += '<div class="drawer-diff-summary">共 ' + files.length + ' 个文件发生变更</div><div class="drawer-diff-list">' +
          files.map(function (f) { return fileDiffCard(f, {}); }).join('') + '</div>';
      }
      body += '</div>';
    } else {
      var logs = Array.isArray(s.outputLogs) ? s.outputLogs : [];
      body = '<div class="drawer-section drawer-logs-section">';
      if (!logs.length) {
        body += '<div class="drawer-empty log-empty">' + icon('terminal') + '<p>暂无托管进程输出。由「+ 新建任务」启动的托管会话会在此实时输出终端日志</p></div>';
      } else {
        body += '<div class="log-console">' + logs.map(function (l) {
          l = l || {};
          var stream = ['stdout', 'stderr', 'system', 'user'].indexOf(l.stream) >= 0 ? l.stream : 'stdout';
          return '<div class="log-line log-' + stream + '"><span class="log-time">' + fmtClock(l.at) + '</span><span class="log-stream">[' + stream + ']</span><span class="log-text">' + esc(l.text) + '</span></div>';
        }).join('') + '</div>';
      }
      body += '</div>';
    }

    return '<div class="drawer-head">' +
        '<div class="drawer-head-main"><div class="drawer-title">' + esc(s.label || s.id) + '</div>' +
          '<div class="drawer-badges">' + badgeHtml(s.status) + harnessTag(s.harness) + '</div></div>' +
        '<button data-drawer-act="close" type="button" class="icon-btn" aria-label="关闭详情">' + icon('x') + '</button>' +
      '</div>' +
      '<div class="drawer-tabs">' +
        '<button class="dtab' + (tab === 'overview' ? ' active' : '') + '" data-drawer-tab="overview">概览</button>' +
        '<button class="dtab' + (tab === 'diff' ? ' active' : '') + '" data-drawer-tab="diff">代码改动</button>' +
        '<button class="dtab' + (tab === 'logs' ? ' active' : '') + '" data-drawer-tab="logs">运行日志</button>' +
      '</div>' + body;
  }

  return {
    esc: esc,
    fmtDur: fmtDur,
    fmtTokens: fmtTokens,
    fmtClock: fmtClock,
    diffRowsHtml: diffRowsHtml,
    queueList: queueList,
    reviewPane: reviewPane,
    board: board,
    fleet: fleet,
    changesFiles: changesFiles,
    changesDiff: changesDiff,
    drawer: drawer
  };
});
