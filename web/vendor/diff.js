(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VigilDiff = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function splitLines(s) {
    if (s == null || s === '') return [];
    var norm = String(s).replace(/\r\n/g, '\n').replace(/\n$/, '');
    return norm === '' ? [] : norm.split('\n');
  }

  function computeLineDiff(oldText, newText) {
    var a = splitLines(oldText);
    var b = splitLines(newText);

    var start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    var endA = a.length, endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
      endA--;
      endB--;
    }

    var prefix = a.slice(0, start).map(function (t) { return { type: 'context', text: t }; });
    var suffix = a.slice(endA).map(function (t) { return { type: 'context', text: t }; });
    var midA = a.slice(start, endA);
    var midB = b.slice(start, endB);

    var mid = [];
    var m = midA.length, n = midB.length;
    if (m === 0 && n === 0) {
      // nothing changed
    } else if (m * n > 60000 || m > 800 || n > 800) {
      midA.forEach(function (t) { mid.push({ type: 'del', text: t }); });
      midB.forEach(function (t) { mid.push({ type: 'add', text: t }); });
    } else {
      var w = n + 1;
      var dp = new Int32Array((m + 1) * w);
      for (var i = m - 1; i >= 0; i--) {
        for (var j = n - 1; j >= 0; j--) {
          dp[i * w + j] = midA[i] === midB[j]
            ? dp[(i + 1) * w + (j + 1)] + 1
            : Math.max(dp[(i + 1) * w + j], dp[i * w + (j + 1)]);
        }
      }
      var ii = 0, jj = 0;
      while (ii < m || jj < n) {
        if (ii < m && jj < n && midA[ii] === midB[jj]) {
          mid.push({ type: 'context', text: midA[ii] });
          ii++;
          jj++;
        } else if (ii < m && (jj === n || dp[(ii + 1) * w + jj] >= dp[ii * w + (jj + 1)])) {
          mid.push({ type: 'del', text: midA[ii] });
          ii++;
        } else {
          mid.push({ type: 'add', text: midB[jj] });
          jj++;
        }
      }
    }
    return prefix.concat(mid, suffix);
  }

  function summarizeRows(rows) {
    var added = 0, removed = 0;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].type === 'add') added++;
      else if (rows[i].type === 'del') removed++;
    }
    return { added: added, removed: removed };
  }

  function toolInputToDiff(tool, input) {
    if (!input || typeof input !== 'object') return null;
    if (tool === 'Edit' || tool === 'NotebookEdit') {
      var oldS = input.old_string != null ? input.old_string : (input.old_source || '');
      var newS = input.new_string != null ? input.new_string : (input.new_source || '');
      var rows = computeLineDiff(oldS, newS);
      return {
        file: input.file_path || input.notebook_path || '(未指定文件)',
        kind: 'edit',
        rows: rows,
        stats: summarizeRows(rows)
      };
    }
    if (tool === 'MultiEdit' && Array.isArray(input.edits)) {
      var all = [];
      input.edits.forEach(function (e) {
        all = all.concat(computeLineDiff(e.old_string || '', e.new_string || ''));
      });
      return { file: input.file_path || '(未指定文件)', kind: 'edit', rows: all, stats: summarizeRows(all) };
    }
    if (tool === 'Write') {
      var wrows = computeLineDiff('', input.content || '');
      return { file: input.file_path || '(未指定文件)', kind: 'write', rows: wrows, stats: summarizeRows(wrows) };
    }
    return null;
  }

  function parseUnifiedDiff(text) {
    var lines = splitLines(text || '');
    var files = [];
    var cur = null;
    var hunk = null;
    var inHunk = false;

    function ensureFile(p) {
      if (!cur) {
        cur = { path: p || 'unknown', status: 'M', added: 0, removed: 0, hunks: [] };
        files.push(cur);
        inHunk = false;
      }
      return cur;
    }

    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (ln.indexOf('diff --git ') === 0) {
        var m = ln.match(/^diff --git a\/(.*?) b\/(.*)$/);
        cur = { path: m ? m[2] : 'unknown', status: 'M', added: 0, removed: 0, hunks: [] };
        files.push(cur);
        hunk = null;
        inHunk = false;
      } else if (ln.indexOf('new file mode') === 0) {
        ensureFile();
        cur.status = 'A';
      } else if (ln.indexOf('deleted file mode') === 0) {
        ensureFile();
        cur.status = 'D';
      } else if (ln.indexOf('--- ') === 0 && !inHunk) {
        ensureFile(ln.slice(4).trim());
      } else if (ln.indexOf('+++ ') === 0 && !inHunk) {
        ensureFile();
        var p = ln.slice(4).trim();
        if (p === '/dev/null') {
          cur.status = 'D';
        } else {
          var clean = p.replace(/^b\//, '').replace(/\t.*$/, '');
          cur.path = clean;
          if (cur.status === 'M' && /\/dev\/null/.test(lines[i - 1] || '')) cur.status = 'A';
        }
      } else if (ln.indexOf('@@') === 0) {
        ensureFile();
        hunk = { header: ln, lines: [] };
        cur.hunks.push(hunk);
        inHunk = true;
      } else if (inHunk && hunk) {
        if (ln.indexOf('+') === 0) {
          hunk.lines.push({ type: 'add', text: ln.slice(1) });
          cur.added++;
        } else if (ln.indexOf('-') === 0) {
          hunk.lines.push({ type: 'del', text: ln.slice(1) });
          cur.removed++;
        } else if (ln.indexOf(' ') === 0 || ln === '') {
          hunk.lines.push({ type: 'context', text: ln.slice(1) });
        }
      }
    }

    var totalAdded = files.reduce(function (a, f) { return a + f.added; }, 0);
    var totalRemoved = files.reduce(function (a, f) { return a + f.removed; }, 0);
    return { files: files, totalAdded: totalAdded, totalRemoved: totalRemoved };
  }

  function historyToFileChanges(editHistory) {
    var map = {};
    var order = [];
    (editHistory || []).forEach(function (e) {
      var key = e.file_path;
      if (!map[key]) {
        map[key] = { path: key, status: e.old_string ? 'M' : 'A', events: [] };
        order.push(key);
      }
      map[key].events.push(e);
    });
    var files = order.map(function (k) {
      var f = map[k];
      var rows = [];
      if (f.events.length === 1) {
        rows = computeLineDiff(f.events[0].old_string || '', f.events[0].new_string || '');
      } else {
        // Show every edit against its own old/new text. Never stack edits into a
        // reconstructed "virtual file": that produced diffs that did not match disk.
        f.events.forEach(function (ev, idx) {
          rows.push({ type: 'meta', text: '编辑 #' + (idx + 1) + ' · ' + (ev.tool || 'Edit') });
          rows = rows.concat(computeLineDiff(ev.old_string || '', ev.new_string || ''));
        });
      }
      var st = summarizeRows(rows);
      return { path: f.path, status: f.status, rows: rows, added: st.added, removed: st.removed, edits: f.events.length, aggregated: f.events.length === 1 };
    });
    return files;
  }

  return {
    computeLineDiff: computeLineDiff,
    summarizeRows: summarizeRows,
    toolInputToDiff: toolInputToDiff,
    parseUnifiedDiff: parseUnifiedDiff,
    historyToFileChanges: historyToFileChanges
  };
});
