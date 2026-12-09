import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanPublishOutput, findFiles, stripMappingDirectives } from './clean-publish-maps.mjs';

/** @returns {string} */
const createFixtureTree = () => {
  const root = mkdtempSync(join(tmpdir(), 'geometa-clean-maps-'));
  mkdirSync(join(root, 'client', '_app'), { recursive: true });
  mkdirSync(join(root, 'prerendered', 'docs'), { recursive: true });

  writeFileSync(join(root, 'client', 'app.js'), 'const x = 1;\n//# sourceMappingURL=app.js.map\n');
  writeFileSync(join(root, 'client', 'app.js.map'), '{"version":3,"mappings":""}');
  writeFileSync(
    join(root, 'client', 'style.css'),
    'body{color:red}\n/*# sourceMappingURL=style.css.map */\n'
  );
  writeFileSync(join(root, 'client', 'style.css.map'), '{"version":3,"mappings":""}');
  writeFileSync(join(root, 'client', 'app.js.gz'), 'compressed');
  writeFileSync(join(root, 'client', 'app.js.map.gz'), 'compressed-map');
  writeFileSync(
    join(root, 'prerendered', 'docs', 'page.html'),
    '<script src="/app.js"></script>\n'
  );
  writeFileSync(join(root, 'server.js'), '//@ sourceMappingURL=server.js.map\nconst y=2;');
  writeFileSync(join(root, 'server.js.map'), '{"version":3,"mappings":""}');
  return root;
};

test('cleanPublishOutput removes every map artifact and strips mapping directives', () => {
  const root = createFixtureTree();
  try {
    const { removedMaps, stripped } = cleanPublishOutput(root);

    assert.equal(removedMaps.length, 4, 'js map, css map, gzip map and server map are removed');
    for (const mapPath of removedMaps) {
      assert.equal(existsSync(mapPath), false, `removed ${mapPath}`);
    }
    assert.equal(existsSync(join(root, 'client', 'app.js.gz')), true, 'non-map compression stays');
    assert.equal(existsSync(join(root, 'client', 'app.js')), true);
    assert.equal(existsSync(join(root, 'prerendered', 'docs', 'page.html')), true);

    const strippedFiles = stripped.map((entry) => entry.file);
    assert.ok(strippedFiles.includes(join(root, 'client', 'app.js')));
    assert.ok(strippedFiles.includes(join(root, 'client', 'style.css')));
    assert.ok(strippedFiles.includes(join(root, 'server.js')));

    assert.match(readFileSync(join(root, 'client', 'app.js'), 'utf8'), /^const x = 1;\n/);
    assert.doesNotMatch(readFileSync(join(root, 'client', 'app.js'), 'utf8'), /sourceMappingURL/);
    assert.doesNotMatch(
      readFileSync(join(root, 'client', 'style.css'), 'utf8'),
      /sourceMappingURL/
    );
    assert.doesNotMatch(readFileSync(join(root, 'server.js'), 'utf8'), /sourceMappingURL/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findFiles and directive stripping are safe on empty/absent directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'geometa-clean-empty-'));
  try {
    assert.deepEqual(
      findFiles(join(root, 'missing'), () => true),
      []
    );
    const file = join(root, 'a.js');
    writeFileSync(file, '//# sourceMappingURL=x.js.map');
    const changed = stripMappingDirectives([file]);
    assert.equal(changed.length, 1);
    assert.equal(readFileSync(file, 'utf8'), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
