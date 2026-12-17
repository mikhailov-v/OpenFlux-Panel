import { computed, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { listParams, parseListQuery, type ListKind, type ListQuery } from '../../../shared/panel-lists';

export interface TableOptions {
  page: number;
  itemsPerPage: number;
  sortBy: { key: string; order?: boolean | 'asc' | 'desc' }[];
}
export function useListQuery(kind: ListKind) {
  const route = useRoute(),
    router = useRouter();
  const query = computed(() => parseListQuery(kind, route.query));
  const search = ref(query.value.q);
  let timer: ReturnType<typeof setTimeout> | undefined;
  watch(
    () => route.fullPath,
    () => {
      clearTimeout(timer);
      search.value = query.value.q;
    },
  );
  onUnmounted(() => clearTimeout(timer));
  function update(patch: Partial<ListQuery>) {
    const next = { ...query.value, ...patch };
    if (Object.entries(next).every(([key, v]) => v === query.value[key as keyof ListQuery])) return;
    void router.push({ path: route.path, query: listParams(next) });
  }
  function find(value: string | null) {
    clearTimeout(timer);
    search.value = value ?? '';
    timer = setTimeout(() => update({ q: search.value.trim().slice(0, 120), page: 1 }), 300);
  }
  const sortBy = computed(() =>
    query.value.sort === 'priority' ? [] : [{ key: query.value.sort, order: query.value.order }],
  );
  function options({ page, itemsPerPage, sortBy }: TableOptions) {
    const sort = sortBy[0];
    const key = sort?.key ?? (kind === 'jobs' ? 'priority' : 'name');
    const order = sort ? (sort.order === 'desc' ? 'desc' : 'asc') : kind === 'jobs' ? 'desc' : 'asc';
    update({
      page: key !== query.value.sort || order !== query.value.order || itemsPerPage !== query.value.size ? 1 : page,
      size: itemsPerPage,
      sort: key,
      order,
    });
  }
  return { query, search, find, sortBy, options };
}
