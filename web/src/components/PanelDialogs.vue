<script setup lang="ts">
import { defineAsyncComponent, ref, watch } from 'vue';
import { useActions, useDialogs, usePageData } from '../state';
import { installedVersions } from '../utils/engine';
// The editor and its form fields load when it is first opened.
const NodeEditor = defineAsyncComponent(() => import('./node-editor/NodeEditor.vue'));
const { accounts, l3, engine } = usePageData();
const { editorAccounts, addEditorAccount, editor, purgeTarget, deleteTarget, renameTarget, newName, profile } =
  useDialogs();
const { actionBusy, action, submitted } = useActions();
const copyMessage = ref('');
const copySnackbar = ref(false);
const copySucceeded = ref(false);
watch(profile, () => {
  copySnackbar.value = false;
  copyMessage.value = '';
});

// Success and failure messages for each value the profile dialog copies.
const copyLabels = {
  link: ['Ссылка скопирована', 'Не удалось скопировать ссылку'],
  uid: ['viewerId скопирован', 'Не удалось скопировать viewerId'],
  token: ['Токен скопирован', 'Не удалось скопировать токен'],
  key: ['Ключ скопирован', 'Не удалось скопировать ключ'],
} as const;

async function copyProfileValue(value: string, kind: keyof typeof copyLabels) {
  let copied: boolean;
  try {
    if (!navigator.clipboard) throw Error('Clipboard API unavailable');
    await navigator.clipboard.writeText(value);
    copied = true;
  } catch {
    const field = document.createElement('textarea');
    field.value = value;
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.appendChild(field);
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    try {
      field.focus();
      field.select();
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    } finally {
      field.remove();
      focused?.focus();
    }
  }
  copySucceeded.value = copied;
  copyMessage.value = copyLabels[kind][copied ? 0 : 1];
  copySnackbar.value = true;
}
</script>
<template>
  <NodeEditor
    v-if="editor"
    :l3-ready="l3?.ready"
    :versions="installedVersions(engine)"
    :accounts="accounts"
    :visible="!editorAccounts"
    :kind="editor.kind"
    :node="editor.node"
    @add-account="addEditorAccount"
    @close="editor = null"
    @submitted="submitted"
  />
  <v-dialog :model-value="!!deleteTarget" max-width="480" @update:model-value="deleteTarget = null">
    <v-card class="pa-6">
      <h2 class="section-title mb-4">Удалить ноду «{{ deleteTarget?.name }}»?</h2>
      <p class="mb-5">
        Нода будет остановлена. Конфигурация сохранится в удалённых нодах для восстановления. Облачный ресурс остаётся у
        вас.
      </p>
      <v-btn
        color="error"
        :disabled="actionBusy"
        @click="deleteTarget && action({ kind: 'node.delete', node_id: deleteTarget.id, confirm: deleteTarget.id })"
        >Подтвердить удаление</v-btn
      >
      <v-btn class="mt-2" variant="text" @click="deleteTarget = null">Отмена</v-btn>
    </v-card>
  </v-dialog>
  <v-dialog :model-value="!!purgeTarget" max-width="480" @update:model-value="purgeTarget = null">
    <v-card class="pa-6">
      <h2 class="section-title mb-4">Удалить навсегда ноду «{{ purgeTarget?.name }}»?</h2>
      <p class="mb-5">
        Запись ноды, её конфигурации и ключи в этой панели будут удалены без возможности восстановления. Облачный ресурс
        и ранее сделанные резервные копии сохранятся.
      </p>
      <v-btn
        color="error"
        :disabled="actionBusy"
        @click="purgeTarget && action({ kind: 'node.purge', node_id: purgeTarget.id, confirm: purgeTarget.id })"
        >Подтвердить окончательное удаление</v-btn
      >
      <v-btn class="mt-2" variant="text" :disabled="actionBusy" @click="purgeTarget = null">Отмена</v-btn>
    </v-card>
  </v-dialog>
  <v-dialog :model-value="!!renameTarget" max-width="480" @update:model-value="renameTarget = null">
    <v-card class="pa-6"
      ><h2 class="section-title mb-4">Имя ноды</h2>
      <form @submit.prevent="renameTarget && action({ kind: 'node.rename', node_id: renameTarget.id, name: newName })">
        <v-text-field v-model="newName" label="Новое имя" maxlength="120" required /><v-btn
          type="submit"
          color="primary"
          :disabled="actionBusy"
          >Сохранить имя</v-btn
        ><v-btn variant="text" @click="renameTarget = null">Отмена</v-btn>
      </form></v-card
    >
  </v-dialog>
  <v-dialog :model-value="!!profile" max-width="540" @update:model-value="profile = null">
    <v-card v-if="profile" class="pa-6">
      <h2 class="section-title mb-3">Профиль подключения</h2>
      <template v-if="profile.kind === 'max'">
        <p class="mb-4">
          В клиенте выберите MAX и перенесите эти значения. Токен относится к клиентскому аккаунту. Токен и ключ дают
          доступ — храните их в тайне.
        </p>
        <p class="mb-4">Нажмите на QR-код, чтобы скопировать значение.</p>
        <div class="profile-qr-grid mb-4">
          <button
            type="button"
            class="profile-qr-tile"
            aria-label="Скопировать viewerId"
            @click="copyProfileValue(profile.uid, 'uid')"
          >
            <img :src="profile.uid_qr" alt="QR viewerId сервера MAX" class="profile-qr" />
            <span>viewerId сервера</span>
          </button>
          <button
            v-if="profile.token_qr"
            type="button"
            class="profile-qr-tile"
            aria-label="Скопировать клиентский токен MAX"
            @click="copyProfileValue(profile.client_token, 'token')"
          >
            <img :src="profile.token_qr" alt="QR клиентского токена MAX" class="profile-qr" />
            <span>Клиентский токен MAX</span>
          </button>
          <button
            type="button"
            class="profile-qr-tile"
            aria-label="Скопировать ключ подключения"
            @click="copyProfileValue(profile.key, 'key')"
          >
            <img :src="profile.key_qr" alt="QR ключа ноды MAX" class="profile-qr" />
            <span>Ключ подключения</span>
          </button>
        </div>
        <!-- A token too long for a QR code stays available as text. -->
        <v-textarea
          v-if="!profile.token_qr"
          :model-value="profile.client_token"
          label="Клиентский токен MAX"
          readonly
          rows="3"
        />
      </template>
      <template v-else>
        <p class="mb-4">Нажмите на QR-код, чтобы скопировать ссылку. QR-код содержит ключ доступа к ноде.</p>
        <button
          type="button"
          class="profile-qr-button"
          aria-label="Скопировать ссылку OpenFlux"
          @click="copyProfileValue(profile.link, 'link')"
        >
          <img :src="profile.qr" alt="QR-профиль OpenFlux" class="profile-qr" />
        </button>
      </template>
      <v-btn @click="profile = null">Закрыть</v-btn>
    </v-card>
  </v-dialog>
  <v-snackbar
    v-model="copySnackbar"
    class="profile-copy-snackbar"
    :color="copySucceeded ? 'success' : 'error'"
    location="bottom center"
    :timeout="2500"
    rounded="lg"
    elevation="8"
    >{{ copyMessage }}</v-snackbar
  >
</template>
