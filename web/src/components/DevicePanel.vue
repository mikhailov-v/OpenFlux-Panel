<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { progressMessages } from '../utils/job-labels';
import type { ExperimentalPreview, EngineStatus, L3Status, JobRecord, JobInput } from '../../../shared/models';
import type { DeviceMetrics, DeviceNode } from '../../../shared/metrics';
import { requestKey } from '../utils/request-key';
import { installedVersions, versionNotes } from '../utils/engine';
import { useApi } from '../state';
import { errorText, isQuiet } from '../api';
const props = defineProps<{ jobs: JobRecord[] }>();
const emit = defineEmits<{ submitted: []; changed: [engine: EngineStatus, l3: L3Status] }>();
const api = useApi();
const engine = ref<EngineStatus | null>(null),
  l3 = ref<L3Status | null>(null),
  nodes = ref<DeviceNode[]>([]),
  error = ref(''),
  busy = ref(false),
  checking = ref(false);
const active = computed(
  () =>
    busy.value ||
    props.jobs.some(
      (j) =>
        ['queued', 'running'].includes(j.state) && (j.kind.startsWith('engine.') || j.kind === 'system.prepare-l3'),
    ),
);
const confirmation = ref<ExperimentalPreview | null>(null);
const devJob = computed(() => props.jobs.find((j) => j.kind === 'engine.experimental'));
/** The result of the last build; without the build service only the reason for that matters. */
const devProgress = computed(() => {
  const progress = devJob.value?.progress;
  if (!progress || (!engine.value?.can_build && ['build_failed', 'builder_unavailable'].includes(progress))) return '';
  return progressMessages[progress] ?? progress;
});
const devInstalled = computed(() => installedVersions(engine.value).find((v) => v.startsWith('dev-')));
/** Why an experimental version is risky: its own tests on GitHub failed, or their result is unknown (null). */
const untested = ({ passed }: ExperimentalPreview) =>
  passed === null
    ? 'Неизвестно, прошла ли эта экспериментальная версия тесты разработчиков OpenFlux.'
    : 'Эта экспериментальная версия не прошла тесты разработчиков OpenFlux.';
async function checkDev() {
  checking.value = true;
  error.value = '';
  try {
    const preview = await api.post<ExperimentalPreview>(
      '/api/engines/experimental/check',
      {},
      { signal: controller.signal },
    );
    if (engine.value) engine.value.experimental = preview;
  } catch (e) {
    if (alive && !isQuiet(e)) error.value = errorText(e, 'Не удалось проверить версию OpenFlux', 'Нет ответа панели');
  } finally {
    checking.value = false;
  }
}
function compile() {
  const plan = confirmation.value;
  confirmation.value = null;
  if (plan) void enqueue({ kind: 'engine.experimental', confirm: plan.confirm });
}
const isInstalled = (version: string) => installedVersions(engine.value).includes(version);
/** How many nodes run on each version, including versions the panel no longer offers. */
const usage = computed(() => {
  const byVersion = new Map<string, number>();
  for (const node of nodes.value) byVersion.set(node.engine_version, (byVersion.get(node.engine_version) ?? 0) + 1);
  return byVersion;
});
const retired = computed(() => [...usage.value.keys()].filter((v) => !engine.value?.supported.includes(v)));
let alive = true;
const controller = new AbortController(),
  keys = new Map<string, string>();
