<script setup lang="ts">
const props = defineProps<{ account: string }>();
</script>

<template>
  <span>{{ formatName(props.account) }}</span>
</template>
