<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router';
defineProps<{ label: string; icon: string; disabled?: boolean; to?: RouteLocationRaw }>();
defineEmits<{ click: [] }>();
</script>
<template>
  <v-tooltip :text="label" location="top" open-on-focus>
    <template #activator="{ props }">
      <span
        v-bind="disabled ? props : {}"
        :tabindex="disabled ? 0 : undefined"
        :role="disabled ? 'group' : undefined"
        :aria-label="disabled ? label : undefined"
        class="table-icon-action-hint"
      >
        <v-btn
          v-bind="disabled ? {} : props"
          :to="to"
          :disabled="disabled"
          :aria-label="label"
          icon
          variant="text"
          class="node-icon-action"
          @click="$emit('click')"
        >
          <v-icon :icon="icon" size="21" aria-hidden="true" />
        </v-btn>
      </span>
    </template>
  </v-tooltip>
</template>
