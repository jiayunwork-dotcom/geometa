#!/usr/bin/env node
/**
 * Remove source maps from the published adapter output after `vite build`.
 *
 * Source maps are generated (hidden) so the Sentry Vite plugin can upload
 * them for symbolication. When Sentry upload is configured the plugin also
 * deletes them after a successful upload; this step is the deterministic
 * guarantee for builds without upload credentials (and a safety net after
 * configured uploads). The published `build/client` and `build/prerendered`
 * directories must never contain standalone `.map` files, and delivered
 * scripts/styles/pages must not reference mapping URLs.
 */

import { readdirSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDirectory = fileURLToPath(new URL('.', import.meta.url));
export const defaultBuildDirectory = join(scriptDirectory, '..', 'build');

/**
 * Recursively list files under `directory` matching `predicate`.
 * @param {string} directory
 * @param {(filePath: string) => boolean} predicate
 * @returns {string[]}
 */
export const findFiles = (directory, predicate) => {
  /** @type {string[]} */
  const matches = [];
  /**
   * @param {string} current
   */
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile() && predicate(fullPath)) matches.push(fullPath);
    }
  };
  walk(directory);
  return matches;
};

const mapFilePattern = /\.map(?:\.(?:gz|br))?$/i;
const assetPattern = /\.(?:js|mjs|css|html|htm)$/i;

/**
 * Remove `sourceMappingURL`/`sourceMapURL` directives from delivered web
 * assets. Maps are generated as `hidden`, so these are normally absent; the
 * strip keeps published assets free of mapping addresses regardless of the
 * source-map setting.
 * @param {string[]} files
 * @returns {{ file: string, replacements: number }[]}
 */
export const stripMappingDirectives = (files) => {
  /** @type {{ file: string, replacements: number }[]} */
  const changed = [];
  // Line comments: //# sourceMappingURL=...  and legacy //@ ...
  const lineDirective = /[ \t]*\/\/[#@]\s*sourceMappingURL=[^\r\n]*/g;
  // Block comments: /*# sourceMappingURL=... */ and legacy /*@ ... */
  const blockDirective = /\/\*[#@]\s*sourceMappingURL=[^*]*\*\/[ \t]*/g;

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    let replacements = 0;
    const updated = source
      .replace(lineDirective, () => {
        replacements++;
        return '';
      })
      .replace(blockDirective, () => {
        replacements++;
        return '';
      });
    if (replacements > 0) {
      writeFileSync(file, updated);
      changed.push({ file, replacements });
    }
  }
  return changed;
};

/**
 * Clean the adapter build output.
 * @param {string} buildDirectory
 * @returns {{ removedMaps: string[], stripped: { file: string, replacements: number }[] }}
 */
export const cleanPublishOutput = (buildDirectory) => {
  const mapFiles = findFiles(buildDirectory, (filePath) => mapFilePattern.test(filePath));
  for (const mapFile of mapFiles) rmSync(mapFile, { force: true });

  const assets = findFiles(buildDirectory, (filePath) => assetPattern.test(filePath));
  const stripped = stripMappingDirectives(assets);

  return { removedMaps: mapFiles, stripped };
};

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const buildDirectory = process.argv[2]
    ? join(process.cwd(), process.argv[2])
    : defaultBuildDirectory;

  if (!existsDirectory(buildDirectory)) {
    console.warn(`[clean-publish-maps] build directory not found: ${buildDirectory}`);
    process.exit(0);
  }

  const { removedMaps, stripped } = cleanPublishOutput(buildDirectory);
  const relativePath = (file) => relative(process.cwd(), file).split(sep).join('/');
  console.log(`[clean-publish-maps] removed ${removedMaps.length} source map file(s)`);
  for (const file of removedMaps.slice(0, 20)) console.log(`  - ${relativePath(file)}`);
  if (removedMaps.length > 20) console.log(`  … and ${removedMaps.length - 20} more`);
  if (stripped.length > 0) {
    console.log(
      `[clean-publish-maps] stripped mapping directives from ${stripped.length} asset(s)`
    );
    for (const entry of stripped)
      console.log(`  - ${relativePath(entry.file)} (${entry.replacements})`);
  }
}

/**
 * @param {string} directory
 * @returns {boolean}
 */
function existsDirectory(directory) {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}
