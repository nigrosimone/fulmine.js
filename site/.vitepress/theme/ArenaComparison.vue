<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import arena from "./arena.json";

const metrics = {
    rps: {
        name: "Throughput",
        unit: "req/s",
        hint: "Requests per second · Higher is better",
        lead: "Higher throughput"
    },
    p99: {
        name: "p99 latency",
        unit: "ms",
        hint: "99th percentile response time · Lower is better",
        lead: "Lower p99"
    },
    memory: { name: "Memory", unit: "GiB", hint: "Server memory · Lower is better", lead: "Less memory" }
};
type Metric = keyof typeof metrics;
const metric = ref<Metric>("rps");
const rivalSlug = ref("express");
const rival = computed(() => arena.rivals.find((entry) => entry.slug === rivalSlug.value)!);
const date = new Date(arena.date).toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" });

type Profile = (typeof arena.profiles)[number];
type Result = Profile["fulmine"];

// null when the rival does not run the workload
const rivalResult = (profile: Profile) => (profile.rivals as Record<string, Result | null>)[rivalSlug.value];
const results = (profile: Profile) => rivalResult(profile) as Result;

// One card per workload the rival runs. Keep every concurrency level available, including those outside
// the default view.
const loads = computed(() => {
    const groups: Record<string, Profile[]> = {};
    for (const profile of arena.profiles) if (rivalResult(profile)) (groups[profile.slug] ??= []).push(profile);
    return groups;
});
const selected = ref<Record<string, number>>({});
const profiles = computed(() =>
    Object.values(loads.value).map((group) => group[selected.value[group[0].slug] ?? 0] ?? group[0])
);
const missingNote = computed(() => {
    const labels = new Set(arena.profiles.filter((profile) => !rivalResult(profile)).map((profile) => profile.label));
    return labels.size ? ` ${rival.value.name} has no HttpArena result for ${[...labels].join(", ")}.` : "";
});

const entryNote = computed(() => {
    const { name, bun } = rival.value;
    return bun ? ` ${name} runs on Bun, Fulmine.js on Node.js.` : "";
});

function bars(profile: Profile) {
    return [
        { key: "fulmine", name: "Fulmine.js", result: profile.fulmine },
        { key: "rival", name: rival.value.name, result: results(profile) }
    ];
}

function rivalLeads(profile: Profile, key: Metric) {
    const difference = results(profile)[key] - profile.fulmine[key];
    return key === "rps" ? difference > 0 : difference < 0;
}

const leads = computed(() =>
    (Object.keys(metrics) as Metric[]).flatMap((key) =>
        arena.profiles
            .filter((profile) => rivalResult(profile) && rivalLeads(profile, key))
            .map((profile) => ({ key, profile }))
    )
);

async function showComparison(profile: Profile, key: Metric) {
    selected.value[profile.slug] = loads.value[profile.slug].indexOf(profile);
    metric.value = key;
    await nextTick();
    const card = document.getElementById(`arena-${profile.slug}`);
    card?.focus({ preventScroll: true });
    card?.scrollIntoView({ block: "center" });
}

function comparison(profile: Profile) {
    const ratio = profile.fulmine[metric.value] / results(profile)[metric.value];
    if (metric.value === "rps") return `${ratio.toFixed(2)}×`;
    const change = Math.round((ratio - 1) * 100);
    return `${change > 0 ? "+" : ""}${change}%`;
}

// Every pair has its own zero-based scale. A lower value makes a shorter bar for all three metrics.
function width(profile: Profile, value: number) {
    return `${(value / Math.max(profile.fulmine[metric.value], results(profile)[metric.value])) * 100}%`;
}

function format(value: number) {
    if (metric.value === "rps") return value.toLocaleString("en-US");
    return value.toFixed(metric.value === "p99" ? 2 : 1);
}
</script>

