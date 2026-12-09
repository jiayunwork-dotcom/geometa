/**
 * Final-chunk source-map correction for `.svx` pages.
 *
 * The mdsvex preprocessor map ({@link ./svx-source-map.js}) restores the
 * missing link from mdsvex's intermediate component back to the original
 * `.svx`. The Svelte compiler and the bundler/minifier then compose that
 * chain, but the outer maps keep coarse segments inside serialized
 * front-matter strings (the TOC data) and generated template literals (the
 * body markup). A lookup from the first character of a heading/attribute
 * string in the delivered, minified chunk can therefore snap to a
 * neighbouring anchor instead of the exact source character.
 *
 * This module merges exact segments at the delivered chunk positions of
 * every heading fragment and verbatim component attribute value taken from
 * the `.svx` sources already referenced by a chunk map. The injected
 * segments are ordinary v3 mappings, so the Sentry upload/sorcery chain and
 * any standard SourceMapConsumer resolve them to the exact line/column in the
 * repository file.
 */

import { SourceMapConsumer } from 'source-map-js';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeMappings, scanSvxAttributeValues, scanSvxHeadings } from './svx-source-map.js';

/**
 * @typedef {import('./svx-source-map.js').MapSegment} MapSegment
 * @typedef {Object} ChunkSourceMap
 * @property {number} version
 * @property {string[]} sources
 * @property {(string | null)[]} [sourcesContent]
 * @property {string} mappings
 * @property {string[]} [names]
 * @property {string} [file]
 */

/**
 * All literal occurrences of `needle` in `code`, reported as 1-based lines
 * and 0-based columns of each occurrence's first UTF-16 character.
 * @param {string} code
 * @param {string} needle
 * @returns {{ line: number, column: number }[]}
 */
export const findOccurrencePositions = (code, needle) => {
  /** @type {{ line: number, column: number }[]} */
  const positions = [];
  let from = 0;
  for (;;) {
    const index = code.indexOf(needle, from);
    if (index === -1) break;
    let line = 1;
    let lineStart = 0;
    for (let i = 0; i < index; i++) {
      if (code[i] === '\n') {
        line++;
        lineStart = i + 1;
      }
    }
    positions.push({ line, column: index - lineStart });
    from = index + needle.length;
  }
  return positions;
};

/**
 * Merge exact `.svx` anchor segments into a final bundle chunk map.
 * Existing segments are preserved; anchors at the same generated position
 * override the previous (coarse) mapping.
 * @param {ChunkSourceMap} map  v3 source map attached to the chunk
 * @param {string} code  final chunk code
 * @returns {{ map: ChunkSourceMap, added: number, anchored: number }}
 */
