<script setup lang="ts">
const LIMIT = 10;
const label = "Save";
const onSave = () => undefined;
const format = function (value: number) {
  return `${value}`;
};
</script>

<template>
  <button @click="onSave">{{ label }} {{ format(LIMIT) }}</button>
</template>