<template>
    <section id="benchmarks" class="fm-benchmarks" aria-labelledby="arena-title">
        <div class="fm-wrap">
            <div class="fm-bench-heading">
                <div>
                    <p class="fm-eyebrow">
                        <a href="https://http-arena.com/">HttpArena benchmarks <span aria-hidden="true">↗</span></a>
                    </p>
                    <h2 id="arena-title">Fulmine.js <span>vs</span> {{ rival.name }}</h2>
                    <label class="fm-rivals">
                        Compare with
                        <select v-model="rivalSlug">
                            <option v-for="entry in arena.rivals" :key="entry.slug" :value="entry.slug">
                                {{ entry.name }}{{ entry.bun ? " (Bun)" : "" }}{{ entry.tuned ? " (tuned)" : "" }}
                            </option>
                        </select>
                    </label>
                </div>
                <div class="fm-choices fm-metrics" role="group" aria-label="Benchmark metric">
                    <button
                        v-for="(item, key) in metrics"
                        :key="key"
                        type="button"
                        :aria-pressed="metric === key"
                        @click="metric = key"
                    >
                        {{ item.name }}
                    </button>
                </div>
            </div>
            <p class="fm-hint" role="status">{{ metrics[metric].hint }} · Fulmine.js relative to {{ rival.name }}</p>
            <div class="fm-workloads">
                <figure
                    v-for="profile in profiles"
                    :key="profile.slug"
                    class="fm-workload"
                    :id="`arena-${profile.slug}`"
                    tabindex="-1"
                >
                    <figcaption>
                        <div>
                            <h3>{{ profile.label }}</h3>
                            <select
                                v-if="loads[profile.slug].length > 1"
                                :aria-label="`${profile.label} connections`"
                                :value="selected[profile.slug] ?? 0"
                                @change="selected[profile.slug] = ($event.target as HTMLSelectElement).selectedIndex"
                            >
                                <option
                                    v-for="(run, index) in loads[profile.slug]"
                                    :key="run.connections"
                                    :value="index"
                                >
                                    {{ run.connections.toLocaleString("en-US") }} connections
                                </option>
                            </select>
                            <span v-else>{{ profile.connections.toLocaleString("en-US") }} connections</span>
                        </div>
                        <div class="fm-comparison" :class="{ 'fm-rival-leads': rivalLeads(profile, metric) }">
                            <strong>
                                <span class="visually-hidden">Fulmine.js relative to {{ rival.name }}</span>
                                {{ comparison(profile) }}
                            </strong>
                            <span v-if="rivalLeads(profile, metric)">{{ rival.name }} leads</span>
                        </div>
                    </figcaption>
                    <div
                        v-for="{ key, name, result } in bars(profile)"
                        :key="key"
                        class="fm-result"
                        :class="`fm-${key}`"
                    >
                        <div>
                            <span>{{ name }}</span>
                            <span class="fm-value"
                                >{{ format(result[metric]) }} <small>{{ metrics[metric].unit }}</small></span
                            >
                        </div>
                        <div class="fm-track" aria-hidden="true">
                            <span :style="{ width: width(profile, result[metric]) }"></span>
                        </div>
                    </div>
                </figure>
            </div>
            <div v-if="leads.length" class="fm-tradeoffs">
                <h3>Where {{ rival.name }} leads</h3>
                <button
                    v-for="{ key, profile } in leads"
                    :key="`${key}-${profile.slug}-${profile.connections}`"
                    type="button"
                    @click="showComparison(profile, key)"
                >
                    <span>{{ metrics[key].lead }}</span>
                    {{ profile.label }} · {{ profile.connections.toLocaleString("en-US") }} connections
                    <span aria-hidden="true">↑</span>
                </button>
            </div>
            <div class="fm-source">
                <p>
                    <a href="https://http-arena.com/">HttpArena</a> · {{ arena.round }} ·
                    <time :datetime="arena.date">{{ date }}</time><br />
                    HTTP/1.1 entries for
                    <a href="https://http-arena.com/frameworks/fulmine.js/">Fulmine.js</a> (standard) and
                    <a :href="`https://http-arena.com/frameworks/${rival.slug}/`">{{ rival.name }}</a>
                    ({{ rival.tuned ? "tuned" : "standard" }}) on the same
                    <a href="https://http-arena.com/docs/hardware/">{{ arena.cpu }}</a>. Each pair of bars has its own
                    scale. HttpArena reports latency and memory from each framework’s highest-throughput run of three.
                    The two servers can be handling different request rates.{{ entryNote }}{{ missingNote }}
                </p>
                <a class="fm-ranking-link" href="/performance#framework-rankings"
                    >Framework rankings <span aria-hidden="true">→</span></a
                >
            </div>
        </div>
    </section>
</template>
