// The user guide (docs/guide): writes the screenshot tags into its Markdown and checks that the
// pictures match the current interface.
//
//   node tools/guide.mjs          after `playwright` has taken the screenshots (`npm run guide`)
//   node tools/guide.mjs --check  in CI (`npm run guide:check`): fails when the guide is out of date
//
// The text refers to a screenshot by name:
//
//   <!-- screenshot: nodes | Список нод -->
//   ...tags written by this script...
//   <!-- /screenshot -->
//
// GitHub shows the tags: the computer and the phone picture side by side. The panel reads only the
// comment and shows the picture for the reader's screen (web/src/guide/render.ts).
//
// docs/guide/images/ui.sha256 is the hash of the interface sources the pictures were taken from.
// Any change to them (a page, a label, a style, the scenario itself) makes --check fail until the
// screenshots are taken again.
//
// The panel shows docs/guide and, as the reference, docs. Links between these pages open in the
// panel, so --check also fails on a link to a missing page or heading, on a link to the
// documentation on GitHub, and on a page the table of contents does not list.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Marked } from 'marked';
import { filePage, headingId, isExternal, linkedFile, pageFile } from '../web/src/guide/links.ts';

const GUIDE = 'docs/guide';
const IMAGES = join(GUIDE, 'images');
const DEVICES = ['desktop', 'mobile'];
const HASH_FILE = join(IMAGES, 'ui.sha256');
/** What the pictures show: the interface, its styles and the scenario that takes them. */
const UI_SOURCES = ['web/src', 'web/index.html', 'web/screenshots', 'shared/node-list.ts', 'shared/job-labels.ts'];
const BLOCK = /<!-- screenshot: ([a-z0-9-]+) \| ([^>]*?) -->\n[\s\S]*?<!-- \/screenshot -->/g;
const OPEN = /<!-- screenshot: ([a-z0-9-]+) \| ([^>]*?) -->/g;

const check = process.argv.includes('--check');
const problems = [];

function files(path) {
  if (!existsSync(path)) return [];
  if (statSync(path).isFile()) return [path];
  return readdirSync(path)
    .sort()
    .flatMap((name) => files(join(path, name)));
}
function uiHash() {
  const hash = createHash('sha256');
  for (const file of UI_SOURCES.flatMap(files)) {
    // Line endings of a checkout on Windows do not change the interface.
    hash.update(file + '\0' + readFileSync(file, 'utf8').replace(/\r\n/g, '\n') + '\0');
  }
  return hash.digest('hex');
}
/** Width and height of a PNG, from its header. */
function size(path) {
  const data = readFileSync(path);
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}
const image = (device, name) => join(IMAGES, device, name + '.png');

/** The tags GitHub shows for a screenshot: both pictures at the same height, in one row. */
function tags(name, caption) {
  const present = DEVICES.filter((device) => existsSync(image(device, name)));
  if (!present.length) {
    problems.push(`нет картинки «${name}»: добавьте её в web/screenshots/guide.spec.ts`);
    return '';
  }
  const ratio = (device) => {
    const { width, height } = size(image(device, name));
    return width / height;
  };
  const total = present.reduce((sum, device) => sum + ratio(device), 0);
  const label = { desktop: 'компьютер', mobile: 'телефон' };
  const imgs = present.map((device) => {
    // A phone picture alone would fill the whole page width: keep it phone-sized.
    const width = present.length === 1 && device === 'mobile' ? '320' : `${Math.floor((96 * ratio(device)) / total)}%`;
    return `  <img src="images/${device}/${name}.png" alt="${caption} (${label[device]})" width="${width}">`;
  });
  return `<p>\n${imgs.join('\n')}\n</p>\n`;
}

const pages = readdirSync(GUIDE)
  .filter((name) => name.endsWith('.md'))
  .sort();
const used = new Set();
for (const page of pages) {
  const path = join(GUIDE, page);
  const text = readFileSync(path, 'utf8');
  for (const [, name] of text.matchAll(OPEN)) used.add(name);
  const opened = [...text.matchAll(OPEN)].length,
    closed = [...text.matchAll(BLOCK)].length;
  if (opened !== closed)
    problems.push(`${path}: у каждого <!-- screenshot: … --> должен быть свой <!-- /screenshot -->`);
  const next = text.replace(
    BLOCK,
    (_, name, caption) => `<!-- screenshot: ${name} | ${caption} -->\n${tags(name, caption)}<!-- /screenshot -->`,
  );
  if (next === text) continue;
  if (check) problems.push(`${path}: теги картинок устарели`);
  else writeFileSync(path, next);
}

