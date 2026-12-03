<script setup>
import { ref, watch } from "vue";
import { useRoute } from "vue-router";
import NavBar from "./components/NavBar.vue";
import UpdateNotice from "./components/UpdateNotice.vue";
import { signedIn } from "./lib/session.js";

const route = useRoute();
const main = ref(null);

// Move focus to a new page. Query changes can open a dialog over the current page,
// which needs the focused control to return to when it closes.
watch(
  () => route.path,
  () => main.value && main.value.focus(),
);
</script>

<template>
  <a class="skip" href="#main">Skip to content</a>
  <NavBar />
  <UpdateNotice v-if="signedIn" />
  <main id="main" ref="main" tabindex="-1">
    <!-- A duty's pending writes belong to this visit, even when they finish after navigation. -->
    <router-view :key="route.name === 'duty' ? route.path : undefined" />
  </main>
</template>
