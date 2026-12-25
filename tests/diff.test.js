const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../src/shared/diff.js');

test('computeLineDiff highlights only changed lines and preserves context', () => {
  const oldText = 'function a() {\n  return 1;\n}\nconst keep = true;';
  const newText = 'function a() {\n  return 2;\n}\nconst keep = true;';
  const rows = D.computeLineDiff(oldText, newText);
  const st = D.summarizeRows(rows);
  assert.equal(st.added, 1);
  assert.equal(st.removed, 1);
  assert.ok(rows.some(r => r.type === 'context' && r.text === 'const keep = true;'));
});

test('computeLineDiff handles pure additions', () => {
  const rows = D.computeLineDiff('', 'a\nb\nc');
  assert.equal(rows.length, 3);
  assert.ok(rows.every(r => r.type === 'add'));
});

test('toolInputToDiff builds diff for Edit and Write', () => {
  const edit = D.toolInputToDiff('Edit', { file_path: 'src/a.ts', old_string: 'const x = 1;\n', new_string: 'const x = 2;\n' });
  assert.equal(edit.file, 'src/a.ts');
  assert.equal(edit.stats.added, 1);
  assert.equal(edit.stats.removed, 1);

  const write = D.toolInputToDiff('Write', { file_path: 'src/new.ts', content: 'a\nb' });
  assert.equal(write.kind, 'write');
  assert.equal(write.stats.added, 2);

  assert.equal(D.toolInputToDiff('Bash', { command: 'ls' }), null);
});

test('parseUnifiedDiff parses multi-file git patches with correct stats', () => {
  const patch = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 111..222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,3 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 20;',
    'diff --git a/new.js b/new.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/new.js',
    '@@ -0,0 +1,2 @@',
    '+hello',
    '+world'
  ].join('\n');
  const r = D.parseUnifiedDiff(patch);
  assert.equal(r.files.length, 2);
  assert.equal(r.files[0].path, 'src/a.ts');
  assert.equal(r.files[0].added, 1);
  assert.equal(r.files[0].removed, 1);
  assert.equal(r.files[1].path, 'new.js');
  assert.equal(r.files[1].status, 'A');
  assert.equal(r.files[1].added, 2);
  assert.equal(r.totalAdded, 3);
  assert.equal(r.totalRemoved, 1);
});

test('historyToFileChanges lists each edit separately instead of fabricating a merged diff', () => {
  const files = D.historyToFileChanges([
    { file_path: 'a.ts', old_string: 'const a = 1;', new_string: 'const a = 2;', tool: 'Edit' },
    { file_path: 'b.ts', old_string: '', new_string: 'hello', tool: 'Write' },
    { file_path: 'a.ts', old_string: 'function boot() {', new_string: 'function boot(verbose) {', tool: 'Edit' }
  ]);
  assert.equal(files.length, 2);
  assert.equal(files[0].path, 'a.ts');
  assert.equal(files[0].edits, 2);
  assert.equal(files[0].aggregated, false);
  assert.deepEqual(
    files[0].rows.filter(r => r.type === 'meta').map(r => r.text),
    ['编辑 #1 · Edit', '编辑 #2 · Edit']
  );
  assert.deepEqual(files[0].rows.filter(r => r.type === 'add').map(r => r.text), ['const a = 2;', 'function boot(verbose) {']);
  assert.deepEqual(files[0].rows.filter(r => r.type === 'del').map(r => r.text), ['const a = 1;', 'function boot() {']);
  assert.equal(files[0].added, 2);
  assert.equal(files[0].removed, 2);
  assert.equal(files[1].status, 'A');
});
