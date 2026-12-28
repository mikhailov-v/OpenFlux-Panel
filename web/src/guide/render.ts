/**
 * The user guide inside the panel. Its pages are the Markdown files of docs/guide and the reference
 * in docs, the same ones GitHub shows; the build bundles them with their screenshots, so the guide
 * works without internet and describes the installed version.
 *
 * A screenshot block of a page (see tools/guide.mjs) holds tags for GitHub: both pictures side by
 * side. Here only its comment counts, and the reader gets the picture for their screen.
 */
import { Marked, type Tokens } from 'marked';
import { filePage, guideHref, headingId, isExternal, linkedFile, pageFile } from './links';

// development.md is for those who change the panel (tools/guide.mjs leaves it out too).
const sources = import.meta.glob<string>(
  ['../../../docs/guide/*.md', '../../../docs/*.md', '!../../../docs/development.md'],
  { query: '?raw', import: 'default' },
);
const images = import.meta.glob<string>('../../../docs/guide/images/*/*.png', {
  query: '?url',
  import: 'default',
  eager: true,
});
const source = (page: string) => sources['../../../' + pageFile(page)];
const image = (device: string, name: string) => images[`../../../docs/guide/images/${device}/${name}.png`];

/** Screens narrower than this get the phone picture (Vuetify's `xs`). */
const PHONE = '(max-width: 599px)';

const escape = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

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

const markdown = (page: string) =>
  new Marked({
    renderer: {
      heading({ tokens, depth, text }: Tokens.Heading) {
        return `<h${depth} id="${headingId(text)}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
      link({ href, tokens }: Tokens.Link) {
        const target = guideHref(page, href),
          text = this.parser.parseInline(tokens);
        // Only a file outside the guide, which tools/guide.mjs reports before a release.
        if (target === null) return text;
        const outside = isExternal(target) ? ' target="_blank" rel="noopener noreferrer"' : '';
        return `<a href="${escape(target)}"${outside}>${text}</a>`;
      },
      // Pictures of the reference are plain tags with a path in docs; screenshot() has set the others.
      html({ text }: Tokens.HTML | Tokens.Tag) {
        return text.replace(
          /(<img [^>]*?src=")([^"]+)"/g,
          (_, tag: string, src: string) => `${tag}${escape(images['../../../' + linkedFile(page, src)] ?? src)}"`,
        );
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
  return { title, html: await markdown(page).parse(text) };
}

/** Pages in the order of the table of contents (docs/guide/README.md). */
export async function guideOrder(): Promise<string[]> {
  const index = await source('README')!();
  return [...index.matchAll(/\]\(([a-z0-9./-]+\.md)\)/g)]
    .map((m) => filePage(linkedFile('README', m[1]!)))
    .filter((page) => page !== null);
}
