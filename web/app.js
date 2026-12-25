(function () {
  'use strict';

  var SM = window.VigilState;
  var DiffKit = window.VigilDiff;
  var Views = window.VigilViews;

  var mode = 'sim';
  var state = SM.createState();
  var view = 'inbox';
  var selectedReviewSid = null;
  var drawerSid = null;
  var drawerTab = 'overview';
  var changesSessionId = null;
  var selectedChangeFile = -1;
  var changesGitFiles = null;
  var changesGitError = '';
  var gitLoading = false;
  var sim = null;
  var es = null;

  var filter = 'all';
  var query = '';
  var boardQuery = '';
  var soundOn = true;
  var notifyOn = false;
  var theme = 'dark';
  var audioCtx = null;

  var cmdkIndex = 0;
  var cmdkFiltered = [];
  var gitReqSeq = 0;
  var livePollTimer = null;

  var VIEW_TITLES = {
    inbox: '审批收件箱',
    board: '任务看板',
    fleet: '会话监控',
    changes: '代码审查'
  };
  var VIEW_SUBTITLES = {
    inbox: '看清代码改动，一键批准放行 · J/K 选择 A 批准 D 拒绝',
    board: '按状态追踪所有 Agent 任务流转 · 点击卡片查看详情与 Diff',
    fleet: '实时掌握会话健康度、Token 消耗与防烧穿告警 · 异常重试一眼定位',
    changes: '汇总代码编辑与实时 Git 变更 · 审查 Diff 并一键反馈修改意见'
  };
  var VIEWS = ['inbox', 'board', 'fleet', 'changes'];

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    if (Views && typeof Views.esc === 'function') return Views.esc(s);
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmtDur(ms) {
    if (Views && typeof Views.fmtDur === 'function') return Views.fmtDur(Math.max(0, ms));
    var s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm ' + (s % 60) + 's';
    return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  }
  function fmtTokens(n) {
    if (Views && typeof Views.fmtTokens === 'function') return Views.fmtTokens(n);
    return String(n || 0);
  }
  function setText(id, text) { var el = $(id); if (el) el.textContent = text; }
  function setHtml(id, html) { var el = $(id); if (el) el.innerHTML = html; }
  function showEl(id, show) { var el = $(id); if (el) el.classList.toggle('hidden', !show); }

  function storageGet(k) {
    try { return localStorage.getItem(k); } catch (e) { return null; }
  }
  function storageSet(k, v) {
    try { localStorage.setItem(k, v); } catch (e) {}
  }

  /* ---------------- Web Audio 合成提示音 ---------------- */
  function ensureAudio() {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended' && audioCtx.resume) {
        var p = audioCtx.resume();
        if (p && p.catch) p.catch(function () {});
      }
      return audioCtx;
    } catch (e) { return null; }
  }

  function tone(ac, freq, delay, dur, wave, vol) {
    var t0 = ac.currentTime + delay;
    var osc = ac.createOscillator();
    var gain = ac.createGain();
    osc.type = wave || 'sine';
    osc.frequency.setValueAtTime(freq, t0);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.linearRampToValueAtTime(vol || 0.06, t0 + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }

  function playSound(kind) {
    if (!soundOn) return;
    try {
      var ac = ensureAudio();
      if (!ac) return;
      if (kind === 'approval_needed') {
        tone(ac, 740, 0, 0.13, 'sine', 0.07);
        tone(ac, 988, 0.12, 0.18, 'sine', 0.07);
      } else if (kind === 'task_done') {
        tone(ac, 587, 0, 0.13, 'sine', 0.06);
        tone(ac, 740, 0.1, 0.13, 'sine', 0.06);
        tone(ac, 880, 0.2, 0.24, 'sine', 0.06);
      } else if (kind === 'stuck') {
        tone(ac, 330, 0, 0.14, 'triangle', 0.08);
        tone(ac, 277, 0.17, 0.14, 'triangle', 0.08);
        tone(ac, 330, 0.34, 0.16, 'triangle', 0.08);
      } else if (kind === 'context_high') {
        tone(ac, 520, 0, 0.15, 'sine', 0.06);
        tone(ac, 440, 0.18, 0.2, 'sine', 0.06);
      } else if (kind === 'task_failed') {
        tone(ac, 392, 0, 0.16, 'triangle', 0.07);
        tone(ac, 294, 0.2, 0.24, 'triangle', 0.07);
      }
    } catch (e) {}
  }

  /* ---------------- Toast 与桌面通知 ---------------- */
  function toast(title, body, type) {
    var stack = $('toastStack');
    if (!stack) return;
    var clsType = 'info';
    if (type === 'approval_needed' || type === 'task_done' || type === 'stuck' || type === 'context_high' || type === 'task_failed') {
      clsType = type;
    }
    var isAlert = clsType === 'approval_needed' || clsType === 'stuck' || clsType === 'context_high' || clsType === 'task_failed';

    while (stack.children.length >= 3) {
      stack.removeChild(stack.firstElementChild);
    }

    var el = document.createElement('div');
    el.className = 'toast ' + clsType;
    el.innerHTML =
      '<div class="toast-top"><div class="toast-title"></div>' +
      '<button class="toast-close" type="button" aria-label="关闭">×</button></div>' +
      '<div class="toast-body"></div>';
    el.querySelector('.toast-title').textContent = title || '';
    var bodyEl = el.querySelector('.toast-body');
    bodyEl.textContent = body || '';
    if (!body) bodyEl.style.display = 'none';

    var timer = setTimeout(function () { removeToast(el); }, isAlert ? 6000 : 4000);
    el.addEventListener('click', function () { removeToast(el); });
    el._timer = timer;
    stack.appendChild(el);
  }

  function removeToast(el) {
    if (!el || !el.parentNode) return;
    if (el._timer) clearTimeout(el._timer);
    el.parentNode.removeChild(el);
  }

  function updateNotifyUI() {
    var btn = $('notifyBtn');
    if (!btn) return;
    var granted = ('Notification' in window) && Notification.permission === 'granted';
    btn.classList.toggle('enabled', !!(granted && notifyOn));
  }

  function requestNotify() {
    if (!('Notification' in window)) {
      toast('当前浏览器环境不支持桌面通知', '可继续使用页面内声音与角标提醒', 'info');
      return;
    }
    if (Notification.permission === 'granted') {
      notifyOn = !notifyOn;
      storageSet('vigil-notify', notifyOn ? 'on' : 'off');
      updateNotifyUI();
      toast(notifyOn ? '桌面通知已开启' : '桌面通知已关闭', '不影响页面内的 Toast 与提示音提醒', 'info');
      return;
    }
    if (Notification.permission === 'denied') {
      toast('浏览器已拒绝桌面通知权限', '请在浏览器的网站设置中重新允许通知权限', 'context_high');
      return;
    }
    try {
      Promise.resolve(Notification.requestPermission()).then(function (perm) {
        notifyOn = perm === 'granted';
        storageSet('vigil-notify', notifyOn ? 'on' : 'off');
        updateNotifyUI();
        if (notifyOn) toast('桌面通知已开启', '有审批请求、卡死或任务完成时会推送系统通知', 'task_done');
        else toast('未开启桌面通知', '你仍可通过页面提示音和 Toast 获取提醒', 'info');
      }).catch(function () {
        toast('桌面通知权限申请失败', '请检查浏览器通知设置', 'info');
      });
    } catch (e) {
      toast('桌面通知不可用', String(e && e.message || e), 'info');
    }
  }

  function desktopNotify(title, body) {
    try {
      if (!('Notification' in window) || Notification.permission !== 'granted' || !notifyOn) return;
      new Notification(title || 'VigilDeck', { body: body || '' });
    } catch (e) {}
  }

  function handleEffects(effects) {
    if (!effects || !effects.length) return;
    for (var i = 0; i < effects.length; i++) {
      var ef = effects[i] || {};
      toast(ef.title || '状态提醒', ef.body || '', ef.type);
      playSound(ef.type);
      if (ef.type === 'approval_needed' || ef.type === 'stuck' || ef.type === 'task_done' || ef.type === 'context_high' || ef.type === 'task_failed') {
        desktopNotify(ef.title, ef.body);
      }
    }
  }

  /* ---------------- 网络请求辅助 ---------------- */
  function apiPost(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        return { status: r.status, httpOk: r.ok, body: j || {} };
      });
    });
  }

  function sessionsToState(data) {
    if (data && data.sessions && !Array.isArray(data.sessions)) {
      return data.order ? data : { sessions: data.sessions, order: Object.keys(data.sessions) };
    }
    var list = (data && Array.isArray(data.sessions)) ? data.sessions : (Array.isArray(data) ? data : []);
    var st = { sessions: {}, order: [] };
    list.forEach(function (s) {
      if (s && s.id != null) {
        st.sessions[String(s.id)] = s;
        st.order.push(String(s.id));
      }
    });
    return st;
  }

  function getSession(sid) {
    return (sid && state.sessions && state.sessions[sid]) ? state.sessions[sid] : null;
  }

  function actionableList() {
    return SM.sortSessions(SM.listSessions(state).filter(function (s) {
      return s.status === 'waiting' || s.status === 'stuck';
    }));
  }

  function ensureReviewSelection() {
    var act = actionableList();
    for (var i = 0; i < act.length; i++) {
      if (act[i].id === selectedReviewSid) return;
    }
    selectedReviewSid = act.length ? act[0].id : null;
  }

  /* ---------------- 主题与图标 ---------------- */
  function setIconHref(id, href) {
    var use = $(id);
    if (!use) return;
    use.setAttribute('href', href);
    try { use.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', href); } catch (e) {}
  }

  function applyTheme(t) {
    theme = t === 'light' ? 'light' : 'dark';
    document.body.setAttribute('data-theme', theme);
    setIconHref('themeIconUse', theme === 'dark' ? '#i-sun' : '#i-moon');
    storageSet('vigil-theme', theme);
  }

  function toggleTheme() {
    applyTheme(theme === 'dark' ? 'light' : 'dark');
  }

  function updateSoundIcon() {
    setIconHref('soundIconUse', soundOn ? '#i-sound' : '#i-sound-off');
    var btn = $('soundBtn');
    if (btn) btn.classList.toggle('enabled', soundOn);
  }

  function updatePauseUI() {
    var paused = !!(sim && sim.paused);
    setText('pauseText', paused ? '继续模拟' : '暂停模拟');
    setIconHref('pauseIconUse', paused ? '#i-play' : '#i-pause');
  }

  /* ---------------- 视图切换与渲染 ---------------- */
  function switchView(v) {
    if (VIEWS.indexOf(v) === -1) v = 'inbox';
    view = v;
    var navs = document.querySelectorAll('.nav-item[data-view]');
    for (var i = 0; i < navs.length; i++) {
      navs[i].classList.toggle('active', navs[i].getAttribute('data-view') === v);
    }
    VIEWS.forEach(function (name) { showEl('view-' + name, name === v); });
    setText('viewTitle', VIEW_TITLES[v]);
    setText('viewSubtitle', VIEW_SUBTITLES[v]);
    if (v === 'changes') ensureChangesSession(false);
    renderAll();
  }

  function renderNav() {
    var sum = SM.summarizeState(state);
    setText('navInboxCount', String(sum.needsYou));
    setText('navFleetCount', String(sum.total));
    var cs = getSession(changesSessionId) || pickChangesSession();
    var count = 0;
    if (cs) {
      if (changesSourceValue() === 'git' && Array.isArray(changesGitFiles)) {
        count = changesGitFiles.length;
      } else {
        count = DiffKit.historyToFileChanges(cs.editHistory || []).length;
      }
    }
    setText('navChangesCount', String(count));
  }

  function renderInbox() {
    ensureReviewSelection();
    var now = Date.now();
    var act = actionableList();
    var selected = getSession(selectedReviewSid);
    setHtml('reviewQueueList', Views.queueList(act, selectedReviewSid, now));
    setHtml('reviewPane', Views.reviewPane(selected || null, mode, now));
    var approveAll = $('approveAllBtn');
    if (approveAll) {
      approveAll.disabled = !SM.listSessions(state).some(function (s) { return s.status === 'waiting'; });
    }
  }

  function renderBoard() {
    var list = SM.sortSessions(SM.listSessions(state));
    if (boardQuery) {
      var q = boardQuery.toLowerCase();
      list = list.filter(function (s) {
        return [s.label, s.branch, s.cwd, s.lastAction, s.lastPrompt].join(' ').toLowerCase().indexOf(q) !== -1;
      });
    }
    setHtml('boardColumns', Views.board(list, mode, Date.now()));
  }

  function kpiNeedsText(sum) {
    return sum.needsYou > 0
      ? '最长已等待 ' + fmtDur(sum.maxWaitMs) + ' · 按 J/K 快速定位'
      : 'Inbox Zero · 全部已处理完毕';
  }

  function renderFleet() {
    var sum = SM.summarizeState(state);
    setText('kpiNeeds', String(sum.needsYou));
    var card = $('kpiNeedsCard');
    if (card) card.classList.toggle('alert', sum.needsYou > 0);
    setText('kpiNeedsSub', kpiNeedsText(sum));
    setText('kpiActive', String(sum.counts.working));
    setText('kpiTotalAgents', '/ ' + sum.total);
    setText('kpiActiveSub', sum.counts.idle + ' 个空闲待命 · ' + sum.counts.working + ' 个正在执行');
    setText('kpiDone', String(sum.counts.done));
    setText('kpiDoneSub', sum.counts.stuck ? ('注意：' + sum.counts.stuck + ' 个会话疑似卡死') : '本轮交付待你验收');
    setText('kpiTokens', fmtTokens(sum.tokensIn + sum.tokensOut));
    setText('kpiTokensSub', '累计工具调用 ' + sum.tools + ' 次（估算值）');

    var pills = document.querySelectorAll('#filterPills .filter-pill');
    for (var i = 0; i < pills.length; i++) {
      pills[i].classList.toggle('active', pills[i].getAttribute('data-filter') === filter);
    }
    setHtml('fleetGrid', Views.fleet(SM.sortSessions(SM.listSessions(state)), filter, query, Date.now()));
  }

  /* ---------------- 代码审查（Changes） ---------------- */
  function changesSourceValue() {
    var src = $('changesSource');
    return src ? src.value : 'session';
  }

  function pickChangesSession() {
    var list = SM.sortSessions(SM.listSessions(state));
    if (!list.length) return null;
    var best = null, bestScore = -1;
    list.forEach(function (s) {
      var len = (s.editHistory && s.editHistory.length) || 0;
      var files = DiffKit.historyToFileChanges(s.editHistory || []).length;
      var score = len * 1000 + files;
      if (len > 0 && score > bestScore) { bestScore = score; best = s; }
    });
    return best || list[0];
  }

  function ensureChangesSession(forceReset) {
    var list = SM.listSessions(state);
    var exists = changesSessionId && list.some(function (s) { return s.id === changesSessionId; });
    if (!exists || forceReset) {
      var next = pickChangesSession();
      var nextId = next ? next.id : null;
      if (nextId !== changesSessionId) {
        changesSessionId = nextId;
        selectedChangeFile = -1;
        changesGitFiles = null;
        changesGitError = '';
      }
    }
  }

  function loadGitDiff() {
    var s = getSession(changesSessionId);
    if (!s || mode !== 'live' || gitLoading) return;
    gitLoading = true;
    var seq = ++gitReqSeq;
    setHtml('changesDiffPane', '<div style="padding:32px;text-align:center;color:#94a3b8">正在拉取工作区 Git Diff…</div>');
    fetch('/api/git/diff?cwd=' + encodeURIComponent(s.cwd || '')).then(function (r) {
      return r.json().catch(function () { return { ok: false, message: '服务响应解析失败' }; });
    }).then(function (res) {
      gitLoading = false;
      if (seq !== gitReqSeq || mode !== 'live') return;
      if (res && res.ok && res.parsed && Array.isArray(res.parsed.files)) {
        changesGitFiles = res.parsed.files.map(function (f) {
          var rows = [];
          (f.hunks || []).forEach(function (h) {
            rows.push({ type: 'meta', text: h.header });
            (h.lines || []).forEach(function (ln) { rows.push({ type: ln.type, text: ln.text }); });
          });
          return {
            path: f.path,
            status: f.status || 'M',
            added: f.added || 0,
            removed: f.removed || 0,
            rows: rows,
            hunks: f.hunks
          };
        });
        changesGitError = '';
      } else {
        changesGitFiles = [];
        changesGitError = (res && res.message) || '该目录不是 Git 仓库或无法读取 Git 变更';
      }
      renderChanges();
    }).catch(function (err) {
      gitLoading = false;
      if (seq !== gitReqSeq) return;
      changesGitFiles = [];
      changesGitError = '无法连接本地 Git 服务：' + String(err && err.message || err);
      renderChanges();
    });
  }

  function renderChanges() {
    ensureChangesSession(false);
    var sorted = SM.sortSessions(SM.listSessions(state));
    var sel = $('changesSessionSelect');
    if (sel) {
      var opts = sorted.map(function (s) {
        var label = s.label || s.id;
        return '<option value="' + esc(s.id) + '">' + esc(label) + (s.branch ? '（' + esc(s.branch) + '）' : '') + '</option>';
      }).join('');
      if (sel.innerHTML !== opts) sel.innerHTML = opts;
      sel.value = changesSessionId || '';
    }

    var s = getSession(changesSessionId);
    setText('changesWorkdirLabel', s ? (s.cwd || '—') : '暂无工作目录');

    var files = [];
    var useGit = changesSourceValue() === 'git' && mode === 'live';

    if (useGit) {
      if (Array.isArray(changesGitFiles)) {
        files = changesGitFiles;
      } else {
        if (s) loadGitDiff();
        setHtml('changesFileList', Views.changesFiles([], -1));
        setText('changesStats', '正在加载 Git Diff…');
        return;
      }
    } else {
      files = s ? DiffKit.historyToFileChanges(s.editHistory || []) : [];
    }

    if (selectedChangeFile < -1 || selectedChangeFile >= files.length) selectedChangeFile = -1;

    var added = 0, removed = 0;
    files.forEach(function (f) { added += f.added || 0; removed += f.removed || 0; });

    var allBtn = files.length
      ? '<button type="button" class="file-item all-files-btn' + (selectedChangeFile === -1 ? ' active' : '') + '" data-cfile="-1" style="border-bottom:1px solid var(--border, rgba(148,163,184,0.14));margin-bottom:4px"><span class="file-status" style="color:var(--brand,#6e8bff)">≡</span><span class="file-path">全部变更文件</span><span class="file-stats">' + files.length + '</span></button>'
      : '';
    setHtml('changesFileList', allBtn + Views.changesFiles(files, selectedChangeFile));
    if (useGit && changesGitError && !files.length) {
      setHtml('changesDiffPane',
        '<div style="padding:28px 24px">' +
        '<div style="font-weight:600;margin-bottom:10px;color:#ef4444">实时 Git Diff 暂不可用</div>' +
        '<div style="margin-bottom:12px;color:#94a3b8;line-height:1.6">' + esc(changesGitError) + '</div>' +
        '<div style="font-size:12px;color:#94a3b8">提示：可确认该工作目录已执行 git init，或切换到「会话内代码编辑」查看 Agent 修改记录。</div>' +
        '</div>');
    } else {
      if (selectedChangeFile === -1 && files.length) {
        setHtml('changesDiffPane', files.map(function (f) {
          return '<div class="file-diff-wrap" style="margin-bottom:16px">' + Views.changesDiff(f, {}) + '</div>';
        }).join(''));
      } else {
        setHtml('changesDiffPane', Views.changesDiff(files[selectedChangeFile] || null, {}));
      }
    }
    setText('changesStats', files.length + ' 个文件 · +' + added + ' -' + removed);
  }

  /* ---------------- 抽屉 ---------------- */
  function captureInput(id) {
    var el = $(id);
    if (el && document.activeElement === el) {
      return { value: el.value, start: el.selectionStart, end: el.selectionEnd };
    }
    return null;
  }

  function restoreInput(id, snap) {
    if (!snap) return;
    var el = $(id);
    if (!el) return;
    el.value = snap.value;
    try {
      if (document.activeElement !== el) el.focus();
      el.setSelectionRange(snap.start, snap.end);
    } catch (e) {}
  }

  function openDrawer(sid, tab) {
    if (!sid) return;
    drawerSid = sid;
    drawerTab = tab || 'overview';
    showEl('drawerBackdrop', true);
    showEl('drawer', true);
    renderDrawer();
  }

  function closeDrawer() {
    drawerSid = null;
    showEl('drawerBackdrop', false);
    showEl('drawer', false);
  }

  function renderDrawer() {
    if (!drawerSid) return;
    var s = getSession(drawerSid);
    if (!s) { closeDrawer(); return; }
    var snap = captureInput('drawerPromptInput');
    setHtml('drawer', Views.drawer(s, drawerTab, mode));
    restoreInput('drawerPromptInput', snap);
  }

  /* ---------------- 动作执行 ---------------- */
  function doFocus(sid) {
    var s = getSession(sid);
    if (mode === 'sim') {
      toast('模拟切换到终端窗口', s ? ('演示环境未拉起真实终端：' + s.label + '（' + (s.cwd || '') + '）') : '演示环境未拉起真实终端', 'info');
      return;
    }
    apiPost('/api/focus', {
      sessionId: sid,
      cwd: s ? s.cwd : '',
      label: s ? s.label : '',
      pid: s && s.terminal ? s.terminal.pid : null
    }).then(function (r) {
      toast(r.body.message || '已请求唤起终端窗口', '', 'info');
    }).catch(function (e) {
      toast('唤起终端失败', String(e && e.message || e), 'context_high');
    });
  }

  // Cards that the panel cannot answer on the agent's behalf: questions and requests
  // whose hook is no longer waiting (timed out, or never installed).
  function undeliverableReason(s) {
    if (!s || !s.permission) return '';
    if (s.permission.kind === 'question' || s.permission.tool === 'AskUserQuestion') return 'question';
    if (s.permission.hookless) return 'hookless';
    return '';
  }

  function notifyUndeliverable(sid, why) {
    toast(why === 'question' ? '这是 Agent 的提问' : '该请求需在终端确认',
      why === 'question' ? '选项需要在终端里选择，值更台无法回传答案' : '该请求未挂起值更台 Hook，请到终端窗口处理', 'info');
    doFocus(sid);
  }

  function doApprove(sid) {
    var s = getSession(sid);
    if (mode === 'sim') {
      if (sim) sim.approve(sid);
      toast('已批准放行', s ? s.label : '', 'task_done');
      return;
    }
    var why = undeliverableReason(s);
    if (why) { notifyUndeliverable(sid, why); return; }
    apiPost('/api/decision', { sessionId: sid, decision: 'allow' }).then(function (r) {
      if (r.body.hookNotified) toast('已批准并直接放行 Claude Code', '', 'task_done');
      else toast('批准未送达 Agent', '该请求已退回终端或并非权限请求，请到终端确认', 'info');
      refreshLiveState();
    }).catch(function (e) {
      toast('批准请求失败', String(e && e.message || e), 'context_high');
    });
  }

  function doDeny(sid) {
    var input = $('rejectReasonInput');
    var reason = input ? String(input.value || '').trim() : '';
    var cur = getSession(sid);
    if (mode === 'sim') {
      if (sim) sim.reject(sid, reason);
      toast('已拒绝该请求', reason ? ('反馈理由：' + reason) : 'Agent 将换方案继续执行', 'info');
      return;
    }
    var why = undeliverableReason(cur);
    if (why) { notifyUndeliverable(sid, why); return; }
    apiPost('/api/decision', {
      sessionId: sid,
      decision: 'deny',
      message: reason || 'Rejected in VigilDeck'
    }).then(function (r) {
      if (r.body.hookNotified) toast('已拒绝并直接通知 Claude Code', reason || '', 'info');
      else toast('拒绝未送达 Agent', '该请求已退回终端或并非权限请求，请到终端确认', 'info');
      refreshLiveState();
    }).catch(function (e) {
      toast('拒绝请求失败', String(e && e.message || e), 'context_high');
    });
  }

  function doAck(sid) {
    if (mode === 'sim') {
      if (sim) sim.ackStuck(sid);
      toast('已忽略卡死告警', '该会话已恢复待命状态', 'info');
    } else {
      apiPost('/api/event', { type: 'ack_stuck', sessionId: sid }).then(function () {
        toast('已确认接管该会话告警', '', 'info');
        refreshLiveState();
      }).catch(function () {
        toast('确认告警请求失败', '', 'context_high');
      });
    }
  }

  function doAction(act, sid) {
    if (!sid) return;
    if (act === 'approve') doApprove(sid);
    else if (act === 'deny') doDeny(sid);
    else if (act === 'terminal') {
      apiPost('/api/decision', { sessionId: sid, decision: 'terminal' }).then(function () {
        toast('已退回终端确认，请切到对应终端窗口操作', '', 'info');
        refreshLiveState();
      }).catch(function (e) {
        toast('操作失败', String(e && e.message || e), 'context_high');
      });
    } else if (act === 'focus') doFocus(sid);
    else if (act === 'ack') doAck(sid);
    else if (act === 'diff') openDrawer(sid, 'diff');
  }

  function doApproveAll() {
    if (mode === 'sim') {
      var ws = SM.listSessions(state).filter(function (s) { return s.status === 'waiting'; });
      if (!ws.length) { toast('当前没有待批准的事项', '', 'info'); return; }
      ws.forEach(function (s) { if (sim) sim.approve(s.id); });
      toast('已批量批准 ' + ws.length + ' 项', '所有等待中的会话已继续执行', 'task_done');
    } else {
      apiPost('/api/decision-all', { decision: 'allow' }).then(function (r) {
        var okN = r.body.hookNotifiedCount || 0;
        var skipN = r.body.skipped != null ? r.body.skipped : Math.max(0, (r.body.total || 0) - okN);
        if (okN) {
          toast('已放行 ' + okN + ' 项', skipN ? (skipN + ' 项未挂起 Hook，已保留待终端确认') : '全部已直接送达 Claude Code', skipN ? 'info' : 'task_done');
        } else {
          toast('没有可放行的请求', skipN ? (skipN + ' 项未挂起值更台 Hook，请在终端处理') : '当前没有待批准事项', 'info');
        }
        refreshLiveState();
      }).catch(function (e) {
        toast('批量批准失败', String(e && e.message || e), 'context_high');
      });
    }
  }

  function copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () { fallbackCopy(text); });
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (e) {}
  }

  function sendTextLive(sid, text) {
    var s = getSession(sid);
    return apiPost('/api/send', { sessionId: sid, text: text }).then(function (r) {
      if (r.status === 400 || !r.body.ok) {
        return copyToClipboard(text).then(function () {
          toast('该会话不在托管进程内，指令已复制到剪贴板，请粘贴到对应终端', '', 'info');
          return apiPost('/api/focus', {
            sessionId: sid,
            cwd: s ? s.cwd : '',
            label: s ? s.label : '',
            pid: s && s.terminal ? s.terminal.pid : null
          }).catch(function () {}).then(function () { return 'copied'; });
        });
      }
      toast('已发送指令给托管 Agent', '', 'task_done');
      return true;
    }).catch(function (e) {
      copyToClipboard(text);
      toast('发送失败，指令已复制到剪贴板', String(e && e.message || e), 'context_high');
      return 'copied';
    });
  }

  function handleDrawerAct(act) {
    if (act === 'close') { closeDrawer(); return; }
    if (!drawerSid) return;
    var sid = drawerSid;
    if (act === 'focus') {
      doFocus(sid);
    } else if (act === 'kill') {
      if (mode === 'live') {
        apiPost('/api/kill', { sessionId: sid }).then(function (r) {
          toast(r.body.message || '已发送停止托管进程指令', '', 'info');
          refreshLiveState();
        }).catch(function (e) {
          toast('停止进程失败', String(e && e.message || e), 'context_high');
        });
      } else {
        if (sim) sim.endSession(sid);
        closeDrawer();
        toast('已停止并移除该会话', '', 'info');
      }
    } else if (act === 'end') {
      if (mode === 'sim' && sim) sim.endSession(sid);
      closeDrawer();
      toast('已移除该会话', '', 'info');
    } else if (act === 'send') {
      var input = $('drawerPromptInput');
      var text = input ? String(input.value || '').trim() : '';
      if (!text) text = '继续完善代码并补充测试';
      if (mode === 'sim') {
        if (sim) sim.sendFollowUp(sid, text);
        if (input) input.value = '';
        toast('指令已发送，Agent 正在继续处理', '', 'info');
      } else {
        sendTextLive(sid, text).then(function (res) {
          if (res && input) input.value = '';
        });
      }
    }
  }

  function handleFeedbackSend() {
    var input = $('feedbackInput');
    var text = input ? String(input.value || '').trim() : '';
    if (!text) {
      toast('请先输入修改意见', '', 'info');
      if (input) input.focus();
      return;
    }
    if (!changesSessionId) {
      toast('当前没有可反馈的会话', '', 'info');
      return;
    }
    if (mode === 'sim') {
      if (sim) sim.sendFollowUp(changesSessionId, text);
      if (input) input.value = '';
      toast('已将修改意见发给 Agent，它正在修改代码', '', 'task_done');
    } else {
      var sid = changesSessionId;
      sendTextLive(sid, text).then(function (res) {
        if (res && input) input.value = '';
      });
    }
  }

  /* ---------------- 新建任务弹窗 ---------------- */
  function updateTaskCustomUI() {
    var h = $('taskHarness');
    showEl('taskCustomWrap', !!(h && h.value === 'custom'));
  }

  function openTaskModal() {
    showEl('taskModal', true);
    updateTaskCustomUI();
    var cwd = $('taskCwd');
    if (cwd) {
      cwd.placeholder = mode === 'sim' ? '例如 ~/code/new-feature' : '例如 D:/projects/my-app 或 ~/code/app';
      if (!cwd.value.trim() && mode === 'sim') cwd.value = '~/code/new-feature';
    }
    var hint = mode === 'sim'
      ? '演示模式：提交后将立即生成一个模拟会话并自动开始执行（稍候可观察其代码改动与审批请求）。'
      : '实时模式：将在本机真实启动对应 CLI 子进程（需已安装并登录 claude 或 codex 命令），可在详情抽屉「运行日志」查看实时输出。';
    setText('taskModalHint', hint);
    var submit = $('taskSubmitBtn');
    if (submit) submit.disabled = false;
    setTimeout(function () { var p = $('taskPrompt'); if (p) p.focus(); }, 30);
  }

  function closeTaskModal() { showEl('taskModal', false); }

  function submitTask() {
    var h = $('taskHarness') ? $('taskHarness').value : 'claude-code';
    var cwdEl = $('taskCwd'), labelEl = $('taskLabel'), branchEl = $('taskBranch');
    var promptEl = $('taskPrompt'), customEl = $('taskCustomCmd');
    var prompt = h === 'custom'
      ? ((customEl && customEl.value.trim()) || (promptEl && promptEl.value.trim()) || '')
      : (promptEl ? promptEl.value.trim() : '');
    if (!prompt) {
      toast('请填写任务指令', h === 'custom' ? '请填写自定义命令或 Prompt' : 'Prompt 不能为空', 'info');
      var target = (h === 'custom' && customEl) ? customEl : promptEl;
      if (target) target.focus();
      return;
    }
    var opts = {
      label: labelEl ? labelEl.value.trim() : '',
      cwd: cwdEl ? cwdEl.value.trim() : '',
      branch: branchEl ? branchEl.value.trim() : '',
      harness: h,
      prompt: prompt
    };

    if (mode === 'sim') {
      if (!sim) { toast('模拟引擎未就绪', '', 'context_high'); return; }
      sim.createTask({
        label: opts.label,
        cwd: opts.cwd || '~/code/new-feature',
        branch: opts.branch || undefined,
        harness: opts.harness === 'custom' ? 'claude-code' : opts.harness,
        prompt: opts.prompt
      });
      closeTaskModal();
      switchView('board');
      toast('任务已派发，Agent 正在干活', opts.label ? ('新任务：' + opts.label) : '新卡片已出现在任务看板', 'task_done');
      if (promptEl) promptEl.value = '';
      if (customEl) customEl.value = '';
      if (labelEl) labelEl.value = '';
      if (branchEl) branchEl.value = '';
    } else {
      var submit = $('taskSubmitBtn');
      if (submit) submit.disabled = true;
      apiPost('/api/spawn', {
        harness: opts.harness,
        cwd: opts.cwd,
        prompt: opts.prompt,
        label: opts.label || undefined,
        branch: opts.branch || undefined
      }).then(function (r) {
        if (submit) submit.disabled = false;
        if (!r.httpOk || r.body.ok === false) {
          toast('启动任务失败', r.body.message || '本地服务拒绝了启动请求', 'context_high');
          return;
        }
        closeTaskModal();
        if (promptEl) promptEl.value = '';
        if (customEl) customEl.value = '';
        switchView('board');
        toast('已启动真实托管任务', r.body.sessionId || '', 'task_done');
        refreshLiveState();
      }).catch(function (e) {
        if (submit) submit.disabled = false;
        toast('启动任务请求失败', String(e && e.message || e), 'context_high');
      });
    }
  }

  /* ---------------- 帮助弹窗与命令面板 ---------------- */
  function openHelp() { showEl('helpModal', true); }
  function closeHelp() { showEl('helpModal', false); }

  function getCommands() {
    var cmds = [
      { id: 'v-inbox', title: '审批收件箱', hint: '视图跳转', run: function () { switchView('inbox'); } },
      { id: 'v-board', title: '任务看板', hint: '视图跳转', run: function () { switchView('board'); } },
      { id: 'v-fleet', title: '会话监控', hint: '视图跳转', run: function () { switchView('fleet'); } },
      { id: 'v-changes', title: '代码审查', hint: '视图跳转', run: function () { switchView('changes'); } },
      { id: 'new', title: '新建 Agent 任务', hint: 'N', run: openTaskModal },
      { id: 'approve-all', title: '批准全部待处理', hint: '批量批准', run: doApproveAll },
      { id: 'approve-one', title: '批准当前选中待办', hint: 'A', run: function () { if (selectedReviewSid) doApprove(selectedReviewSid); } },
      { id: 'focus-cur', title: '去终端处理当前选中', hint: '终端', run: function () { if (selectedReviewSid) doFocus(selectedReviewSid); } }
    ];
    if (mode === 'sim') {
      cmds.push(
        {
          id: 'pause', title: sim && sim.paused ? '继续模拟引擎' : '暂停模拟引擎', hint: '模拟控制',
          run: function () { togglePause(); }
        },
        { id: 'surge', title: '注入审批潮', hint: '演示场景', run: function () { if (sim) sim.surge(); } },
        { id: 'storm', title: '注入重试风暴', hint: '演示场景', run: function () { if (sim) { sim.storm(); toast('正在注入重试风暴…', '连续失败将触发防 Token 烧穿告警', 'info'); } } },
        { id: 'ctx', title: '注入上下文告急', hint: '演示场景', run: function () { if (sim) { sim.contextSpike(); toast('已注入上下文占用测试（约 88%）', '', 'context_high'); } } },
        { id: 'done-all', title: '全部完成', hint: '演示场景', run: function () { if (sim) sim.completeAll(); } },
        { id: 'reset', title: '重置演示', hint: '模拟控制', run: resetSim }
      );
    }
    cmds.push(
      { id: 'theme', title: '切换深色/浅色主题', hint: 'T', run: toggleTheme },
      { id: 'mode', title: mode === 'sim' ? '切换实时模式' : '切换演示模式', hint: 'M', run: function () { if (mode === 'sim') enterLive(); else enterSim(); } },
      { id: 'notify', title: '开启桌面通知', hint: '系统通知', run: requestNotify },
      { id: 'help', title: '打开帮助', hint: '?', run: openHelp }
    );
    return cmds;
  }

  function renderCmdkList() {
    var inp = $('cmdkInput');
    var q = inp ? inp.value.trim().toLowerCase() : '';
    var all = getCommands();
    cmdkFiltered = all.filter(function (c) {
      return !q || c.title.toLowerCase().indexOf(q) !== -1 || (c.hint || '').toLowerCase().indexOf(q) !== -1 || c.id.indexOf(q) !== -1;
    });
    if (cmdkIndex < 0 || cmdkIndex >= cmdkFiltered.length) cmdkIndex = 0;
    var html = cmdkFiltered.map(function (c, i) {
      return '<div class="cmdk-item' + (i === cmdkIndex ? ' active' : '') + '" data-cmd-idx="' + i + '">' +
        '<div class="cmdk-item-title">' + esc(c.title) + '</div>' +
        '<div class="cmdk-item-hint">' + esc(c.hint || '') + '</div></div>';
    }).join('');
    setHtml('cmdkList', html || '<div style="padding:14px;color:#94a3b8;font-size:13px">无匹配命令</div>');
    var listEl = $('cmdkList');
    var activeEl = listEl && listEl.querySelector('.cmdk-item.active');
    if (activeEl && activeEl.scrollIntoView) activeEl.scrollIntoView({ block: 'nearest' });
  }

  function openCmdk() {
    showEl('cmdkModal', true);
    cmdkIndex = 0;
    var inp = $('cmdkInput');
    if (inp) { inp.value = ''; setTimeout(function () { inp.focus(); }, 20); }
    renderCmdkList();
  }

  function closeCmdk() { showEl('cmdkModal', false); }

  function runCmdkSelected() {
    var c = cmdkFiltered[cmdkIndex];
    closeCmdk();
    if (c && typeof c.run === 'function') {
      try { c.run(); } catch (e) { toast('命令执行出错', String(e && e.message || e), 'context_high'); }
    }
  }

  function togglePause() {
    if (mode !== 'sim' || !sim) return;
    sim.paused = !sim.paused;
    updatePauseUI();
    toast(sim.paused ? '模拟引擎已暂停' : '模拟引擎已继续运行', '', 'info');
  }

  function resetSim() {
    if (mode !== 'sim') { enterSim(); return; }
    if (sim) {
      sim.paused = false;
      updatePauseUI();
      selectedReviewSid = null;
      changesGitFiles = null;
      sim.seed();
    }
    renderAll();
    toast('演示数据已重置', '已恢复初始 6 个示例会话', 'info');
  }

  /* ---------------- 模式切换：演示 / 实时 ---------------- */
  function onSimUpdate(st, effects) {
    if (mode !== 'sim') return;
    state = st;
    handleEffects(effects || []);
    renderAll();
  }

  function enterSim(initial) {
    if (es) { try { es.close(); } catch (e) {} es = null; }
    if (livePollTimer) { clearInterval(livePollTimer); livePollTimer = null; }
    if (sim) sim.stop();
    closeDrawer();
    closeCmdk();

    mode = 'sim';
    var mySim = new window.VigilSimulator(function (st, effects) {
      if (sim !== mySim || mode !== 'sim') return;
      onSimUpdate(st, effects);
    });
    sim = mySim;
    sim.start();
    state = sim.state;
    selectedReviewSid = null;
    changesGitFiles = null;
    changesGitError = '';
    var src = $('changesSource');
    if (src) src.value = 'session';

    updatePauseUI();
    showEl('simControls', true);
    showEl('liveBanner', false);
    var sb = $('modeSimBtn'), lb = $('modeLiveBtn');
    if (sb) sb.classList.add('active');
    if (lb) lb.classList.remove('active');
    var cs = $('connStatus');
    if (cs) cs.className = 'conn-pill';
    setText('connText', '模拟引擎运行中');

    renderAll();
    if (!initial) toast('已切换到演示模式', '模拟引擎已重置并开始运行', 'info');
  }

  function refreshLiveState() {
    if (mode !== 'live') return Promise.resolve();
    return fetch('/api/state').then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (data) {
      if (mode !== 'live') return;
      state = sessionsToState(data);
      renderAll();
    }).catch(function () {});
  }

  function connectStream() {
    if (es) { try { es.close(); } catch (e) {} es = null; }
    if (livePollTimer) { clearInterval(livePollTimer); livePollTimer = null; }

    if (!window.EventSource) {
      livePollTimer = setInterval(refreshLiveState, 3000);
      return;
    }
    var stream = new EventSource('/api/stream');
    es = stream;
    stream.addEventListener('open', function () {
      if (mode !== 'live' || es !== stream) return;
      var cs = $('connStatus');
      if (cs) cs.className = 'conn-pill live';
      setText('connText', '已连接本机 Hook 事件流');
    });
    stream.addEventListener('state', function (ev) {
      if (mode !== 'live' || es !== stream) return;
      try {
        var data = JSON.parse(ev.data);
        state = sessionsToState(data);
        handleEffects(data.effects || []);
        renderAll();
      } catch (e) {}
    });
    stream.addEventListener('error', function () {
      if (mode !== 'live' || es !== stream) return;
      var cs = $('connStatus');
      if (cs) cs.className = 'conn-pill offline';
      setText('connText', '事件流中断，正在自动重连…');
    });
  }

  function enterLive(initial) {
    if (sim) sim.stop();
    if (es) { try { es.close(); } catch (e) {} es = null; }
    if (livePollTimer) { clearInterval(livePollTimer); livePollTimer = null; }
    closeDrawer();
    closeCmdk();

    mode = 'live';
    var lb = $('modeLiveBtn'), sb = $('modeSimBtn');
    if (lb) lb.classList.add('active');
    if (sb) sb.classList.remove('active');
    showEl('simControls', false);
    var cs = $('connStatus');
    if (cs) cs.className = 'conn-pill';

    if (location.protocol === 'file:') {
      showEl('liveBanner', true);
      setText('liveBannerText', '实时监控需要本地后端服务：请在项目目录运行 node server.mjs，然后用 http://127.0.0.1:3789 打开本页面。');
      if (cs) cs.className = 'conn-pill offline';
      setText('connText', '未连接（file:// 直开模式）');
      renderAll();
      if (!initial) toast('当前为 file:// 直开，无法连接本地 Hook', '请运行 node server.mjs 后通过 http://127.0.0.1:3789 访问', 'context_high');
      return;
    }

    setText('connText', '正在连接本机服务…');
    fetch('/api/state').then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (data) {
      if (mode !== 'live') return;
      state = sessionsToState(data);
      selectedReviewSid = null;
      changesGitFiles = null;
      changesGitError = '';
      showEl('liveBanner', false);
      if (cs) cs.className = 'conn-pill live';
      setText('connText', '已连接本机 Hook 事件流');
      connectStream();
      renderAll();
      if (!initial) toast('已连接实时监控模式', '正在接收本机 Claude Code / Codex Hook 事件', 'task_done');
    }).catch(function (err) {
      if (mode !== 'live') return;
      showEl('liveBanner', true);
      setText('liveBannerText', '无法连接本地服务（' + String(err && err.message || err) + '）。请确认已运行 node server.mjs，然后点击右侧「重试」。');
      if (cs) cs.className = 'conn-pill offline';
      setText('connText', '连接本地服务失败');
      renderAll();
    });
  }

  /* ---------------- 渲染总入口 ---------------- */
  function renderAll() {
    ensureReviewSelection();
    var rq = captureInput('rejectReasonInput');
    renderNav();
    if (view === 'inbox') renderInbox();
    else if (view === 'board') renderBoard();
    else if (view === 'fleet') renderFleet();
    else if (view === 'changes') renderChanges();
    if (rq && !captureInput('rejectReasonInput')) restoreInput('rejectReasonInput', rq);
    if (drawerSid) renderDrawer();
  }

  /* ---------------- 轻量 1 秒定时器 ---------------- */
  function lightTick() {
    var now = Date.now();
    var timers = document.querySelectorAll('[data-q-timer]');
    for (var i = 0; i < timers.length; i++) {
      var ts = Number(timers[i].getAttribute('data-q-timer'));
      if (!isNaN(ts) && ts > 0) timers[i].textContent = fmtDur(now - ts);
    }
    var sub = $('kpiNeedsSub');
    if (sub) sub.textContent = kpiNeedsText(SM.summarizeState(state));
  }

  /* ---------------- 事件绑定与快捷键 ---------------- */
  function moveReviewSelection(delta) {
    var act = actionableList();
    if (!act.length) { selectedReviewSid = null; return; }
    var idx = -1;
    for (var i = 0; i < act.length; i++) if (act[i].id === selectedReviewSid) idx = i;
    if (idx === -1) idx = 0;
    else idx = (idx + delta + act.length) % act.length;
    selectedReviewSid = act[idx].id;
    if (view !== 'inbox') switchView('inbox');
    else renderInbox();
  }

  function onBodyClick(ev) {
    var t = ev.target;
    if (!t || !t.closest) return;

    var navBtn = t.closest('.nav-item[data-view]');
    if (navBtn) {
      switchView(navBtn.getAttribute('data-view'));
      return;
    }

    var ract = t.closest('[data-ract]');
    if (ract) {
      ev.preventDefault();
      ev.stopPropagation();
      doAction(ract.getAttribute('data-ract'), ract.getAttribute('data-sid'));
      return;
    }

    var dtab = t.closest('[data-drawer-tab]');
    if (dtab) {
      ev.preventDefault();
      drawerTab = dtab.getAttribute('data-drawer-tab') || 'overview';
      renderDrawer();
      return;
    }

    var dact = t.closest('[data-drawer-act]');
    if (dact) {
      ev.preventDefault();
      ev.stopPropagation();
      handleDrawerAct(dact.getAttribute('data-drawer-act'));
      return;
    }

    var cfile = t.closest('[data-cfile]');
    if (cfile) {
      var idx = Number(cfile.getAttribute('data-cfile'));
      if (!isNaN(idx)) {
        selectedChangeFile = idx;
        renderChanges();
      }
      return;
    }

    var qsid = t.closest('[data-qsid]');
    if (qsid) {
      selectedReviewSid = qsid.getAttribute('data-qsid');
      renderInbox();
      return;
    }

    var csid = t.closest('[data-card-sid]');
    if (csid) {
      openDrawer(csid.getAttribute('data-card-sid'), 'overview');
      return;
    }

    var preset = t.closest('[data-preset]');
    if (preset) {
      var p = $('taskPrompt');
      if (p) p.value = preset.getAttribute('data-preset') || '';
      return;
    }

    var cmdItem = t.closest('[data-cmd-idx]');
    if (cmdItem) {
      var ci = Number(cmdItem.getAttribute('data-cmd-idx'));
      if (!isNaN(ci) && cmdkFiltered[ci]) {
        var cmd = cmdkFiltered[ci];
        closeCmdk();
        try { cmd.run(); } catch (e) {}
      }
      return;
    }

    if (t.classList && t.classList.contains('modal-backdrop') && ev.target === t) {
      if (t.id === 'taskModal') closeTaskModal();
      else if (t.id === 'cmdkModal') closeCmdk();
      else if (t.id === 'helpModal') closeHelp();
    }
  }

  function anyModalOpen() {
    var ids = ['taskModal', 'cmdkModal', 'helpModal'];
    for (var i = 0; i < ids.length; i++) {
      var el = $(ids[i]);
      if (el && !el.classList.contains('hidden')) return true;
    }
    return false;
  }

  function isModalVisible(id) {
    var el = $(id);
    return !!(el && !el.classList.contains('hidden'));
  }

  function onKeyDown(ev) {
    if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'k' || ev.key === 'K')) {
      ev.preventDefault();
      ev.stopPropagation();
      if (isModalVisible('cmdkModal')) closeCmdk();
      else openCmdk();
      return;
    }

    if (isModalVisible('cmdkModal')) {
      if (ev.key === 'Escape') { ev.preventDefault(); closeCmdk(); }
      else if (ev.key === 'ArrowDown') { ev.preventDefault(); cmdkIndex++; renderCmdkList(); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); cmdkIndex--; renderCmdkList(); }
      else if (ev.key === 'Enter') { ev.preventDefault(); runCmdkSelected(); }
      return;
    }

    if (isModalVisible('taskModal')) {
      if (ev.key === 'Escape') { ev.preventDefault(); closeTaskModal(); }
      return;
    }

    if (isModalVisible('helpModal')) {
      if (ev.key === 'Escape') { ev.preventDefault(); closeHelp(); }
      return;
    }

    if (ev.key === 'Escape') {
      if (drawerSid) closeDrawer();
      else if (isModalVisible('cmdkModal')) closeCmdk();
      return;
    }

    var tag = ev.target && ev.target.tagName ? String(ev.target.tagName).toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (ev.target && ev.target.isContentEditable)) {
      if (ev.key === 'Enter') {
        if (ev.target.id === 'drawerPromptInput') { ev.preventDefault(); handleDrawerAct('send'); }
        else if (ev.target.id === 'feedbackInput') { ev.preventDefault(); handleFeedbackSend(); }
      }
      return;
    }

    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

    var k = ev.key;
    if (k === 'j' || k === 'J') {
      if (view === 'inbox') { ev.preventDefault(); moveReviewSelection(1); }
    } else if (k === 'k' || k === 'K') {
      if (view === 'inbox') { ev.preventDefault(); moveReviewSelection(-1); }
    } else if (k === 'a' || k === 'A') {
      if (view === 'inbox' && !drawerSid && !anyModalOpen() && selectedReviewSid) {
        var s = getSession(selectedReviewSid);
        if (!s) return;
        ev.preventDefault();
        if (s.status === 'stuck') doAction('focus', s.id);
        else if (s.status === 'waiting') doAction('approve', s.id);
      }
    } else if (k === 'd' || k === 'D') {
      if (view === 'inbox' && !drawerSid && !anyModalOpen() && selectedReviewSid) {
        var sd = getSession(selectedReviewSid);
        if (!sd) return;
        ev.preventDefault();
        if (sd.status === 'stuck') doAction('ack', sd.id);
        else doAction('deny', sd.id);
      }
    } else if (k === 'n' || k === 'N') {
      ev.preventDefault();
      openTaskModal();
    } else if (k === 'o' || k === 'O') {
      var osid = selectedReviewSid || changesSessionId;
      if (osid) { ev.preventDefault(); openDrawer(osid, 'overview'); }
    } else if (k === 't' || k === 'T') {
      ev.preventDefault();
      toggleTheme();
    } else if (k === 'm' || k === 'M') {
      ev.preventDefault();
      if (mode === 'sim') enterLive(); else enterSim();
    } else if (k === '?') {
      ev.preventDefault();
      openHelp();
    }
  }

  function bindDirect(id, evt, fn) {
    var el = $(id);
    if (el) el.addEventListener(evt, fn);
  }

  function bindEvents() {
    document.body.addEventListener('click', onBodyClick);
    document.addEventListener('keydown', onKeyDown);

    bindDirect('modeSimBtn', 'click', function () { enterSim(); });
    bindDirect('modeLiveBtn', 'click', function () { enterLive(); });
    bindDirect('liveRetryBtn', 'click', function () { enterLive(); });
    bindDirect('liveBackSimBtn', 'click', function () { enterSim(); });

    bindDirect('themeBtn', 'click', toggleTheme);
    bindDirect('soundBtn', 'click', function () {
      soundOn = !soundOn;
      storageSet('vigil-sound', soundOn ? 'on' : 'off');
      updateSoundIcon();
      if (soundOn) { playSound('task_done'); toast('提示音已开启', '', 'info'); }
      else toast('提示音已静音', '', 'info');
    });
    bindDirect('notifyBtn', 'click', requestNotify);
    bindDirect('helpBtn', 'click', openHelp);
    bindDirect('helpCloseBtn', 'click', closeHelp);

    bindDirect('cmdkBtn', 'click', openCmdk);
    bindDirect('cmdkInput', 'input', function () { cmdkIndex = 0; renderCmdkList(); });
    bindDirect('newTaskBtn', 'click', openTaskModal);
    bindDirect('boardNewTaskBtn', 'click', openTaskModal);
    bindDirect('taskCancelBtn', 'click', closeTaskModal);
    bindDirect('taskModalCloseBtn', 'click', closeTaskModal);
    bindDirect('taskSubmitBtn', 'click', submitTask);
    bindDirect('taskHarness', 'change', updateTaskCustomUI);

    bindDirect('approveAllBtn', 'click', doApproveAll);
    bindDirect('drawerBackdrop', 'click', closeDrawer);

    bindDirect('boardSearchInput', 'input', function (ev) {
      boardQuery = ev.target.value || '';
      renderBoard();
    });
    bindDirect('searchInput', 'input', function (ev) {
      query = ev.target.value || '';
      renderFleet();
    });
    bindDirect('filterPills', 'click', function (ev) {
      var t = ev.target;
      if (!t || !t.closest) return;
      var pill = t.closest('.filter-pill[data-filter]');
      if (!pill) return;
      filter = pill.getAttribute('data-filter') || 'all';
      renderFleet();
    });

    bindDirect('pauseBtn', 'click', togglePause);
    bindDirect('simSurgeBtn', 'click', function () { if (sim) sim.surge(); });
    bindDirect('simStormBtn', 'click', function () {
      if (sim) { sim.storm(); toast('正在注入重试风暴…', '同一命令连续失败 3 次将触发防烧穿警报', 'info'); }
    });
    bindDirect('simContextBtn', 'click', function () {
      if (sim) { sim.contextSpike(); toast('已注入上下文占用测试', '模拟单会话上下文占用升至约 88%', 'info'); }
    });
    bindDirect('simDoneBtn', 'click', function () { if (sim) sim.completeAll(); });
    bindDirect('simResetBtn', 'click', resetSim);

    bindDirect('changesSessionSelect', 'change', function (ev) {
      changesSessionId = ev.target.value || null;
      selectedChangeFile = -1;
      changesGitFiles = null;
      changesGitError = '';
      renderChanges();
    });
    bindDirect('changesSource', 'change', function (ev) {
      var val = ev.target.value;
      if (val === 'git') {
        if (mode !== 'live') {
          toast('实时 Git Diff 仅在「实时监控」模式下连接本地服务可用，已为你展示会话内代码编辑', '', 'info');
          ev.target.value = 'session';
          renderChanges();
          return;
        }
        selectedChangeFile = -1;
        changesGitFiles = null;
        changesGitError = '';
        loadGitDiff();
      }
      renderChanges();
    });
    bindDirect('changesRefreshBtn', 'click', function () {
      if (changesSourceValue() === 'git') {
        if (mode !== 'live') {
          var src = $('changesSource');
          if (src) src.value = 'session';
          renderChanges();
          return;
        }
        changesGitFiles = null;
        changesGitError = '';
        loadGitDiff();
      } else {
        renderChanges();
      }
    });
    bindDirect('feedbackSendBtn', 'click', handleFeedbackSend);
  }

  function init() {
    var savedTheme = storageGet('vigil-theme');
    theme = (savedTheme === 'light' || savedTheme === 'dark') ? savedTheme : 'dark';
    var savedSound = storageGet('vigil-sound');
    soundOn = savedSound !== 'off';
    notifyOn = ('Notification' in window) && Notification.permission === 'granted' && storageGet('vigil-notify') !== 'off';

    var params = null;
    try { params = new URLSearchParams(location.search); } catch (e) {}
    var urlView = params ? params.get('view') : null;
    var urlTheme = params ? params.get('theme') : null;
    var demoAction = params ? params.get('demo') : null;

    if (urlTheme === 'light' || urlTheme === 'dark') theme = urlTheme;
    applyTheme(theme);
    updateSoundIcon();
    updateNotifyUI();
    updateTaskCustomUI();
    bindEvents();

    enterSim(true);
    switchView(urlView && VIEWS.indexOf(urlView) !== -1 ? urlView : 'inbox');

    setInterval(lightTick, 1000);

    if (demoAction === 'action' && mode === 'sim') {
      setTimeout(function () { if (mode === 'sim' && sim) sim.surge(); }, 600);
      setTimeout(function () { if (mode === 'sim' && sim) sim.storm(); }, 1700);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
