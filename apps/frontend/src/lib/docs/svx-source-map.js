/**
 * Source map reconstruction for mdsvex `.svx` documents.
 *
 * mdsvex turns a `.svx` file into a Svelte component but returns an empty
 * source map (`map: ''`). The Svelte/Vite/Rolldown chain therefore maps the
 * compiled output back to positions in mdsvex's intermediate component code
 * while labelling them with the original `.svx` path. Line numbers drift as
 * mdsvex injects the front-matter module script, the layout wrapper and
 * reflows fenced code, so Sentry/stack-trace lookups land near the top of the
 * document instead of the real heading or attribute.
 *
 * This module builds a precise v3 source map from the mdsvex-generated
 * component back to the original `.svx`:
 *
 * - a monotone character alignment (LCS) covers the transformed markup and
 *   verbatim blocks;
 * - explicit heading anchors map both copies of every heading title (the
 *   serialized front-matter/TOC data and the rendered `<h2>/<h3>`) to the
 *   exact characters of the heading in the source document;
 * - verbatim component tags (for example `<Aside type="caution">`) anchor
 *   their attribute values to the matching source positions.
 *
 * The returned map is consumed by the Svelte compiler's preprocessor-map
 * merging, so the rest of the build chain composes it without any other
 * changes.
 */

import { slug } from './remark-headings.js';

/**
 * @typedef {{ line: number, column: number }} SourcePosition  line is 1-based, column 0-based UTF-16
 * @typedef {{ kind: 'text' | 'code', value: string, line: number, column: number }} HeadingFragment
 * @typedef {{ depth: number, id: string, title: string, line: number, fragments: HeadingFragment[] }} SvxHeading
 * @typedef {{ generatedLine: number, generatedColumn: number, sourceIndex: number, originalLine: number, originalColumn: number }} MapSegment
 */

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Encode a signed integer as a source-map VLQ value.
 * @param {number} value
 * @returns {string}
 */
const encodeVlq = (value) => {
  let encoded = value < 0 ? (-value << 1) | 1 : value << 1;
  let result = '';
  do {
    let digit = encoded & 31;
    encoded >>>= 5;
    if (encoded > 0) digit |= 32;
    result += BASE64_CHARS[digit];
  } while (encoded > 0);
  return result;
};

/**
 * Build the `mappings` string of a v3 source map from ordered segments.
 * Mirrors the delta state kept by source-map-js's generator.
 * @param {MapSegment[]} segments
 * @param {number} generatedLineCount
 * @returns {string}
 */
export const encodeMappings = (segments, generatedLineCount) => {
  /** @type {Map<number, MapSegment[]>} */
  const byLine = new Map();
  for (const segment of segments) {
    const lineIndex = segment.generatedLine - 1;
    const bucket = byLine.get(lineIndex);
    if (bucket) bucket.push(segment);
    else byLine.set(lineIndex, [segment]);
  }

  let mappings = '';
  let previousSource = 0;
  let previousOriginalLine = 0; // 0-based
  let previousOriginalColumn = 0;

  for (let lineIndex = 0; lineIndex < generatedLineCount; lineIndex++) {
    if (lineIndex > 0) mappings += ';';
    const lineSegments = (byLine.get(lineIndex) ?? []).sort(
      (a, b) => a.generatedColumn - b.generatedColumn
    );
    let previousGeneratedColumn = 0;
    for (const segment of lineSegments) {
      if (mappings.length > 0 && !mappings.endsWith(';')) mappings += ',';
      mappings += encodeVlq(segment.generatedColumn - previousGeneratedColumn);
      previousGeneratedColumn = segment.generatedColumn;

      mappings += encodeVlq(segment.sourceIndex - previousSource);
      previousSource = segment.sourceIndex;

      const originalLine0 = segment.originalLine - 1;
      mappings += encodeVlq(originalLine0 - previousOriginalLine);
      previousOriginalLine = originalLine0;

      mappings += encodeVlq(segment.originalColumn - previousOriginalColumn);
      previousOriginalColumn = segment.originalColumn;
    }
  }
  return mappings;
};

