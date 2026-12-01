<script setup lang="ts">
import { badge } from "@bench/ui";
import Button from "./components/Button.vue";

const title = badge;
</script>

<template>
  <main>
    <h1>{{ title }}</h1>
    <Button />
  </main>
</template>
