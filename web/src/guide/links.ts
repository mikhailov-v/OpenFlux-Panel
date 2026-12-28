/**
 * Pages of the guide and links between them. The panel shows two folders of the documentation:
 *
 *   docs/guide/NAME.md → /guide/NAME             the guide itself, README.md is its contents
 *   docs/NAME.md       → /guide/reference/NAME   installation and recovery, listed in REFERENCE_PAGES
 *
 * Other files of docs are for developers and are not shown. tools/guide.mjs checks the links with
 * the same functions, so this file has no imports.
 */
const REFERENCE = 'reference/';
/** render.ts bundles the same files. */
export const REFERENCE_PAGES = ['install', 'recovery'];

/** The Markdown file of a page, from the root of the repository. */
export const pageFile = (page: string) =>
  page.startsWith(REFERENCE) ? `docs/${page.slice(REFERENCE.length)}.md` : `docs/guide/${page}.md`;

/** The page a Markdown file is shown as; null for a file the panel does not show. */
export function filePage(file: string): string | null {
  const [, guide, name = ''] = /^docs\/(guide\/)?([a-z0-9-]+|README)\.md$/.exec(file) ?? [];
  if (guide) return name;
  return REFERENCE_PAGES.includes(name) ? REFERENCE + name : null;
}

/** The file a relative link of a page points to, from the root of the repository. */
export const linkedFile = (page: string, path: string) =>
  decodeURIComponent(new URL(path, 'file:///' + pageFile(page)).pathname.slice(1));

export const isExternal = (href: string) => /^[a-z]+:/i.test(href);

/** The `id` GitHub gives a heading, so that links between pages work in both places. */
export function headingId(text: string) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** Where a link of a page leads in the panel; null when the panel does not have that file. */
export function guideHref(page: string, href: string): string | null {
  if (isExternal(href) || href.startsWith('#')) return href;
  const [path = '', hash] = href.split('#');
  const target = filePage(linkedFile(page, path));
  if (!target) return null;
  return (target === 'README' ? '/guide' : '/guide/' + target) + (hash ? '#' + hash : '');
}