/**
 * Index of the first UTF-16 offset of each line.
 * @param {string} text
 * @returns {number[]}
 */
const lineStartsOf = (text) => {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
};

/**
 * Convert a UTF-16 offset to a 1-based line and 0-based column.
 * @param {number[]} lineStarts
 * @param {number} offset
 * @returns {SourcePosition}
 */
const positionAt = (lineStarts, offset) => {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: offset - lineStarts[low] };
};

/**
 * Longest-common-subsequence alignment of two strings at character level.
 * Both documents are only a few kilobytes. Returns matched `[sourceOffset, generatedOffset]`
 * pairs in monotone order.
 * @param {string} source
 * @param {string} generated
 * @returns {[number, number][]}
 */
const alignCharacters = (source, generated) => {
  const n = source.length;
  const m = generated.length;
  const width = m + 1;
  const dp = new Uint16Array((n + 1) * width);
  for (let i = 1; i <= n; i++) {
    const sourceChar = source[i - 1];
    const row = i * width;
    const previousRow = (i - 1) * width;
    for (let j = 1; j <= m; j++) {
      if (sourceChar === generated[j - 1]) dp[row + j] = dp[previousRow + j - 1] + 1;
      else dp[row + j] = Math.max(dp[previousRow + j], dp[row + j - 1]);
    }
  }

  /** @type {[number, number][]} */
  const pairs = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (source[i - 1] === generated[j - 1]) {
      pairs.push([i - 1, j - 1]);
      i--;
      j--;
    } else if (dp[(i - 1) * width + j] >= dp[i * width + (j - 1)]) {
      i--;
    } else {
      j--;
    }
  }
  pairs.reverse();
  return pairs;
};

/**
 * Split the inline content of a heading into text and code-span fragments,
 * recording exact columns in the source line.
 * @param {string} content  heading content without the `##` markers and whitespace
 * @param {number} contentColumn  0-based column where `content` starts in its line
 * @param {number} line  1-based source line
 * @returns {HeadingFragment[]}
 */
const parseHeadingFragments = (content, contentColumn, line) => {
  /** @type {HeadingFragment[]} */
  const fragments = [];
  let textStart = 0;
  let index = 0;

  /**
   * @param {number} end
   */
  const pushText = (end) => {
    if (end > textStart) {
      fragments.push({
        kind: 'text',
        value: content.slice(textStart, end),
        line,
        column: contentColumn + textStart
      });
    }
  };

  while (index < content.length) {
    if (content[index] !== '`') {
      index++;
      continue;
    }
    const runStart = index;
    let runLength = 1;
    while (content[runStart + runLength] === '`') runLength++;

    let closeStart = -1;
    let cursor = runStart + runLength;
    while (cursor < content.length) {
      if (content[cursor] === '`') {
        let closeRun = 1;
        while (content[cursor + closeRun] === '`') closeRun++;
        if (closeRun === runLength) {
          closeStart = cursor;
          break;
        }
        cursor += closeRun;
      } else {
        cursor++;
      }
    }
    if (closeStart === -1) {
      index = runStart + runLength;
      continue;
    }

    pushText(runStart);
    let codeValue = content.slice(runStart + runLength, closeStart);
    let valueOffset = runStart + runLength;
    // CommonMark strips one surrounding space from padded code spans.
    if (codeValue.length > 1 && codeValue.startsWith(' ') && codeValue.endsWith(' ')) {
      codeValue = codeValue.slice(1, -1);
      valueOffset += 1;
    }
    fragments.push({
      kind: 'code',
      value: codeValue,
      line,
      column: contentColumn + valueOffset
    });
    textStart = closeStart + runLength;
    index = textStart;
  }
  pushText(content.length);
  return fragments;
};

