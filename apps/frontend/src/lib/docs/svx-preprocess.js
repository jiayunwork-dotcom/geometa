/**
 * Svelte preprocessor group that runs mdsvex for `.svx` documents and
 * attaches an accurate source map back to the original document.
 *
 * mdsvex itself returns `map: ''`, which leaves the Svelte/Vite source-map
 * chain pointing at mdsvex's intermediate component code instead of the
 * `.svx` source. {@link buildSvxSourceMap} reconstructs the missing map.
 */

import { mdsvex } from 'mdsvex';
import { fileURLToPath } from 'node:url';
import { remarkHeadings } from './remark-headings.js';
import { buildSvxSourceMap, scanSvxHeadings } from './svx-source-map.js';

const markdownLayout = fileURLToPath(
  new URL('../components/docs/MarkdownLayout.svelte', import.meta.url)
);

/**
 * Create the mdsvex preprocessor with source-map reconstruction.
 * @returns {import('svelte/compiler').PreprocessorGroup}
 */
export const createDocsMdsvexPreprocessor = () => {
  // The local remark plugin carries precise JSDoc node types that are narrower
  // than unified's `Plugin` signature; the runtime contract is identical to
  // the one used by svelte.config.js.
  const mdsvexPreprocessor = mdsvex(
    /** @type {any} */ ({
      extensions: ['.svx'],
      layout: markdownLayout,
      layoutPropForwarding: 'runes',
      remarkPlugins: [remarkHeadings]
    })
  );

  return {
    name: 'geometa-mdsvex-with-svx-sourcemaps',
    async markup({ content, filename }) {
      const result = await mdsvexPreprocessor.markup({ content, filename });
      if (!result || !filename?.endsWith('.svx')) return result;

      const headings = scanSvxHeadings(content);
      const map = buildSvxSourceMap({
        source: content,
        generated: result.code,
        filename,
        headings
      });
      return { code: result.code, data: result.data, map };
    }
  };
};