export const annotateSvxChunkMap = (map, code) => {
  if (
    !map ||
    !Array.isArray(map.sources) ||
    typeof code !== 'string' ||
    typeof map.mappings !== 'string'
  ) {
    return { map, added: 0, anchored: 0 };
  }

  const consumer = new SourceMapConsumer(/** @type {any} */ (map));
  /** @type {Map<string, MapSegment>} */
  const segmentByKey = new Map();
  /** @type {MapSegment[]} */
  const segments = [];
  /**
   * @param {number} line
   * @param {number} column
   */
  const keyOf = (line, column) => `${line}:${column}`;

  consumer.eachMapping((mapping) => {
    const sourceIndex = Math.max(0, map.sources.indexOf(mapping.source ?? ''));
    /** @type {MapSegment} */
    const segment = {
      generatedLine: mapping.generatedLine,
      generatedColumn: mapping.generatedColumn,
      sourceIndex,
      originalLine: mapping.originalLine ?? 0,
      originalColumn: mapping.originalColumn ?? 0
    };
    segments.push(segment);
    segmentByKey.set(keyOf(segment.generatedLine, segment.generatedColumn), segment);
  });

  let added = 0;
  let anchored = 0;
  /**
   * @param {number} generatedLine
   * @param {number} generatedColumn
   * @param {number} sourceIndex
   * @param {number} originalLine
   * @param {number} originalColumn
   */
  const addAnchor = (generatedLine, generatedColumn, sourceIndex, originalLine, originalColumn) => {
    const key = keyOf(generatedLine, generatedColumn);
    const existing = segmentByKey.get(key);
    if (existing) {
      existing.sourceIndex = sourceIndex;
      existing.originalLine = originalLine;
      existing.originalColumn = originalColumn;
    } else {
      /** @type {MapSegment} */
      const segment = {
        generatedLine,
        generatedColumn,
        sourceIndex,
        originalLine,
        originalColumn
      };
      segmentByKey.set(key, segment);
      segments.push(segment);
      added++;
    }
    anchored++;
  };

  map.sources.forEach((sourcePath, sourceIndex) => {
    if (typeof sourcePath !== 'string' || !sourcePath.endsWith('.svx')) return;
    const source = map.sourcesContent?.[sourceIndex];
    if (typeof source !== 'string') return;

    /** @type {{ needle: string, line: number, column: number }[]} */
    const targets = [];
    for (const heading of scanSvxHeadings(source)) {
      for (const fragment of heading.fragments) {
        if (fragment.value) {
          targets.push({
            needle: fragment.value,
            line: fragment.line,
            column: fragment.column
          });
        }
      }
    }
    for (const attribute of scanSvxAttributeValues(source)) {
      targets.push({
        needle: attribute.value,
        line: attribute.line,
        column: attribute.column
      });
    }

    for (const target of targets) {
      for (const position of findOccurrencePositions(code, target.needle)) {
        addAnchor(position.line, position.column, sourceIndex, target.line, target.column);
      }
    }
  });

  const sorted = [...segmentByKey.values()].sort(
    (a, b) => a.generatedLine - b.generatedLine || a.generatedColumn - b.generatedColumn
  );
  const mappings = encodeMappings(sorted, code.split('\n').length);
  return { map: { ...map, mappings }, added, anchored };
};

/**
 * Vite/Rolldown build plugin that corrects `.svx` mappings in the emitted
 * chunk map files after bundling and minification.
 *
 * The correction is written to the `.map` file on disk in `writeBundle`,
 * before the SvelteKit adapter copies the client/server output into `build/`
 * and before the Sentry integration flattens and uploads the maps. Mutating
 * `chunk.map` in `generateBundle` is not honoured by Rolldown's map writer,
 * so the file is rewritten directly.
 * @returns {import('vite').Plugin}
 */
export const svxSourceMapAnchorPlugin = () => ({
  name: 'geometa-svx-chunk-source-maps',
  apply: 'build',
  writeBundle(outputOptions, bundle) {
    const outputDirectory = outputOptions.dir || process.cwd();
    for (const chunk of Object.values(bundle)) {
      if (chunk.type !== 'chunk' || !chunk.map || typeof chunk.fileName !== 'string') continue;
      const referencesSvx = chunk.map.sources?.some(
        (source) => typeof source === 'string' && source.endsWith('.svx')
      );
      if (!referencesSvx) continue;

      const jsPath = join(outputDirectory, chunk.fileName);
      const mapPath = `${jsPath}.map`;
      /** @type {any} */
      let map = chunk.map;
      try {
        map = JSON.parse(readFileSync(mapPath, 'utf8'));
      } catch {
        // The in-memory chunk map is the fallback.
      }

      const { map: correctedMap, anchored } = annotateSvxChunkMap(map, chunk.code);
      if (anchored > 0) {
        // The corrected map is written to disk; later hooks (Sentry's map
        // flattening/upload) read the emitted files rather than this bundle.
        writeFileSync(mapPath, JSON.stringify(correctedMap));
        console.log(
          `[svx-source-map] anchored ${anchored} exact .svx mapping(s) in ${chunk.fileName}.map`
        );
      }
    }
  }
});
