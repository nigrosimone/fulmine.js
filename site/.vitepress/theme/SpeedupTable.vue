<script setup lang="ts">
// Every scenario of the CI benchmark, from the snapshot site/speedups.mjs writes: Fulmine against
// Express on the same runner, the median of the last runs and the lowest and highest of them.
import { computed, ref } from "vue";
import data from "./speedups.json";

const categories = {
    routing: "Routing",
    middlewares: "Middleware",
    connections: "Connections",
    engines: "Engines",
    streaming: "Streaming"
};

type Figure = { min: number; median: number; max: number; runs: number };

// The groups the text quotes ("plain", "tables") have no category. Only scenarios go in the table.
const groups = Object.entries(categories)
    .map(([category, label]) => ({
        category,
        label,
        rows: Object.entries(data.figures as Record<string, Figure>)
            .filter(([name]) => name.startsWith(category + "/"))
            .map(([name, figure]) => ({ name: name.slice(category.length + 1), ...figure }))
            .sort((a, b) => b.median - a.median)
    }))
    .filter((group) => group.rows.length > 0);

const selected = ref("");
const below = groups
    .map((group) => ({ ...group, rows: group.rows.filter((row) => row.min < 1) }))
    .filter((group) => group.rows.length);
const visible = computed(() => {
    if (selected.value === "below") return below;
    return groups.filter((group) => !selected.value || group.category === selected.value);
});
// A single linear scale keeps the bars and the Express mark in place when filtering.
const peak = Math.max(1, ...groups.flatMap((group) => group.rows.map((row) => row.median)));
const width = (ratio: number) => `${(ratio / peak) * 100}%`;
const x = (value: number) => `${value.toFixed(value >= 10 ? 1 : 2)}×`;
</script>

<template>
    <div class="fm-scenarios">
        <div class="controls">
            <select v-model="selected" aria-label="Filter benchmark scenarios">
                <option value="">All scenarios</option>
                <option v-if="below.length" value="below">Any run below 1×</option>
                <optgroup label="Categories">
                    <option v-for="group in groups" :key="group.category" :value="group.category">
                        {{ group.label }} ({{ group.rows.length }})
                    </option>
                </optgroup>
            </select>
            <span>Express = 1×</span>
        </div>
        <table
            class="fm-speedups"
            aria-label="Fulmine throughput relative to Express"
            :style="{ '--baseline': width(1) }"
        >
            <thead>
                <tr>
                    <th scope="col">Scenario</th>
                    <th scope="col" class="median">Median</th>
                    <th scope="col">Range</th>
                    <th scope="col">Runs</th>
                </tr>
            </thead>
            <tbody v-for="group in visible" :key="group.category">
                <tr>
                    <th scope="rowgroup" colspan="4">{{ group.label }}</th>
                </tr>
                <tr v-for="row in group.rows" :key="row.name">
                    <th scope="row">
                        <code>{{ row.name }}</code>
                    </th>
                    <td>
                        <div class="ratio">
                            <span class="track" aria-hidden="true">
                                <span :style="{ width: width(row.median) }"></span>
                            </span>
                            {{ x(row.median) }}
                        </div>
                    </td>
                    <td>
                        <span :class="{ below: row.min < 1 }">{{ x(row.min) }}</span>–{{ x(row.max) }}
                    </td>
                    <td>{{ row.runs }}</td>
                </tr>
            </tbody>
        </table>
    </div>
</template>

<style scoped>
.fm-scenarios {
    container-type: inline-size;
    margin-block: 24px;
    border: 1px solid var(--fm-line);
    border-radius: 14px;
    overflow: clip;
    color: var(--fm-muted);
}

.controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    padding: 14px;
    gap: 8px;
    font-size: 13px;
}

.controls select {
    appearance: auto;
    cursor: pointer;
    padding: 6px 10px;
    color: var(--fm-ink);
    background: var(--fm-surface);
    border: 1px solid var(--fm-line);
    border-radius: 8px;
    font-weight: 550;
}

.controls select:focus-visible {
    outline: 2px solid var(--fm-accent);
    outline-offset: 3px;
}

.fm-speedups {
    display: table;
    margin: 0;
    width: 100%;
    font-variant-numeric: tabular-nums;
    line-height: 1.5;
}

.fm-speedups tr {
    background: transparent;
    transition: none;
}

.fm-speedups tbody tr:hover {
    background: var(--fm-surface);
}

.fm-speedups :is(th, td) {
    padding: 10px 14px;
    border: 0;
    background: transparent;
    font-size: 13px;
    white-space: nowrap;
}

.fm-speedups :is(th, td):not(:first-child) {
    text-align: right;
}

.fm-speedups [scope="rowgroup"] {
    background: var(--fm-surface);
    color: var(--fm-accent);
}

.fm-speedups [scope="row"] {
    white-space: normal;
    overflow-wrap: anywhere;
}

.fm-speedups code {
    background: none;
    padding: 0;
    font: 400 13px/1.5 var(--vp-font-family-mono);
    color: var(--fm-ink);
}

.fm-speedups .median {
    width: 32%;
}

.below {
    color: var(--fm-ink);
    font-weight: 650;
}

.ratio {
    display: grid;
    grid-template-columns: 1fr 3.5em;
    align-items: center;
    gap: 10px;
    color: var(--fm-ink);
    font-weight: 600;
}

.track {
    position: relative;
    background: var(--fm-track);
    border-radius: 3px;
}

.track span {
    display: block;
    height: 6px;
    background: var(--fm-gradient);
    border-radius: inherit;
}

.track::after {
    content: "";
    position: absolute;
    inset: -3px auto -3px var(--baseline);
    width: 1px;
    background: var(--fm-ink);
}

@container (max-width: 550px) {
    .fm-speedups :is(th, td) {
        padding: 9px 7px;
    }

    .fm-speedups .median {
        width: 22%;
    }

    .ratio {
        grid-template-columns: auto;
        gap: 6px;
    }

    .track {
        order: 1;
    }
}

@container (max-width: 420px) {
    .controls,
    .fm-speedups :is(th, td),
    .fm-speedups code {
        font-size: 12px;
    }

    .controls {
        padding: 10px;
    }

    .fm-speedups :is(th, td) {
        padding-inline: 5px;
    }

    .fm-speedups td {
        white-space: normal;
    }
}
</style>