/** Documents of docs that the panel does not show (web/src/guide/render.ts leaves them out too). */
const NOT_REFERENCE = ['docs/development.md'];
const PROJECT_DOCS = /^https?:\/\/(github\.com|raw\.githubusercontent\.com)\/mikhailov-v\/OpenFlux-Panel\/.*\bdocs\//i;
const shown = new Map();
for (const file of [
  ...pages.map((name) => `${GUIDE}/${name}`),
  ...readdirSync('docs')
    .filter((name) => name.endsWith('.md'))
    .map((name) => `docs/${name}`)
    .filter((file) => !NOT_REFERENCE.includes(file)),
]) {
  const page = filePage(file);
  if (!page) {
    problems.push(`${file}: имя страницы — строчные латинские буквы, цифры и дефис`);
    continue;
  }
  const contents = { headings: new Set(), links: [], images: [] };
  const marked = new Marked();
  marked.walkTokens(marked.lexer(readFileSync(file, 'utf8')), (token) => {
    if (token.type === 'heading') contents.headings.add(headingId(token.text));
    else if (token.type === 'link') contents.links.push(token.href);
    else if (token.type === 'image') contents.images.push(token.href);
    else if (token.type === 'html') {
      for (const [, src] of token.text.matchAll(/<img [^>]*?src="([^"]+)"/g)) contents.images.push(src);
      for (const [, href] of token.text.matchAll(/<a [^>]*?href="([^"]+)"/g)) contents.links.push(href);
    }
  });
  shown.set(page, contents);
}
const listed = new Set(['README']);
for (const [page, { links, images }] of shown) {
  const file = pageFile(page);
  for (const href of links) {
    if (isExternal(href)) {
      if (PROJECT_DOCS.test(href)) problems.push(`${file}: ссылка на документацию в GitHub вместо файла: ${href}`);
      continue;
    }
    const [path, hash] = href.split('#');
    const target = path ? filePage(linkedFile(page, path)) : page;
    if (!target || !shown.has(target)) problems.push(`${file}: в справке панели нет страницы ${href}`);
    else if (hash && !shown.get(target).headings.has(decodeURIComponent(hash)))
      problems.push(`${file}: на странице нет заголовка ${href}`);
    else if (page === 'README') listed.add(target);
  }
  for (const src of images) {
    const path = linkedFile(page, src);
    if (isExternal(src) || !path.startsWith(IMAGES + '/') || !existsSync(path))
      problems.push(`${file}: нет картинки ${src} (они лежат в ${IMAGES})`);
    else used.add(path.replace(/^.*\/|\.png$/g, ''));
  }
}
for (const page of shown.keys())
  if (!listed.has(page)) problems.push(`${pageFile(page)}: страницы нет в оглавлении ${GUIDE}/README.md`);

const unused = DEVICES.flatMap((device) => files(join(IMAGES, device))).filter(
  (file) => !used.has(file.replace(/^.*\/|\.png$/g, '')),
);
for (const file of unused) {
  if (check) problems.push(`${file}: картинку не использует ни одна страница справки`);
  else unlinkSync(file);
}

const hash = uiHash();
if (check) {
  const saved = existsSync(HASH_FILE) ? readFileSync(HASH_FILE, 'utf8').trim() : '';
  if (saved !== hash)
    problems.push('интерфейс изменился после последней съёмки справки (' + UI_SOURCES.join(', ') + ')');
} else writeFileSync(HASH_FILE, hash + '\n');

if (problems.length) {
  console.error('Справку нужно исправить:');
  for (const problem of problems) console.error('  - ' + problem);
  console.error('Ссылки и оглавление исправьте в тексте, картинки и теги обновит npm run guide.');
  process.exit(1);
}
console.log(
  check
    ? 'Справка соответствует интерфейсу.'
    : `Справка обновлена: ${pages.length} страниц, ${used.size} снимков${unused.length ? `, удалено лишних файлов: ${unused.length}` : ''}.`,
);
