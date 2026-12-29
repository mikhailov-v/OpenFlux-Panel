<script setup lang="ts">
defineProps<{ label: string; icon: string; color?: string }>();
</script>
<template>
  <v-tooltip :text="label" location="top" open-on-focus open-on-click>
    <template #activator="{ props }">
      <span v-bind="props" tabindex="0" role="img" :aria-label="label" class="table-icon-hint">
        <v-icon :icon="icon" :color="color" size="22" aria-hidden="true" />
      </span>
    </template>
  </v-tooltip>
</template>
