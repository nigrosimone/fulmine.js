<script setup lang="ts">
import { useData, type DefaultTheme } from "vitepress";
import { computed } from "vue";

const { page, theme } = useData<DefaultTheme.Config>();
const section = computed(() => {
    const path = "/" + page.value.relativePath.replace(/\/index\.md$/, "/").replace(/\.md$/, "");
    const sidebar = theme.value.sidebar;
    return Array.isArray(sidebar) && sidebar.find((group) => group.items?.some((item) => item.link === path))?.text;
});

// Each example embeds the matching JavaScript file from the repository.
const source = computed(() => {
    const repo = theme.value.socialLinks?.find((link) => link.icon === "github")?.link;
    const path = page.value.relativePath;
    const example = path.startsWith("examples/") && path !== "examples/index.md";
    const file = example ? path.replace(/\.md$/, ".js") : "docs/" + path;
    return { example, href: `${repo}/blob/main/${file}`, label: example ? file.split("/").pop() : "View on GitHub" };
});
</script>

<template>
    <div class="fm-doc-header">
        <div class="fm-eyebrow">
            <a v-if="source.example" href="/examples/">Examples</a>
            <span v-else>{{ page.relativePath === "examples/index.md" ? "Code library" : section }}</span>
        </div>
        <a class="fm-source-link" :href="source.href" target="_blank" rel="noopener">
            <span class="vpi-social-github" aria-hidden="true"></span>
            {{ source.label }}
        </a>
    </div>
</template>
