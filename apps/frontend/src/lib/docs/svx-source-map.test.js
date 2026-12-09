import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { SourceMapConsumer } from 'source-map-js';
import { annotateSvxChunkMap, findOccurrencePositions } from './svx-chunk-map.js';
import { buildSvxSourceMap, scanSvxAttributeValues, scanSvxHeadings } from './svx-source-map.js';
import { createDocsMdsvexPreprocessor } from './svx-preprocess.js';

const geojsonSvxUrl = new URL(
  '../../routes/(public)/docs/map-creators/geojson-overlays/+page.svx',
  import.meta.url
);
const mapFormatSvxUrl = new URL(
  '../../routes/(public)/docs/map-creators/map-format/+page.svx',
  import.meta.url
);
const geojsonSource = readFileSync(geojsonSvxUrl, 'utf8');
const mapFormatSource = readFileSync(mapFormatSvxUrl, 'utf8');

/**
 * Resolve every literal occurrence of `needle` in `code` through `map`.
 * @param {string} code
 * @param {any} map
 * @param {string} needle
 */
async function resolveOccurrences(code, map, needle) {
  const consumer = new SourceMapConsumer(map);
  return findOccurrencePositions(code, needle).map((position) => ({
    generated: position,
    resolved: consumer.originalPositionFor({
      line: position.line,
      column: position.column
    })
  }));
}

test('the GeoJSON Overlays document carries the renamed heading and exact probe positions', () => {
  const headings = scanSvxHeadings(geojsonSource);
  const heading = headings.find((item) => item.id === 'add-metashape381-here');
  assert.ok(heading, 'new heading id is present');
  assert.equal(heading.title, 'Add 🗺️ MetaShape381 here');
  assert.equal(heading.line, 45, 'heading stays on line 45');

  const codeFragment = heading.fragments.find((fragment) => fragment.kind === 'code');
  assert.ok(codeFragment, 'MetaShape381 is parsed as an inline code fragment');
  assert.equal(codeFragment.value, 'MetaShape381');
  // UTF-16 column of the first M in `## Add 🗺️ \`MetaShape381\` here`.
  assert.equal(codeFragment.column, 12);
  assert.match(
    geojsonSource.split('\n')[44],
    /^## Add 🗺️ `MetaShape381` here$/,
    'heading source marks MetaShape381 as inline code'
  );

  const attributes = scanSvxAttributeValues(geojsonSource);
  const caution = attributes.find((attribute) => attribute.value === 'caution');
  assert.ok(caution, 'Aside caution attribute value is scanned');
  assert.equal(caution.line, 39);
  assert.equal(caution.column, 13, 'first c of caution is at 0-based column 13');
});

test('the Map JSON and Tags page outline and anchors stay unchanged', () => {
  const headings = scanSvxHeadings(mapFormatSource);
  assert.deepEqual(
    headings.map((heading) => ({ id: heading.id, title: heading.title })),
    [
      { id: 'require-pano-ids', title: 'Require Pano IDs' },
      { id: 'tag-every-location', title: 'Tag every location' },
      { id: 'multiple-metas-at-one-location', title: 'Multiple metas at one location' },
      { id: 'upload-modes', title: 'Upload modes' },
      { id: 'upload-the-export', title: 'Upload the export' }
    ]
  );
});

