/**
 * The user guide inside the panel. Its pages are the Markdown files of docs/guide, the same ones
 * GitHub shows; the build bundles them with their screenshots, so the guide works without internet.
 *
 * A screenshot block of a page (see tools/guide.mjs) holds tags for GitHub: both pictures side by
 * side. Here only its comment counts, and the reader gets the picture for their screen.
 */
import { Marked, type Tokens } from 'marked';

const sources = import.meta.glob<string>('../../../docs/guide/*.md', { query: '?raw', import: 'default' });
const images = import.meta.glob<string>('../../../docs/guide/images/*/*.png', {
  query: '?url',
  import: 'default',
  eager: true,
});
const source = (page: string) => sources[`../../../docs/guide/${page}.md`];
const image = (device: string, name: string) => images[`../../../docs/guide/images/${device}/${name}.png`];

/** The other documentation is not bundled: it opens on GitHub. */
const REPOSITORY_DOCS = 'https://github.com/mikhailov-v/OpenFlux-admin-panel/blob/main/docs/';
/** Screens narrower than this get the phone picture (Vuetify's `xs`). */
const PHONE = '(max-width: 599px)';

/** The `id` GitHub gives a heading, so that links between pages work in both places. */
export function headingId(text: string) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

const escape = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Where a link of a guide page leads in the panel. */
export function guideHref(href: string): { href: string; external: boolean } {
  if (/^[a-z]+:/i.test(href)) return { href, external: true };
  if (href.startsWith('#')) return { href, external: false };
  const [path = '', hash] = href.split('#');
  const anchor = hash ? '#' + hash : '';
  if (path.startsWith('../')) return { href: REPOSITORY_DOCS + path.slice(3) + anchor, external: true };
  const page = path.replace(/^\.\//, '').replace(/\.md$/, '');
  return { href: (page === 'README' ? '/guide' : '/guide/' + page) + anchor, external: false };
}

function screenshot(name: string, caption: string) {
  const desktop = image('desktop', name),
    mobile = image('mobile', name);
  const alt = escape(caption);
  const main = desktop ?? mobile;
  if (!main) return '';
  const phone = desktop && mobile ? `<source media="${PHONE}" srcset="${mobile}">` : '';
  return (
    `<figure class="guide-shot${desktop ? '' : ' guide-shot-phone'}">` +
    `<picture>${phone}<img src="${main}" alt="${alt}"></picture>` +
    `<figcaption>${alt}</figcaption></figure>\n`
  );
}

const marked = new Marked({
  renderer: {
    heading({ tokens, depth, text }: Tokens.Heading) {
      return `<h${depth} id="${headingId(text)}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
    },
    link({ href, tokens }: Tokens.Link) {
      const target = guideHref(href);
      const outside = target.external ? ' target="_blank" rel="noopener noreferrer"' : '';
      return `<a href="${escape(target.href)}"${outside}>${this.parser.parseInline(tokens)}</a>`;
    },
  },
});

export interface GuidePage {
  title: string;
  html: string;
}

/** A page of the guide by its file name without `.md`; null when there is no such page. */
export async function loadGuidePage(page: string): Promise<GuidePage | null> {
  const load = source(page);
  if (!load) return null;
  const text = (await load()).replace(
    /<!-- screenshot: ([a-z0-9-]+) \| ([^>]*?) -->\n[\s\S]*?<!-- \/screenshot -->/g,
    (_, name: string, caption: string) => screenshot(name, caption),
  );
  const title = /^# (.+)$/m.exec(text)?.[1] ?? 'Справка';
  return { title, html: await marked.parse(text) };
}

/** Pages in the order of the table of contents (docs/guide/README.md). */
export async function guideOrder(): Promise<string[]> {
  const index = await source('README')!();
  return [...index.matchAll(/\]\(([a-z0-9-]+)\.md\)/g)].map((m) => m[1]!);
}
