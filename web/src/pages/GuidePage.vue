<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { guideOrder, loadGuidePage, type GuidePage } from '../guide/render';

const route = useRoute(),
  router = useRouter();
const name = computed(() => (typeof route.params.page === 'string' && route.params.page) || 'README');
const page = ref<GuidePage | null>(null),
  order = ref<string[]>([]),
  titles = ref<Record<string, string>>({}),
  missing = ref(false),
  content = ref<HTMLElement | null>(null);

const position = computed(() => order.value.indexOf(name.value));
const previous = computed(() => (position.value > 0 ? order.value[position.value - 1] : undefined));
const next = computed(() =>
  position.value >= 0 && position.value < order.value.length - 1 ? order.value[position.value + 1] : undefined,
);

/** Scrolls to the heading the address names, once the pictures above it have their height. */
async function showHash() {
  await nextTick();
  const target = route.hash && document.getElementById(decodeURIComponent(route.hash.slice(1)));
  if (!target || !content.value) return;
  await Promise.all([...content.value.querySelectorAll('img')].map((img) => img.decode().catch(() => undefined)));
  target.scrollIntoView({ block: 'start' });
}

onMounted(async () => {
  const [loaded, pages] = await Promise.all([loadGuidePage(name.value), guideOrder()]);
  page.value = loaded;
  missing.value = !loaded;
  order.value = pages;
  if (loaded) document.title = loaded.title + ' — OpenFlux Panel';
  // Titles of the neighbouring pages for the links at the bottom.
  for (const neighbour of [previous.value, next.value].filter((p) => p !== undefined)) {
    const other = await loadGuidePage(neighbour);
    if (other) titles.value[neighbour] = other.title;
  }
  await showHash();
});
watch(() => route.hash, showHash);

/** Links between guide pages stay in the panel without reloading it. */
function follow(event: MouseEvent) {
  const link = (event.target as HTMLElement).closest('a');
  const href = link?.getAttribute('href');
  if (!link || !href || link.target || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (!href.startsWith('/') && !href.startsWith('#')) return;
  event.preventDefault();
  void router.push(href.startsWith('#') ? { hash: href } : href);
}
</script>
<template>
  <article class="guide" aria-label="Справка">
    <v-btn v-if="name !== 'README'" to="/guide" variant="text" class="mb-4">Оглавление справки</v-btn>
    <v-card v-if="missing" class="pa-5"
      ><h2 class="section-title mb-3">Страница справки не найдена</h2>
      <p>Откройте оглавление справки.</p></v-card
    >
    <v-card v-else-if="page" class="guide-card pa-5 pa-sm-8">
      <!-- The guide is Markdown of this repository, bundled at build time: it is not user input. -->
      <!-- eslint-disable-next-line vue/no-v-html -->
      <div ref="content" class="guide-content" @click="follow" v-html="page.html" />
    </v-card>
    <p v-else role="status">Загружаем справку…</p>
    <nav v-if="page && name !== 'README'" class="guide-pages mt-4" aria-label="Соседние страницы справки">
      <v-btn v-if="previous" :to="'/guide/' + previous" variant="tonal" prepend-icon="$prev">{{
        titles[previous] ?? 'Назад'
      }}</v-btn>
      <v-spacer />
      <v-btn v-if="next" :to="'/guide/' + next" variant="tonal" append-icon="$next">{{
        titles[next] ?? 'Дальше'
      }}</v-btn>
    </nav>
  </article>
</template>
<style scoped>
.guide {
  max-width: 980px;
}
.guide-pages {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.guide-content {
  line-height: 1.6;
  overflow-wrap: break-word;
  hyphens: auto;
}
.guide-content :deep(h1) {
  font-size: 1.6rem;
  line-height: 1.25;
  margin: 0 0 1rem;
}
.guide-content :deep(h2) {
  font-size: 1.25rem;
  margin: 2rem 0 0.75rem;
}
.guide-content :deep(h3) {
  font-size: 1.05rem;
  margin: 1.5rem 0 0.5rem;
}
.guide-content :deep(:is(h1, h2, h3)) {
  /* The app bar covers the top of the page. */
  scroll-margin-top: 80px;
}
.guide-content :deep(p),
.guide-content :deep(ul),
.guide-content :deep(ol) {
  margin: 0 0 0.9rem;
}
.guide-content :deep(:is(ul, ol)) {
  padding-left: 1.5rem;
}
.guide-content :deep(li) {
  margin: 0.2rem 0;
}
.guide-content :deep(a) {
  color: var(--panel-accent);
}
.guide-content :deep(code) {
  padding: 0.1em 0.35em;
  border-radius: 4px;
  background: var(--panel-raised);
  font-size: 0.9em;
}
.guide-content :deep(pre) {
  margin: 0 0 1.2rem;
  padding: 12px 16px;
  overflow-x: auto;
  border: 1px solid var(--panel-border);
  border-radius: 10px;
  background: var(--panel-raised);
  hyphens: none;
}
.guide-content :deep(pre code) {
  padding: 0;
  background: none;
}
.guide-content :deep(p > img) {
  max-width: 100%;
  height: auto;
}
.guide-content :deep(table) {
  display: block;
  max-width: 100%;
  overflow-x: auto;
  border-collapse: collapse;
  margin: 0 0 1.2rem;
}
.guide-content :deep(:is(th, td)) {
  padding: 8px 12px;
  border: 1px solid var(--panel-border);
  vertical-align: top;
  text-align: left;
  min-width: 120px;
}
.guide-content :deep(th) {
  background: var(--panel-raised);
}
.guide-content :deep(.guide-shot) {
  margin: 1rem 0 1.5rem;
}
.guide-content :deep(.guide-shot img) {
  display: block;
  max-width: 100%;
  height: auto;
  border: 1px solid var(--panel-border-strong);
  border-radius: 10px;
}
.guide-content :deep(.guide-shot-phone img) {
  max-width: min(100%, 360px);
}
.guide-content :deep(figcaption) {
  margin-top: 0.4rem;
  color: var(--panel-muted);
  font-size: 0.875rem;
}
@media (max-width: 599px) {
  .guide-content :deep(:is(th, td)) {
    padding: 6px 8px;
    min-width: 96px;
  }
  /* Phone pictures are taken at twice the pixel density: show them at the phone's width. */
  .guide-content :deep(.guide-shot img) {
    max-width: min(100%, 390px);
  }
}
</style>
