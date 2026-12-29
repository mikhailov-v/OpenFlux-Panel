<script setup lang="ts">
import { transportTitles } from '../../../shared/node-list';
import NodeJournal from '../components/NodeJournal.vue';
import NodeServiceLog from '../components/NodeServiceLog.vue';
import NodeStatus from '../components/NodeStatus.vue';
import { useActions, useDialogs, usePageData } from '../state';
import { progressMessages } from '../utils/job-labels';
import { computed, watch, ref } from 'vue';
import { useRoute } from 'vue-router';
import { describeCheck } from '../utils/node-check';
import { installedVersions } from '../utils/engine';
const { nodes, jobs, loading, error, engine } = usePageData();
const { editor, purgeTarget, deleteTarget, renameTarget, newName } = useDialogs();
const { actionBusy, action, showProfile, recover } = useActions();
const route = useRoute();
const listUrl = computed(() =>
  typeof route.query.returnTo === 'string' && /^\/nodes(?:\?|$)/.test(route.query.returnTo)
    ? route.query.returnTo
    : '/nodes',
);
const confirmation = ref<'restart' | 'recover' | 'rollback' | 'engine' | null>(null),
  targetVersion = ref('');
async function confirmOperation() {
  const kind = confirmation.value,
    target = node.value;
  confirmation.value = null;
  if (!target) return;
  if (kind === 'recover') await recover(target);
  else if (kind === 'engine') await action({ kind: 'node.engine', node_id: target.id, version: targetVersion.value });
  else if (kind)
    await action({ kind: kind === 'restart' ? 'node.restart' : 'node.engine-rollback', node_id: target.id });
}
/** Other installed versions this node can move to. */
const otherVersions = computed(() => installedVersions(engine.value).filter((v) => v !== node.value?.engine_version));
const node = computed(() => nodes.value.find((n) => n.id === route.params.id));
const check = computed(() => (node.value?.check ? describeCheck(node.value.check) : null));
const controlsBusy = computed(
  () =>
    actionBusy.value ||
    jobs.value.some((job) => job.node_id === node.value?.id && ['queued', 'running'].includes(job.state)),
);
const journalOpen = ref(false),
  serviceLogOpen = ref(false);
