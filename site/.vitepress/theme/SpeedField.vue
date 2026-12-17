<script setup lang="ts">
import { ref } from "vue";
import artwork from "../../../docs/public/speed-field.svg?raw";

const paused = ref(false);
</script>

<template>
    <!-- Inline the local artwork so it shares the page's motion setting and can pause mid-frame. -->
    <div class="fm-art" :class="{ 'fm-paused': paused }" aria-hidden="true" v-html="artwork"></div>
    <button
        type="button"
        class="fm-motion"
        :aria-label="paused ? 'Resume animation' : 'Pause animation'"
        @click="paused = !paused"
    >
        <svg viewBox="0 0 20 20" fill="currentColor" width="18" height="18" aria-hidden="true">
            <path v-if="paused" d="M5 3l12 7-12 7z" />
            <path v-else d="M5 4h3.5v12H5zm6.5 0H15v12h-3.5z" />
        </svg>
    </button>
</template>
