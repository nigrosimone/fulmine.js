<script setup lang="ts">
import { computed, ref } from "vue";
import arena from "./arena.json";

const views = { js: "JavaScript & TypeScript", all: "All languages" };
const view = ref<keyof typeof views>("js");
const rows = computed(() => (view.value === "all" ? arena.rows : arena.rows.filter((row) => row.jsRank)));
const top = arena.rows[0].score;
const date = new Date(arena.date).toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" });
</script>

<template>
    <figure class="fm-arena fm-ranking">
        <div class="fm-choices" role="group" aria-label="Frameworks shown">
            <button
                v-for="(label, key) in views"
                :key="key"
                type="button"
                :aria-pressed="view === key"
                @click="view = key"
            >
                {{ label }}
            </button>
        </div>
        <ul :key="view" class="fm-arena-rows" tabindex="0" aria-label="HTTP/1.1 composite scores">
            <li
                v-for="row in rows"
                :key="row.slug"
                :class="{ 'fm-arena-us': row.slug === 'fulmine.js', 'fm-arena-known': row.slug === 'express' }"
            >
                <span class="fm-arena-rank">#{{ view === "js" ? row.jsRank : row.rank }}</span>
                <span class="fm-arena-name"
                    >{{ row.slug }} <small>{{ row.lang }}</small></span
                >
                <span class="fm-arena-track" aria-hidden="true">
                    <span :style="{ width: `${(row.score / top) * 100}%` }"></span>
                </span>
                <span class="fm-arena-score">{{ row.score.toLocaleString("en-US") }}</span>
            </li>
        </ul>
        <figcaption>
            HttpArena HTTP/1.1 composite score on {{ date }}. Higher is better. Showing {{ rows.length }} standard
            entries {{ view === "js" ? "in JavaScript and TypeScript" : "across all languages" }}.
        </figcaption>
    </figure>
</template>
