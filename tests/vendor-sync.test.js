const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('web/vendor shared bundles stay byte-identical to src/shared sources (run npm run sync)', () => {
  for (const f of ['state-machine.js', 'diff.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'shared', f), 'utf8');
    const vend = fs.readFileSync(path.join(__dirname, '..', 'web', 'vendor', f), 'utf8');
    assert.equal(vend, src, `${f} in web/vendor is out of date; run npm run sync`);
  }
});