/** A read, or a job whose key stays the same until the server has accepted it. */
async function request<T>(path: string, input?: JobInput): Promise<T> {
  const body = input ? JSON.stringify(input) : undefined;
  if (body && !keys.has(body)) keys.set(body, requestKey());
  const options = { signal: controller.signal, key: body && keys.get(body) };
  const data = input ? await api.post<T>(path, input, options) : await api.get<T>(path, options);
  if (body) keys.delete(body);
  return data;
}
async function load() {
  if (checking.value) return;
  checking.value = true;
  error.value = '';
  try {
    const [e, s, metrics] = await Promise.all([
      request<EngineStatus>('/api/engines'),
      request<L3Status>('/api/setup'),
      // Lists the nodes without asking systemd about each. Without it only their number is missing.
      request<DeviceMetrics>('/api/metrics').catch(() => null),
    ]);
    if (!alive) return;
    engine.value = e;
    l3.value = s;
    if (metrics?.nodes) nodes.value = metrics.nodes;
    emit('changed', e, s);
  } catch (e) {
    if (alive && !isQuiet(e)) error.value = errorText(e, 'Не удалось выполнить действие', 'Нет ответа панели');
  } finally {
    if (alive) checking.value = false;
  }
}
async function enqueue(input: JobInput) {
  busy.value = true;
  error.value = '';
  try {
    await request('/api/jobs', input);
    emit('submitted');
  } catch (e) {
    if (alive && !isQuiet(e)) error.value = errorText(e, 'Не удалось выполнить действие', 'Нет ответа панели');
  } finally {
    if (alive) busy.value = false;
  }
}
watch(
  () => props.jobs.map((j) => j.id + j.state + j.progress).join(','),
  () => void load(),
);
onMounted(load);
onUnmounted(() => {
  alive = false;
  controller.abort();
});
</script>
<template>
  <section aria-label="Устройство" class="mb-4">
    <p v-if="error" role="alert" class="text-error mb-4">{{ error }}</p>
    <v-btn class="mb-4" variant="text" :loading="checking" @click="load">Проверить устройство</v-btn>
    <v-card class="pa-5 mb-4">
      <h3 class="section-title mb-3">Движок OpenFlux</h3>
      <p class="text-body-2 mb-4">
        Программа, на которой работают ноды. Панель проверяет контрольную сумму стабильного выпуска.
        <template v-if="engine && engine.supported.length > 1"
          >Версию новой ноды выбирают при создании, сменить её можно на странице ноды.</template
        >
      </p>
      <template v-if="engine">
        <v-alert v-for="item in engine.damaged" :key="item.version + item.architecture" type="warning" class="mb-3">
          Повреждён движок {{ item.version }} ({{ item.architecture }}).
          {{
            engine.supported.includes(item.version) && item.architecture === engine.architecture
              ? 'Установите эту версию повторно.'
              : 'Проверьте пакет на устройстве.'
          }}
        </v-alert>
        <ul class="engine-versions">
          <li
            v-for="version in engine.supported.filter((v) => !v.startsWith('dev-')).reverse()"
            :key="version"
            class="engine-version"
          >
            <div class="d-flex flex-wrap align-center ga-2">
              <strong>OpenFlux {{ version }}</strong>
              <a
                v-if="engine.sources[version]"
                :href="`https://github.com/${engine.sources[version]}`"
                target="_blank"
                rel="noopener noreferrer"
                class="text-body-2"
                >{{ engine.sources[version] }}</a
              >
            </div>
            <p v-if="versionNotes[version]" class="text-body-2 text-medium-emphasis my-1">
              {{ versionNotes[version] }}
            </p>
            <p v-if="isInstalled(version)" class="text-body-2">Установлена.</p>
            <template v-else>
              <p class="text-body-2 mb-2">Не установлена.</p>
              <v-btn color="primary" :disabled="active" @click="enqueue({ kind: 'engine.install', version })"
                >Установить OpenFlux {{ version }}</v-btn
              >
            </template>
          </li>
          <li v-for="version in retired" :key="version" class="engine-version">
            <strong>OpenFlux {{ version }}</strong>
            <p class="text-body-2 my-1">
              Больше не поддерживается, а на ней остались ноды ({{ usage.get(version) }}). Переведите их на
              поддерживаемую версию на странице каждой ноды.
            </p>
            <router-link :to="{ path: '/nodes', query: { status: 'all', engine: version } }" class="text-body-2"
              >Показать эти ноды</router-link
            >
          </li>
        </ul>
        <v-divider class="my-4" />
        <h4>Экспериментальное ядро</h4>
        <p class="text-body-2 my-2">
          {{
            devInstalled
              ? 'Установлено ' + devInstalled + ' · Нод вне корзины — ' + (usage.get(devInstalled) ?? 0)
              : 'Не установлено'
          }}
        </p>
        <p class="text-body-2 mb-2">
          Панель проверяет ветку main каждые 6 часов. Сборка запускается вручную на этом устройстве. Для Go, исходников
          и зависимостей нужно не менее 2 ГиБ временного места.
        </p>
        <template v-if="engine.experimental">
          <p class="text-body-2">
            <a
              :href="'https://github.com/OpenFluxTeam/OpenFlux/commit/' + engine.experimental.commit"
              target="_blank"
              rel="noopener noreferrer"
              >{{ engine.experimental.version }}</a
            >
            · {{ new Date(engine.experimental.date).toLocaleDateString('ru-RU') }} · {{ engine.experimental.message }}
          </p>
          <p class="text-body-2 mb-2" :class="!engine.experimental.passed ? 'text-warning' : ''">
            {{
              engine.experimental.passed
                ? 'Эта экспериментальная версия прошла тесты разработчиков OpenFlux.'
                : untested(engine.experimental) + ' Стабильной версии это не касается.'
            }}
          </p>
          <p v-if="engine.experimental.version === devInstalled">Установлена последняя экспериментальная версия.</p>
          <template v-else>
            <p v-if="!engine.can_build" id="no-builder" class="text-body-2 mb-2">
              На этом устройстве нет службы сборки, поэтому собрать ядро нельзя. Она появляется при установке панели
              установщиком.
            </p>
            <v-btn
              color="primary"
              :disabled="active || checking || !engine.can_build"
              :aria-describedby="engine.can_build ? undefined : 'no-builder'"
              @click="confirmation = engine.experimental"
              >{{ devInstalled ? 'Обновить ядро' : 'Собрать и установить' }}</v-btn
            >
          </template>
        </template>
        <v-btn variant="text" :disabled="active" :loading="checking" @click="checkDev">Проверить обновления ядра</v-btn>
        <p v-if="devProgress" role="status" class="text-body-2 mt-2">{{ devProgress }}</p>
        <v-dialog :model-value="!!confirmation" max-width="550" @update:model-value="confirmation = null">
          <v-card v-if="confirmation" class="pa-5">
            <h3>
              {{ confirmation.previous ? 'Заменить экспериментальное ядро?' : 'Собрать экспериментальное ядро?' }}
            </h3>
            <p class="my-3">
              Устройство соберёт {{ confirmation.version }}. На время сборки нагрузка на процессор и память вырастет.
            </p>
            <v-alert v-if="!confirmation.passed" type="warning" class="mb-3"
              >{{ untested(confirmation) }} Ноды на ней могут работать с ошибками. Стабильной версии это не
              касается.</v-alert
            >
            <v-alert v-if="confirmation.previous" type="error" variant="tonal">
              После успешной сборки панель удалит {{ confirmation.previous }} и все её ноды, включая корзину. Ключи и
              настройки этих нод будут потеряны безвозвратно.
              <p class="mt-2">Нод к удалению — {{ confirmation.nodes.length }}</p>
              <ul class="pl-4">
                <li v-for="node in confirmation.nodes" :key="node.id">
                  {{ node.name }} {{ node.lifecycle === 'deleted' ? '(в корзине)' : '' }}
                </li>
              </ul>
            </v-alert>
            <p v-else>При следующем обновлении экспериментального ядра его ноды будут удалены после подтверждения.</p>
            <div class="d-flex flex-wrap justify-end ga-2 mt-4">
              <v-btn variant="text" @click="confirmation = null">Отмена</v-btn>
              <v-btn :color="confirmation.previous ? 'error' : 'primary'" :disabled="active" @click="compile">{{
                confirmation.nodes.length
                  ? 'Обновить и удалить ноды'
                  : confirmation.previous
                    ? 'Заменить ядро'
                    : 'Начать сборку'
              }}</v-btn>
            </div>
          </v-card>
        </v-dialog>
      </template>
      <p v-else>Читаем установленные версии…</p>
    </v-card>
    <v-card class="pa-5">
      <h3 class="section-title mb-3">Режим L3</h3>
      <template v-if="l3">
        <p role="status" class="mb-3">{{ l3.ready ? 'L3 готов' : 'L3 требует подготовки' }}</p>
        <p v-if="l3.error" class="text-error mb-3">{{ l3.error }}</p>
        <ul class="setup-checks mb-4">
          <li>Право CAP_NET_RAW: {{ l3.cap_net_raw ? 'есть' : 'не подтверждено' }}</li>
          <li>Подавление kernel RST: {{ l3.rule ? 'включено' : 'не подтверждено' }}</li>
          <li>
            Восстановление после перезагрузки: {{ l3.persistent && l3.monitoring ? 'включено' : 'не подтверждено' }}
          </li>
        </ul>
        <p class="text-body-2 mb-4">
          Настройка подавляет исходящие TCP RST для адреса выхода {{ l3.egress_ip || 'устройства' }}. Адрес
          перепроверяется каждые 30 секунд. Это также влияет на ответы закрытых TCP-портов устройства. После смены
          адреса работающим L3-нодам может понадобиться перезапуск.
        </p>
        <v-btn color="primary" :disabled="active" @click="enqueue({ kind: 'system.prepare-l3' })">{{
          l3.ready ? 'Повторно применить L3' : 'Подготовить L3'
        }}</v-btn>
        <p class="text-body-2 text-medium-emphasis mt-3">
          Проверено в текущей загрузке устройства: {{ new Date(l3.checked_at).toLocaleString('ru-RU') }}.
        </p>
      </template>
    </v-card>
  </section>
</template>
<style scoped>
.setup-checks {
  padding-left: 20px;
  overflow-wrap: anywhere;
}
.engine-versions {
  list-style: none;
  padding: 0;
}
.engine-version {
  padding: 12px 0;
  border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.engine-version:first-child {
  padding-top: 0;
}
.engine-version:last-child {
  border-bottom: none;
}
</style>