/**
 * Scan an `.svx` source for the depth 2/3 headings that `remarkHeadings`
 * publishes in the page outline, with exact inline-fragment positions.
 * @param {string} source
 * @returns {SvxHeading[]}
 */
export const scanSvxHeadings = (source) => {
  const lines = source.split('\n');
  /** @type {Set<string>} */
  const ids = new Set();
  /** @type {SvxHeading[]} */
  const headings = [];

  lines.forEach((lineText, lineIndex) => {
    const match = /^(#{2,3})([ \t]+)(.*)$/.exec(lineText);
    if (!match) return;
    const depth = match[1].length;
    const content = match[3];
    const contentColumn = match[1].length + match[2].length; // 0-based
    const line = lineIndex + 1;
    const fragments = parseHeadingFragments(content, contentColumn, line);
    const title = fragments
      .map((fragment) => fragment.value)
      .join('')
      .trim();
    if (!title) return;

    const base = slug(title);
    let id = base;
    let suffix = 1;
    while (ids.has(id)) id = `${base}-${suffix++}`;
    ids.add(id);

    headings.push({ depth, id, title, line, fragments });
  });

  return headings;
};

/**
 * Find the value span of a JSON string literal that immediately follows a
 * `"key":` marker starting at `searchFrom`. Returns the 0-based column of the
 * first value character in its line plus the 1-based line.
 * @param {string} text
 * @param {string} key
 * @param {string} expectedValue
 * @param {number} searchFrom
 * @param {number[]} lineStarts
 * @returns {SourcePosition | null}
 */
const findJsonStringValue = (text, key, expectedValue, searchFrom, lineStarts) => {
  const marker = `"${key}":`;
  let from = searchFrom;
  for (;;) {
    const markerIndex = text.indexOf(marker, from);
    if (markerIndex === -1) return null;
    let quoteIndex = markerIndex + marker.length;
    while (quoteIndex < text.length && /\s/.test(text[quoteIndex])) quoteIndex++;
    if (text[quoteIndex] !== '"') {
      from = markerIndex + marker.length;
      continue;
    }
    // Decode the JSON string literal (handles escapes; our titles are plain).
    let cursor = quoteIndex + 1;
    let raw = '';
    let closed = false;
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === '\\') {
        raw += text.slice(cursor, cursor + 2);
        cursor += 2;
        continue;
      }
      if (char === '"') {
        closed = true;
        break;
      }
      raw += char;
      cursor++;
    }
    if (closed) {
      let decoded;
      try {
        decoded = JSON.parse(`"${raw}"`);
      } catch {
        decoded = raw;
      }
      if (decoded === expectedValue) {
        return positionAt(lineStarts, quoteIndex + 1); // first char inside the quotes
      }
    }
    from = quoteIndex + 1;
  }
};

/**
 * Locate a rendered heading in the mdsvex output and return the generated
 * offsets of each fragment's first character.
 * @param {string} generated
 * @param {SvxHeading} heading
 * @returns {Map<number, SourcePosition>}  keyed by fragment index in `heading.fragments`
 */
const locateRenderedHeadingFragments = (generated, heading) => {
  const tag = heading.depth === 3 ? 'h3' : 'h2';
  const openTag = `<${tag} id="${heading.id}">`;
  const openIndex = generated.indexOf(openTag);
  /** @type {Map<number, SourcePosition>} */
  const result = new Map();
  if (openIndex === -1) return result;
  const generatedStarts = lineStartsOf(generated);
  const innerStart = openIndex + openTag.length;
  const closeTag = `</${tag}>`;
  const closeIndex = generated.indexOf(closeTag, innerStart);
  const innerEnd = closeIndex === -1 ? generated.length : closeIndex;
  const inner = generated.slice(innerStart, innerEnd);

  let cursor = 0;
  heading.fragments.forEach((fragment, fragmentIndex) => {
    let valueOffset = -1;
    if (fragment.kind === 'code') {
      const wrapper = `<code>${fragment.value}</code>`;
      const at = inner.indexOf(wrapper, cursor);
      if (at !== -1) valueOffset = at + '<code>'.length;
    } else {
      const at = inner.indexOf(fragment.value, cursor);
      if (at !== -1) valueOffset = at;
    }
    if (valueOffset !== -1) {
      result.set(fragmentIndex, positionAt(generatedStarts, innerStart + valueOffset));
      cursor = valueOffset + fragment.value.length;
    } else {
      // Fallback: locate the value anywhere in the heading inner HTML.
      const at = inner.indexOf(fragment.value);
      if (at !== -1) {
        result.set(fragmentIndex, positionAt(generatedStarts, innerStart + at));
      }
    }
  });
  return result;
};