watch(
  [() => route.params.id, () => route.query.journal],
  () => {
    journalOpen.value = route.query.journal === '1';
    confirmation.value = null;
  },
  { immediate: true },
);
</script>
<template>
  <v-btn :to="listUrl" variant="text" class="mb-4">К списку нод</v-btn>
  <p v-if="loading && !node" role="status">Загружаем ноду…</p>
  <v-card v-else-if="!node && !error" class="pa-5"
    ><h2 class="section-title mb-3">Нода не найдена</h2>
    <p>Возможно, она больше недоступна. Проверьте список нод.</p></v-card
  >
  <template v-if="node">
    <v-card class="pa-4" :data-node-id="node.id">
      <p class="text-body-2 text-medium-emphasis mb-2">{{ transportTitles[node.transport] || node.transport }}</p>
      <h2 class="section-title node-name">{{ node.name }}</h2>
      <p class="text-body-2 text-medium-emphasis mt-2">
        {{ node.mode?.toUpperCase() }} · OpenFlux {{ node.engine_version }}
      </p>
      <NodeStatus class="mt-3" :node="node" />
      <p v-if="check" class="node-check text-body-2 mt-3" data-testid="node-check">
        <v-icon :icon="check.icon" :color="check.color" size="20" aria-hidden="true" />
        <span>{{ check.text }}.</span>
      </p>
      <p v-else-if="node.lifecycle === 'ready'" class="text-body-2 text-medium-emphasis mt-3">
        Туннель проверяется автоматически, пока нода включена.
      </p>
      <p v-if="node.last_error" class="text-body-2 text-error mt-2">
        {{ progressMessages[node.last_error] || 'Проверьте последнее задание этой ноды.' }}
      </p>
      <div class="d-flex ga-2 flex-wrap mt-4">
        <v-btn v-if="node.blocked" variant="tonal" :disabled="controlsBusy" @click="confirmation = 'recover'"
          >Восстановить управление</v-btn
        >
        <p v-if="node.blocked" class="text-body-2">
          Проверка прерванного действия может остановить ноду. Затем её можно запустить снова.
        </p>
        <template v-if="node.lifecycle === 'deleted'">
          <v-btn variant="tonal" :disabled="controlsBusy" @click="action({ kind: 'node.restore', node_id: node.id })"
            >Восстановить</v-btn
          >
          <v-btn variant="text" color="error" :disabled="controlsBusy || node.blocked" @click="purgeTarget = node"
            >Удалить навсегда</v-btn
          >
        </template>
        <template v-else>
          <v-switch
            :model-value="node.service === 'active'"
            label="Включена"
            role="switch"
            color="success"
            hide-details
            :disabled="controlsBusy || node.blocked"
            :loading="controlsBusy"
            @update:model-value="action({ kind: $event ? 'node.start' : 'node.stop', node_id: node.id })"
          />
          <v-btn variant="text" :disabled="controlsBusy" @click="showProfile(node)">QR-профиль</v-btn>
          <v-divider class="w-100 my-1" />
          <v-btn variant="text" :disabled="controlsBusy" @click="editor = { kind: 'configure', node }">Настройки</v-btn>
          <v-btn variant="text" :disabled="controlsBusy" @click="editor = { kind: 'duplicate', node }"
            >Копировать</v-btn
          >
          <v-btn
            variant="text"
            :disabled="controlsBusy"
            @click="
              renameTarget = node;
              newName = node.name;
            "
            >Переименовать</v-btn
          >
          <v-btn variant="text" :disabled="controlsBusy" @click="confirmation = 'restart'">Перезапустить</v-btn>
          <v-btn
            v-for="version in otherVersions"
            :key="version"
            variant="text"
            :disabled="controlsBusy || node.blocked"
            @click="
              targetVersion = version;
              confirmation = 'engine';
            "
            >Перевести на OpenFlux {{ version }}</v-btn
          >
          <v-btn
            v-if="node.previous_engine && !otherVersions.includes(node.previous_engine)"
            variant="text"
            :disabled="controlsBusy"
            @click="confirmation = 'rollback'"
            >Вернуть {{ node.previous_engine }}</v-btn
          >
          <v-btn variant="text" color="error" :disabled="controlsBusy" @click="deleteTarget = node">Удалить</v-btn>
        </template>
      </div>
    </v-card>
    <v-card class="pa-4 mt-4">
      <v-btn
        variant="tonal"
        :aria-expanded="journalOpen"
        aria-controls="node-journal"
        :append-icon="journalOpen ? '$collapse' : '$expand'"
        @click="journalOpen = !journalOpen"
        >Журнал</v-btn
      >
      <div id="node-journal"><NodeJournal v-if="journalOpen" :key="node.id" :node="node" /></div>
    </v-card>
    <v-card v-if="node.lifecycle !== 'deleted'" class="pa-4 mt-4">
      <v-btn
        variant="tonal"
        :aria-expanded="serviceLogOpen"
        aria-controls="node-service-log"
        :append-icon="serviceLogOpen ? '$collapse' : '$expand'"
        @click="serviceLogOpen = !serviceLogOpen"
        >Журнал службы</v-btn
      >
      <div id="node-service-log"><NodeServiceLog v-if="serviceLogOpen" :key="node.id" :node-id="node.id" /></div>
    </v-card>
  </template>
  <v-dialog :model-value="!!confirmation" max-width="480" @update:model-value="!$event && (confirmation = null)">
    <v-card class="pa-5"
      ><h2 class="section-title mb-3">Подтвердите действие</h2>
      <p class="mb-4">
        {{
          confirmation === 'recover'
            ? 'Восстановление управления может остановить ноду.'
            : confirmation === 'rollback'
              ? 'Возврат версии прервёт текущие подключения ноды.'
              : confirmation === 'engine'
                ? `Нода перезапустится на OpenFlux ${targetVersion}, клиенты переподключатся за несколько секунд. Ключ и QR-профиль не меняются. Если нода не запустится, вернётся прежняя версия.${targetVersion.startsWith('dev-') ? ' Когда вы подтвердите замену экспериментального ядра, эта нода будет удалена безвозвратно.' : ''}`
                : 'Перезапуск временно прервёт подключения ноды.'
        }}
      </p>
      <p class="node-name mb-4">{{ node?.name }}</p>
      <div class="d-flex ga-2 flex-wrap">
        <v-btn color="primary" :disabled="controlsBusy" @click="confirmOperation">Продолжить</v-btn
        ><v-btn variant="text" @click="confirmation = null">Отмена</v-btn>
      </div></v-card
    >
  </v-dialog>
</template>
