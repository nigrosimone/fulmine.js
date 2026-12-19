<!--
<script setup>
import RealAppsChart from '../site/.vitepress/theme/RealAppsChart.vue'
import data from '../site/.vitepress/theme/realapps.json'

const usd = (v) => '$' + Math.round(v).toLocaleString('en-US')
const ratio = (v) => v == null ? '' : v.toFixed(2) + 'x'
const lessTotal = (p) => Math.round((1 - p.year['fulmine + patch'].total / p.year.express.total) * 100)
// CPU saved in a day of use, and how far apart the runs are, in points
const less = (name, arm) => {
    const p = data.projects.find((x) => x.name === name)
    return Math.round((1 - p.day[arm].cpuMs / p.day.express.cpuMs) * 100)
}
const agree = Math.max(1, Math.ceil(Math.max(...data.projects.flatMap((p) => Object.values(p.spread ?? {}).map(([low, high]) => high - low))) * 100))
</script>
-->

# Real applications

We swapped Express for Fulmine in Actual Budget, LibreChat and n8n. We ran each project's own
tests and measured CPU use on the endpoints that Actual Budget and LibreChat call every day.

The [fulmine-compat repository](https://github.com/nigrosimone/fulmine-compat) contains the scripts and raw results.

## Their tests

Each suite runs on the Express the project ships with, on plain Express 5, and on Fulmine. Only a
test that passes on Express and fails on Fulmine would count against it.

| project                                                              | its own Express        | plain Express 5         | Fulmine                 |
| -------------------------------------------------------------------- | ---------------------- | ----------------------- | ----------------------- |
| [Actual Budget](https://github.com/actualbudget/actual), sync server | 595 passed             | 595 passed              | 595 passed              |
| [LibreChat](https://github.com/danny-avila/LibreChat), API           | 4,840 passed, 6 failed | 4,818 passed, 28 failed | 4,842 passed, 4 failed  |
| [n8n](https://github.com/n8n-io/n8n), CLI integration suite          | 5,618 passed, 9 failed | 6,123 passed, 14 failed | 6,109 passed, 10 failed |

No test fails on Fulmine that passes on Express: what fails on Fulmine fails on Express too, on the
machine the suites ran on. One setting was needed, `body methods`, since Express reads a body on any
verb and Fulmine by default only on POST, PUT, PATCH and QUERY; Actual's tests send a body with GET and
DELETE, and LibreChat's DELETE routes take one, see [differences](./differences.md).

## Their endpoints

[LibreChat](https://github.com/danny-avila/LibreChat) and [Actual Budget](https://github.com/actualbudget/actual), under the load of their own web client. n8n is left out here: it builds
its server with `http.createServer(app)`, so without a change Fulmine serves it through node:http,
which is a smaller story.

<RealAppsChart />

The same requests their web client sends, one by one, CPU per request against Express:

<table>
<thead><tr><th>endpoint</th><th>what it is</th><th>no change</th><th>best setup</th></tr></thead>
<tbody v-for="p in data.projects" :key="p.name">
<tr><th colspan="4">{{ p.title }}</th></tr>
<tr v-for="e in p.endpoints" :key="e.name">
<td><code>{{ e.name }}</code></td>
<td data-label="Request">{{ e.what }}</td>
<td data-label="No change">{{ ratio(e.plain) }}</td>
<td data-label="Best setup">{{ ratio(e.patch) }}</td>
</tr>
</tbody>
</table>

Where the framework is the work, the health check, the page, a static file, the gain is large. Where
the database is the work it is smaller, and still there.

The best setup moves the project to Fulmine's own compression and static files,
`express.compression()` and `express.static(dir, { preCompressed: true })`, see
[performance](./performance.md#performance-tips):
[five lines in LibreChat](https://github.com/nigrosimone/fulmine-compat/blob/main/patches/librechat.diff),
[one in Actual](https://github.com/nigrosimone/fulmine-compat/blob/main/patches/actual.diff) plus a
build step that writes the brotli and gzip files.

## What it is worth

These annual estimates assume a million active users a day on {{ data.prices.cloud }}.
Each process uses 1 vCPU and {{ data.prices.taskGb }} GB at {{ Math.round(data.prices.utilization * 100) }}% CPU
utilization. Outbound traffic costs ${{ data.prices.egressGb }} per GB.

<table>
<thead><tr><th>a year</th><th>Express</th><th>Fulmine, no change</th><th>Fulmine, best setup</th></tr></thead>
<tbody>
<tr v-for="p in data.projects" :key="p.name">
<td>{{ p.title }}</td>
<td data-label="Express">{{ usd(p.year.express.total) }}</td>
<td data-label="Fulmine, no change">{{ usd(p.year.fulmine.total) }}</td>
<td data-label="Fulmine, best setup">{{ usd(p.year['fulmine + patch'].total) }}, -{{ lessTotal(p) }}%</td>
</tr>
</tbody>
</table>

Outbound traffic accounts for most of the bill. With the original application code, Fulmine uses
{{ less('actual', 'fulmine') }}% less CPU on Actual Budget and {{ less('librechat', 'fulmine') }}% less CPU on LibreChat.
Those savings barely affect the total. With the
best setup most of the saving is the web app going out compressed, which Express can also do through
a plugin: what Fulmine adds is one option, and less CPU per file. A single small instance sees no
difference on the invoice, it pays its minimum either way.

## How it was measured

One ARM core of a GitHub Actions runner ({{ data.machine }}, 4 cores, no SMT) for the server, wrk on two
others, the database on the fourth. Both servers start from one checkout as their Docker image starts
them, each with its own database and the same seed. Five alternating rounds per endpoint, CPU read
from `/proc`, and an A/A run of Express against Express to measure the noise. Each project runs {{ data.runs }} times, each
time on its own machine, and the figures are the median: the runs agree within {{ agree }} points. Both servers run
without V8's memory reducer and get one full GC after seeding, so the pauses between rounds do not
change their heap. Measured on
{{ data.date }}, Express {{ data.projects[0].express }}, Fulmine {{ [...new Set(data.projects.map((p) => p.fulmine))].join(' and ') }}. To run
it again, see the [repository](https://github.com/nigrosimone/fulmine-compat).