/**
 * Extract quoted attribute values from a matched component tag, reporting
 * each value's first-character offset relative to the start of the tag text.
 * @param {string} tagText  full matched tag, e.g. `<Aside type="caution">`
 * @returns {{ value: string, offsetInTag: number }[]}
 */
const extractTagAttributeValues = (tagText) => {
  /** @type {{ value: string, offsetInTag: number }[]} */
  const result = [];
  const attributePattern = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = attributePattern.exec(tagText)) !== null) {
    const value = match[2] ?? match[3] ?? '';
    const quoted = match[0];
    const valueStartInAttribute = quoted.indexOf(value);
    result.push({ value, offsetInTag: match.index + valueStartInAttribute });
  }
  return result;
};

/**
 * Collect attribute values of verbatim component tags in an `.svx` source
 * (e.g. the `caution` value of `<Aside type="caution">`) with the exact
 * source position of each value's first character.
 * @param {string} source
 * @returns {{ value: string, line: number, column: number }[]}
 */
export const scanSvxAttributeValues = (source) => {
  const sourceStarts = lineStartsOf(source);
  /** @type {{ value: string, line: number, column: number }[]} */
  const result = [];
  const tagPattern = /<([A-Z][A-Za-z0-9_.-]*)(\s[^>]*?)?\/?>/g;
  let tagMatch;
  while ((tagMatch = tagPattern.exec(source)) !== null) {
    for (const attribute of extractTagAttributeValues(tagMatch[0])) {
      const position = positionAt(sourceStarts, tagMatch.index + attribute.offsetInTag);
      result.push({ value: attribute.value, line: position.line, column: position.column });
    }
  }
  return result;
};

/**
 * Anchor verbatim component tags and their attribute values (e.g.
 * `<Aside type="caution">`) from the source into the mdsvex output.
 * @param {string} source
 * @param {string} generated
 * @param {Map<string, SourcePosition>} anchors  keyed by `${generatedLine}:${generatedColumn}`
 */
const addVerbatimTagAnchors = (source, generated, anchors) => {
  const sourceStarts = lineStartsOf(source);
  const generatedStarts = lineStartsOf(generated);
  const tagPattern = /<([A-Z][A-Za-z0-9_.-]*)(\s[^>]*?)?\/?>/g;
  let match;
  while ((match = tagPattern.exec(source)) !== null) {
    const tagText = match[0];
    const tagInGenerated = generated.indexOf(tagText);
    if (tagInGenerated === -1) continue;

    for (const attribute of extractTagAttributeValues(tagText)) {
      const sourcePosition = positionAt(sourceStarts, match.index + attribute.offsetInTag);
      const generatedPosition = positionAt(generatedStarts, tagInGenerated + attribute.offsetInTag);
      anchors.set(`${generatedPosition.line}:${generatedPosition.column}`, sourcePosition);
    }
  }
};

/**
 * Build the source map that links mdsvex-generated Svelte code back to the
 * original `.svx` document.
 * @param {{ source: string, generated: string, filename: string, headings?: SvxHeading[] }} options
 * @returns {{ version: 3, sources: string[], sourcesContent: string[], mappings: string, file?: string }}
 */
