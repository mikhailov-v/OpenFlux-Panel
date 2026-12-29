<script setup lang="ts">
/** A button that explains why it is not available: with a hint it is disabled and shows the hint. */
withDefaults(
  defineProps<{ label: string; hint: string; disabled?: boolean; color?: string; variant?: 'text' | 'flat' }>(),
  { color: undefined, variant: 'flat' },
);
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
        <v-btn :variant="variant" :color="color" :disabled="!!hint || disabled" @click="$emit('click')">{{
          label
        }}</v-btn>
      </span>
    </template>
  </v-tooltip>
</template>
