<script setup lang="ts">
defineProps<{ label: string; hint: string }>();
defineEmits<{ click: [] }>();
</script>
<template>
  <v-tooltip :disabled="!hint" :text="hint" location="top" max-width="300" open-on-focus open-on-click>
    <template #activator="{ props }">
      <span
        v-bind="hint ? props : {}"
        :tabindex="hint ? 0 : undefined"
        :role="hint ? 'group' : undefined"
        :aria-label="hint ? label : undefined"
        class="d-inline-flex"
      >
        <v-btn variant="text" color="error" :disabled="!!hint" @click="$emit('click')">{{ label }}</v-btn>
      </span>
    </template>
  </v-tooltip>
</template>
