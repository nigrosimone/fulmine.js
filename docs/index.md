---
layout: home
markdownStyles: false
title: Fulmine.js | Fast Express 5 alternative for Node.js
titleTemplate: false
description: Fulmine.js is a drop-in Express 5 replacement for Node.js, powered by uWebSockets.js. Compare throughput, p99 latency and memory with Express, Fastify and other frameworks on HttpArena.
---

<!--
<script setup>
import SpeedField from '../site/.vitepress/theme/SpeedField.vue'
import CopyCommand from '../site/.vitepress/theme/CopyCommand.vue'
import ArenaComparison from '../site/.vitepress/theme/ArenaComparison.vue'
import arena from '../site/.vitepress/theme/arena.json'
import RealAppsChart from '../site/.vitepress/theme/RealAppsChart.vue'
import realapps from '../site/.vitepress/theme/realapps.json'

const baseline = arena.profiles.find((profile) => profile.slug === 'baseline')
const bestCut = Math.max(...realapps.projects.map((p) => Math.round((1 - p.day['fulmine + patch'].cpuMs / p.day.express.cpuMs) * 100)))
</script>
-->

<main class="fulmine-home">
<section class="fm-hero" aria-labelledby="hero-title">
<div class="fm-wrap">
<SpeedField />
<div class="fm-hero-copy">
<a class="fm-baseline" href="#benchmarks"><span>{{ (baseline.fulmine.rps / baseline.rivals.express.rps).toFixed(2) }}×</span> Express throughput · HttpArena baseline <span aria-hidden="true">↓</span></a>
<h1 id="hero-title">Same Express.<br><span>Faster engine.</span></h1>
<p class="fm-intro">Fulmine.js is a drop-in Express&nbsp;5 replacement for Node.js, built on uWebSockets.js. Change one import and keep your routes and middleware.</p>
<div class="fm-actions">
<a class="fm-button" href="/migrating">Get started <span aria-hidden="true">→</span></a>
<CopyCommand command="npm install fulmine.js" />
</div>
<div class="fm-proof">
<a href="/compatibility"><span aria-hidden="true">✓</span> 1,153 Express tests passing</a>
<span><span aria-hidden="true">✓</span> TypeScript included</span>
</div>
</div>
</div>
</section>

<ArenaComparison />

<section class="fm-section fm-wrap" aria-labelledby="migration-title">
<div class="fm-copy">
<p class="fm-eyebrow">Migration</p>
<h2 id="migration-title">One line changes.<br>Your handlers stay.</h2>
<p>Install Fulmine.js and swap the import in your app. You can also use the CLI to preview changes across a project and see which routes use the native router.</p>
<div class="fm-commands">
<CopyCommand command="npx fulmine.js migrate --dry-run" />
<CopyCommand command="npx fulmine.js profile" />
</div>
<div class="fm-links">
<a href="/migrating">Migration guide <span aria-hidden="true">→</span></a>
<a href="/differences">Differences from Express <span aria-hidden="true">→</span></a>
</div>
</div>
<div class="fm-code-window">
<div class="fm-code-title"><span>app.js</span><span>CommonJS</span></div>
<div class="fm-code-body vp-doc">

```js
const express = require("express"); // [!code --]
const express = require("fulmine.js"); // [!code ++]

const app = express();

app.get("/users/:id", (req, res) => {
    res.json({ id: req.params.id });
});

app.listen(3000);
```

</div>
</div>
</section>

<section class="fm-section fm-wrap" aria-labelledby="performance-title">
<div class="fm-copy">
<p class="fm-eyebrow">Routing in CI</p>
<h2 id="performance-title">As your API grows</h2>
<p>Express checks routes in order. Fulmine hands eligible paths to the native router at startup, so a request can skip a scan of the route table.</p>
<div class="fm-links"><a href="/performance">All scenarios and methodology <span aria-hidden="true">→</span></a></div>
</div>
<div class="fm-routing">
<h3>Throughput relative to Express</h3>
<dl>
<div><dt>Plain routing</dt><dd><!--speedup:plain:dash-->1.1-2.9<!--/speedup-->×</dd></div>
<div><dt>1,000 routes</dt><dd><!--speedup:routing/routes-1000:dash-->7.5-13.6<!--/speedup-->×</dd></div>
<div><dt>1,000 routes with parameters</dt><dd><!--speedup:routing/routes-1000-params:dash-->7.9-17.2<!--/speedup-->×</dd></div>
</dl>
<p>Range of per-CPU medians on Node 26 over <!--speedup:period:text-->the last 40 CI runs on 5 CPU types, 27 October 2026 to 3 November 2026<!--/speedup-->. Shared work like JSON parsing or compression leaves less room for gains.</p>
</div>
</section>

<section class="fm-section fm-wrap" aria-labelledby="realapps-title">
<div class="fm-copy">
<p class="fm-eyebrow">Real applications</p>
<h2 id="realapps-title">Up to {{ bestCut }}% less CPU per user</h2>
<p>See what a day of requests costs in Actual Budget and LibreChat. The first comparison changes only the framework. The second also uses Fulmine’s compression and static file middleware.</p>
<div class="fm-links">
<a href="/real-apps">How we measured CPU time <span aria-hidden="true">→</span></a>
<a href="https://github.com/nigrosimone/fulmine-compat">Scripts and results <span aria-hidden="true">↗</span></a>
</div>
</div>
<RealAppsChart />
</section>

<section class="fm-wrap fm-tools" aria-labelledby="ecosystem-title">
<div class="fm-copy">
<p class="fm-eyebrow">Ecosystem</p>
<h2 id="ecosystem-title">Bring your stack</h2>
<p>We run the same apps on Express and Fulmine in CI, including NestJS, Next.js, Astro, SvelteKit, React Router and tRPC.</p>
<div class="fm-links"><a href="/compatibility">Check compatibility <span aria-hidden="true">→</span></a></div>
</div>
<div class="fm-extras">
<a href="/websockets"><h3>WebSockets <span aria-hidden="true">↗</span></h3><p>Serve real-time connections alongside your HTTP routes.</p></a>
<a href="/deployment"><h3>Clustering <span aria-hidden="true">↗</span></h3><p>Use every core with multiple workers listening on one port.</p></a>
<a href="/performance#performance-tips"><h3>Route diagnostics <span aria-hidden="true">↗</span></h3><p>Inspect a request and find out why a route takes the native path.</p></a>
</div>
</section>

<section class="fm-wrap fm-start" aria-labelledby="start-title">
<h2 id="start-title">Try Fulmine.js</h2>
<div class="fm-actions">
<a class="fm-button" href="/migrating">Get started <span aria-hidden="true">→</span></a>
<a href="https://github.com/nigrosimone/fulmine.js">View on GitHub <span aria-hidden="true">↗</span></a>
</div>
</section>
</main>