export const buildSvxSourceMap = ({ source, generated, filename, headings }) => {
  const headingAnchors = headings ?? scanSvxHeadings(source);
  const sourceStarts = lineStartsOf(source);
  const generatedStarts = lineStartsOf(generated);

  /** @type {Map<string, SourcePosition>}  semantic anchors win over LCS alignment */
  const anchors = new Map();
  /**
   * @param {SourcePosition} generatedPosition
   * @param {SourcePosition} originalPosition
   */
  const anchor = (generatedPosition, originalPosition) => {
    anchors.set(`${generatedPosition.line}:${generatedPosition.column}`, originalPosition);
  };

  // 1) Heading anchors: TOC/front-matter title copies + rendered heading copies.
  for (const heading of headingAnchors) {
    // 1a) The serialized metadata object (`export const metadata = {...}`) that
    //     feeds the layout's `headings` prop and therefore the page TOC.
    const idValuePosition = findJsonStringValue(generated, 'id', heading.id, 0, generatedStarts);
    if (idValuePosition) {
      // Search the title after this id occurrence within the same metadata line.
      const idOffset = generatedStarts[idValuePosition.line - 1] + idValuePosition.column;
      const titlePosition = findJsonStringValue(
        generated,
        'title',
        heading.title,
        idOffset,
        generatedStarts
      );
      if (titlePosition) {
        const titleValueOffset = generatedStarts[titlePosition.line - 1] + titlePosition.column;
        let fragmentCursor = 0;
        for (const fragment of heading.fragments) {
          const generatedFragmentPosition = positionAt(
            generatedStarts,
            titleValueOffset + fragmentCursor
          );
          anchor(generatedFragmentPosition, { line: fragment.line, column: fragment.column });
          fragmentCursor += fragment.value.length;
        }
      }
    }

    // 1b) The rendered `<h2>/<h3>` in the component markup (body heading).
    const rendered = locateRenderedHeadingFragments(generated, heading);
    for (const [fragmentIndex, generatedPosition] of rendered) {
      const fragment = heading.fragments[fragmentIndex];
      if (fragment) anchor(generatedPosition, { line: fragment.line, column: fragment.column });
    }
  }

  // 2) Verbatim component attribute values (e.g. Aside `type="caution"`).
  addVerbatimTagAnchors(source, generated, anchors);

  // 3) Dense character alignment for everything else; semantic anchors override.
  /** @type {MapSegment[]} */
  const segments = [];
  const seen = new Set();
  /**
   * @param {SourcePosition} generatedPosition
   * @param {SourcePosition} originalPosition
   */
  const pushSegment = (generatedPosition, originalPosition) => {
    const key = `${generatedPosition.line}:${generatedPosition.column}`;
    if (seen.has(key)) return;
    seen.add(key);
    segments.push({
      generatedLine: generatedPosition.line,
      generatedColumn: generatedPosition.column,
      sourceIndex: 0,
      originalLine: originalPosition.line,
      originalColumn: originalPosition.column
    });
  };

  for (const [sourceOffset, generatedOffset] of alignCharacters(source, generated)) {
    const key = (() => {
      const gp = positionAt(generatedStarts, generatedOffset);
      return `${gp.line}:${gp.column}`;
    })();
    if (anchors.has(key)) continue; // semantic anchor supplies the exact mapping
    pushSegment(
      positionAt(generatedStarts, generatedOffset),
      positionAt(sourceStarts, sourceOffset)
    );
  }

  for (const [key, originalPosition] of anchors) {
    const [lineText, columnText] = key.split(':');
    pushSegment({ line: Number(lineText), column: Number(columnText) }, originalPosition);
  }

  segments.sort(
    (a, b) => a.generatedLine - b.generatedLine || a.generatedColumn - b.generatedColumn
  );
  const generatedLineCount = generated.split('\n').length;

  return {
    version: 3,
    sources: [filename],
    sourcesContent: [source],
    mappings: encodeMappings(segments, generatedLineCount)
  };
};
