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
const frameworks = { fulmine: "Fulmine.js", express: "Express" };
const date = new Date(arena.date).toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" });

type Profile = (typeof arena.profiles)[number];

// One card per workload. Keep every concurrency level available, including those outside the default view.
const loads: Record<string, Profile[]> = {};
for (const profile of arena.profiles) (loads[profile.slug] ??= []).push(profile);
const selected = ref<Record<string, number>>({});
const profiles = computed(() => Object.values(loads).map((group) => group[selected.value[group[0].slug] ?? 0]));

function expressLeads(profile: Profile, key: Metric) {
    const difference = profile.express[key] - profile.fulmine[key];
    return key === "rps" ? difference > 0 : difference < 0;
}

const leads = (Object.keys(metrics) as Metric[]).flatMap((key) =>
    arena.profiles.filter((profile) => expressLeads(profile, key)).map((profile) => ({ key, profile }))
);

async function showComparison(profile: Profile, key: Metric) {
    selected.value[profile.slug] = loads[profile.slug].indexOf(profile);
    metric.value = key;
    await nextTick();
    const card = document.getElementById(`arena-${profile.slug}`);
    card?.focus({ preventScroll: true });
    card?.scrollIntoView({ block: "center" });
}

function comparison(profile: Profile) {
    const ratio = profile.fulmine[metric.value] / profile.express[metric.value];
    if (metric.value === "rps") return `${ratio.toFixed(2)}×`;
    const change = Math.round((ratio - 1) * 100);
    return `${change > 0 ? "+" : ""}${change}%`;
}

// Every pair has its own zero-based scale. A lower value makes a shorter bar for all three metrics.
function width(profile: Profile, value: number) {
    return `${(value / Math.max(profile.fulmine[metric.value], profile.express[metric.value])) * 100}%`;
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
                    <h2 id="arena-title">Fulmine.js <span>vs</span> Express</h2>
                </div>
                <div class="fm-choices" role="group" aria-label="Benchmark metric">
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
            <p class="fm-hint" role="status">{{ metrics[metric].hint }} · Fulmine.js relative to Express</p>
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
                        <div class="fm-comparison" :class="{ 'fm-express-leads': expressLeads(profile, metric) }">
                            <strong>
                                <span class="visually-hidden">Fulmine.js relative to Express</span>
                                {{ comparison(profile) }}
                            </strong>
                            <span v-if="expressLeads(profile, metric)">Express leads</span>
                        </div>
                    </figcaption>
                    <div v-for="(name, key) in frameworks" :key="key" class="fm-result" :class="`fm-${key}`">
                        <div>
                            <span>{{ name }}</span>
                            <span class="fm-value"
                                >{{ format(profile[key][metric]) }} <small>{{ metrics[metric].unit }}</small></span
                            >
                        </div>
                        <div class="fm-track" aria-hidden="true">
                            <span :style="{ width: width(profile, profile[key][metric]) }"></span>
                        </div>
                    </div>
                </figure>
            </div>
            <div v-if="leads.length" class="fm-tradeoffs">
                <h3>Where Express leads</h3>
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
                    Standard HTTP/1.1 entries for
                    <a href="https://http-arena.com/frameworks/fulmine.js/">Fulmine.js</a> and
                    <a href="https://http-arena.com/frameworks/express/">Express</a> on the same
                    <a href="https://http-arena.com/docs/hardware/">{{ arena.cpu }}</a>. Each pair of bars has its own
                    scale. HttpArena reports latency and memory from each framework’s highest-throughput run of three.
                    The two servers can be handling different request rates.
                </p>
                <a class="fm-ranking-link" href="/performance#framework-rankings"
                    >Framework rankings <span aria-hidden="true">→</span></a
                >
            </div>
        </div>
    </section>
</template>