test('buildSvxSourceMap maps both heading copies and the Aside value to exact source chars', async () => {
  const source = [
    '---',
    'title: Example',
    '---',
    '',
    '<script>',
    "  import { Aside } from '$lib/components/docs';",
    '</script>',
    '',
    '## Add 🗺️ `MetaShape381` here',
    '',
    '<Aside type="caution">',
    '',
    'Unsupported geometry.',
    '',
    '</Aside>'
  ].join('\n');

  // Shape of the mdsvex-generated Svelte component: serialized metadata
  // (TOC data) plus the rendered markup.
  const generated = [
    '<script context="module">',
    'export const metadata = {"headings":[{"depth":2,"id":"add-metashape381-here","title":"Add 🗺️ MetaShape381 here"}]};',
    '</script>',
    '<script>',
    "  import { Aside } from '$lib/components/docs';",
    '</script>',
    '<Layout>',
    '<h2 id="add-metashape381-here">Add 🗺️ <code>MetaShape381</code> here</h2>',
    '<Aside type="caution">',
    '<p>Unsupported geometry.</p>',
    '</Aside>',
    '</Layout>'
  ].join('\n');

  const map = buildSvxSourceMap({
    source,
    generated,
    filename: '/repo/apps/frontend/src/routes/docs/example/+page.svx'
  });

  assert.equal(map.version, 3);
  assert.equal(map.sources[0], '/repo/apps/frontend/src/routes/docs/example/+page.svx');

  const mResolutions = await resolveOccurrences(generated, map, 'MetaShape381');
  assert.equal(mResolutions.length, 2, 'TOC copy and body copy both present');
  for (const { resolved } of mResolutions) {
    assert.equal(resolved.line, 9, 'both M copies resolve to the heading line');
    assert.equal(resolved.column, 12, 'both M copies resolve to the MetaShape381 first column');
  }

  const cautionResolutions = await resolveOccurrences(generated, map, 'caution');
  assert.equal(cautionResolutions.length, 1);
  assert.equal(cautionResolutions[0].resolved.line, 11);
  assert.equal(cautionResolutions[0].resolved.column, 13);
});

test('annotateSvxChunkMap makes the delivered minified chunk probes resolve exactly', async () => {
  // A sparse existing chunk map (the coarse chain output) referencing the real
  // document as its only source.
  const existingMap = {
    version: 3,
    file: '27.chunk.js',
    names: [],
    sources: ['../../../../../../src/routes/(public)/docs/map-creators/geojson-overlays/+page.svx'],
    sourcesContent: [geojsonSource],
    mappings: ''
  };
  const chunkCode =
    'var d={headings:[{title:`Add 🗺️ MetaShape381 here`}]};' +
    'u(d,{type:`caution`});' +
    'var html=`<h2 id="add-metashape381-here">Add 🗺️ <code>MetaShape381</code> here</h2>`;';

  const { map, added, anchored } = annotateSvxChunkMap(existingMap, chunkCode);
  assert.ok(added > 0);
  assert.ok(anchored >= 3, 'two M occurrences plus caution are anchored');

  const mResolutions = await resolveOccurrences(chunkCode, map, 'MetaShape381');
  assert.equal(mResolutions.length, 2);
  for (const { generated, resolved } of mResolutions) {
    assert.equal(generated.line, 1);
    assert.equal(resolved.line, 45, `M at chunk column ${generated.column} maps to line 45`);
    assert.equal(resolved.column, 12, `M at chunk column ${generated.column} maps to column 12`);
    assert.equal(
      resolved.source,
      existingMap.sources[0],
      'resolution keeps the repository .svx source'
    );
  }

  const cautionResolutions = await resolveOccurrences(chunkCode, map, 'caution');
  assert.equal(cautionResolutions.length, 1);
  assert.equal(cautionResolutions[0].resolved.line, 39);
  assert.equal(cautionResolutions[0].resolved.column, 13);
});

test('the wired mdsvex preprocessor returns a map that resolves the real page probes', async () => {
  const preprocessor = createDocsMdsvexPreprocessor();
  assert.ok(preprocessor.markup, 'preprocessor exposes a markup hook');
  const result = await preprocessor.markup({
    content: geojsonSource,
    filename: new URL(geojsonSvxUrl).pathname
  });
  assert.ok(result?.map, 'preprocessor exposes a source map');

  const mResolutions = await resolveOccurrences(result.code, result.map, 'MetaShape381');
  assert.equal(mResolutions.length, 2, 'metadata/TOC and rendered body copies');
  for (const { resolved } of mResolutions) {
    assert.equal(resolved.line, 45);
    assert.equal(resolved.column, 12);
  }

  const cautionResolutions = await resolveOccurrences(result.code, result.map, 'caution');
  assert.equal(cautionResolutions.length, 1);
  assert.equal(cautionResolutions[0].resolved.line, 39);
  assert.equal(cautionResolutions[0].resolved.column, 13);
});
