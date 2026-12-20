<template>
  <div class="admin">
    <p v-html="bio"></p>
    <a :href="next">continue</a>
    <span>{{ name }}</span>
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
const bio = ref<string>("");
const next: string = new URLSearchParams(location.search).get("next") ?? "/";
fetch("/api/admin/users/" + next, { method: "DELETE" });
</script>

<style scoped>
.admin { color: red; }
</style>
