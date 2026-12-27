"use strict";

const fs = require("fs");
const path = require("path");
const { content, links, extensionId, chipVendors, agentClients, mcpTools } = require("./content");

const origin = "https://bakesheep.github.io/EmberProbe-MCU-Flash-Debug/";
const heroSizes = "(max-width: 900px) 100vw, min(76vw, 930px)";
function heroSources(prefix, lang) {
    const file = `${prefix}assets/media/hero-${lang}`;
    const width = timeline.hero.width;
    return { src: file + ".webp", srcset: `${file}-narrow.webp ${width}w, ${file}.webp ${width * 2}w` };
}
const timeline = JSON.parse(fs.readFileSync(path.join(__dirname, "assets/media/timeline.json"), "utf8"));
const escape = (value) =>
    String(value).replace(
        /[&<>"']/g,
        (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
    );

// Set before first paint, so what animates in never flashes at its final position.
const MOTION_FLAG = `<script>if(!matchMedia("(prefers-reduced-motion: reduce)").matches)document.documentElement.classList.add("motion")</script>`;

function head(lang, prefix, demo = false) {
    const c = content[lang];
    const canonical = origin + (lang === "en" ? "en/" : "") + (demo ? "demo/" : "");
    const hero = heroSources(prefix, lang);
    const preload = demo
        ? ""
        : `<link rel="preload" as="image" href="${hero.src}" imagesrcset="${hero.srcset}" imagesizes="${heroSizes}" fetchpriority="high">`;
    // Without motion.js nothing would reveal what the flag hides.
    const motion = demo
        ? ""
        : `<script src="${prefix}assets/motion.js" defer onerror="document.documentElement.classList.remove('motion')"></script>`;
    return `<!doctype html><html lang="${c.htmlLang}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(demo ? c.demoTitle : c.title)}</title><meta name="description" content="${escape(c.description)}">
<meta name="theme-color" content="#ffffff"><link rel="icon" href="${prefix}assets/icon.png">
<link rel="canonical" href="${canonical}">
${demo ? '<meta name="robots" content="noindex">' : `<link rel="alternate" hreflang="zh-CN" href="${origin}"><link rel="alternate" hreflang="en" href="${origin}en/"><link rel="alternate" hreflang="x-default" href="${origin}">`}
<meta property="og:type" content="website"><meta property="og:title" content="${escape(demo ? c.demoTitle : c.title)}"><meta property="og:description" content="${escape(c.description)}"><meta property="og:url" content="${canonical}"><meta property="og:image" content="${origin}assets/media/og-${lang}.jpg"><meta property="og:image:alt" content="${escape(c.heroAlt)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image">
<link rel="preload" as="font" type="font/woff2" href="${prefix}assets/fonts/inter.woff2" crossorigin>${preload}
<link rel="stylesheet" href="${prefix}assets/site.css">${demo ? "" : MOTION_FLAG}${demo ? `<script src="${prefix}assets/tour-data.js" defer></script>` : ""}<script src="${prefix}assets/${demo ? "demo" : "site"}.js" defer></script>${motion}</head>`;
}

// site.js loads a poster near the viewport and attaches a video source when the clip is selected to play.
function clip(c, prefix, lang, scene, alt) {
    const data = timeline[scene];
    const zone = c.chapters.find((chapter) => chapter.zone).zone;
    const section = [...c.chapters, ...c.tools.items, zone.chart, ...zone.states.items].find(
        (item) => (item.clip || item.id) === scene
    );
    const label = escape(section.title || section.name);
    const file = `${prefix}assets/media/${scene}-${lang}`;
    const narrowVideo = data.narrow ? ` data-src-narrow="${file}-narrow.mp4"` : "";
    const narrowPoster = data.narrow ? ` data-poster-narrow="${file}-narrow.webp"` : "";
    const size = data.narrow || [data.width, data.height];
    return `<div class="clip-frame"><div class="clip-flight"><div class="float-shadow" aria-hidden="true"></div><figure class="stage" data-clip data-label="${label}" data-steps="${data.steps.join(",")}" data-duration="${data.duration}" style="--clip-narrow: ${size[0]} / ${size[1]}; --clip: ${data.width} / ${data.height}">
<figcaption class="clip-description"><strong role="status" hidden>${c.videoError} </strong>${escape(alt)}</figcaption><div class="screen"><video muted loop playsinline preload="none" data-src="${file}.mp4"${narrowVideo} width="${data.width}" height="${data.height}" aria-label="${escape(alt)}"></video><img class="clip-poster" alt="" decoding="async" data-poster="${file}.webp"${narrowPoster}></div>
<div class="controls" hidden><button type="button" class="toggle" data-toggle data-retry="${c.retry}" data-play="${c.player.play}" data-pause="${c.player.pause}">${c.player.play}</button><div class="progress" aria-hidden="true">${data.steps.map((start, i) => `<span style="flex-grow:${(data.steps[i + 1] ?? data.duration) - start}"><i></i></span>`).join("")}</div><button type="button" class="enlarge" data-enlarge data-enter="${c.player.enlarge}" data-exit="${c.player.exit}">${c.player.enlarge}</button></div><span class="clip-rim" aria-hidden="true"><i class="clip-rim-glow"></i></span></figure></div></div>`;
}

const pills = (items, more = false) =>
    `<ul class="pills">${items.map((item) => `<li>${escape(item)}</li>`).join("")}${more ? '<li aria-hidden="true">…</li>' : ""}</ul>`;

function chipSupport(title) {
    return `<section class="chip-support" id="supported-chips" aria-labelledby="supported-chips-title">
<h3 id="supported-chips-title" data-reveal>${escape(title)}</h3>
<div class="chip-vendors">${chipVendors.map(([vendor, family, series], i) => `<article class="chip-vendor" data-reveal style="--i:${i % 3}"><h4><strong>${escape(family)}</strong><span>${escape(vendor)}</span></h4>${pills(series)}</article>`).join("")}</div>
</section>`;
}

function chapterSide(section, prefix, lang) {
    if (section.support) {
        const { title, probes, systems, note } = section.support;
        const group = (item, i, more) =>
            `<div class="support-group" data-reveal style="--i:${i}"><h4>${escape(item.label)}</h4>${pills(item.items, more)}${more ? `<p class="support-note">${escape(note)}</p>` : ""}</div>`;
        return `<div class="chapter-side support"><h3 class="support-title" data-reveal>${escape(title)}</h3>${group(probes, 1, true)}${group(systems, 2)}</div>`;
    }
    if (!section.points?.length) return "";
    const shot = section.shot
        ? `<figure class="chapter-shot shot-frame" data-reveal>${still(prefix, lang, section.shot.id, section.shot.alt)}</figure>`
        : "";
    return `<div class="chapter-side"><ul class="points" style="--count:${section.points.length}">${listItems(section.points)}</ul>${shot}</div>`;
}

function guide(lang, page) {
    const label = lang === "en" ? "Guide (Chinese)" : "查看指南";
    return `<a class="guide" href="${links.github}/blob/master/docs/guide/${page}.md">${label}</a>`;
}

function chapter(c, prefix, lang, section) {
    const side = chapterSide(section, prefix, lang);
    return `<section class="chapter${section.wide ? " wide" : ""}" id="${section.id}"><div class="wrap"><header class="chapter-head" data-reveal><h2>${escape(section.title)}</h2><p>${escape(section.lead)} ${guide(lang, { config: "getting-started", write: "variables", agent: "agent" }[section.id] || "flash-debug")}</p></header>
<div class="chapter-body${side ? "" : " solo"}">${clip(c, prefix, lang, section.clip || section.id, section.alt)}
${side}</div>${section.support ? chipSupport(section.support.chips) : ""}${section.id === "agent" ? agentDetail(c.agent, prefix) : ""}</div></section>`;
}

// A cropped still of the real UI at the size it was recorded, so its text matches the frontend's.
function still(prefix, lang, id, alt) {
    const size = timeline[id][lang];
    return `<img src="${prefix}assets/media/${id}-${lang}.webp" width="${size.width}" height="${size.height}" alt="${escape(alt)}" loading="lazy" decoding="async">`;
}

// A smooth swing for the decorative scope trace.
const wave = (t) =>
    Math.sin(2 * Math.PI * 3 * t) +
    0.42 * Math.sin(2 * Math.PI * 17 * t + 0.6) +
    0.26 * Math.sin(2 * Math.PI * 41 * t + 1.3);

// A decorative trace across the zone's opening, drawn like a scope sweep.
function scopeTrace() {
    const width = 1200;
    const points = Array.from({ length: 241 }, (_, i) => {
        const t = i / 240;
        const envelope = 0.55 + 0.45 * Math.sin(Math.PI * t);
        return [t * width, 40 - wave(t * 0.6 + 0.1) * 18 * envelope];
    });
    const d = points.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join("");
    // With motion, a sweep runs along the trace: a brighter copy of it shows through a band that moves with a cursor.
    const band = `<linearGradient id="scope-fade"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#fff"/></linearGradient><mask id="scope-sweep" maskUnits="userSpaceOnUse" x="-300" y="-20" width="${width + 600}" height="120"><rect class="scope-band" x="-260" y="-20" width="260" height="120" fill="url(#scope-fade)"/></mask>`;
    return `<div class="scope" aria-hidden="true" data-reveal data-ambient><svg viewBox="0 0 ${width} 80" preserveAspectRatio="none"><defs>${band}</defs><path class="scope-glow" d="${d}"/><path class="scope-trace" pathLength="1" d="${d}"/><path class="scope-hot" mask="url(#scope-sweep)" d="${d}"/></svg><span class="scope-cursor"></span></div>`;
}

const listItems = (items) =>
    items
        .map(
            ([title, text], i) =>
                `<li data-reveal style="--i:${i}"><strong>${escape(title)}</strong><span>${escape(text)}</span></li>`
        )
        .join("");

const FEATURE_ICONS = {
    setup: '<path d="M4 7h16M4 17h16M8 4v6m8 4v6"/>',
    flash: '<path d="m13 2-9 12h7l-1 8 10-13h-7z"/>',
    watch: '<path d="M2 12h4l3-8 6 16 3-8h4"/>',
    debug: '<path d="M5 4v16l15-8z"/><path d="M2 4v16"/>',
    peripherals:
        '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4m6-4v4M9 18v4m6-4v4M2 9h4m-4 6h4m12-6h4m-4 6h4"/>',
    cubemx: '<path d="m12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
    data: '<path d="M4 4h16v16H4zM8 8h8M8 12h4M8 16h6"/>',
    history: '<path d="M3 11a9 9 0 1 1 2 7M3 4v7h7m2-5v6l4 2"/>',
    window: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/>',
    hidden: '<path d="m3 3 18 18M10 5c5-1 10 7 10 7l-3 4M6 6l-4 6s5 8 11 7m-3-9a3 3 0 0 0 4 4"/>',
    export: '<path d="M12 3v12m-4-4 4 4 4-4M4 16v5h16v-5"/>',
    record: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>'
};

const featureIcon = (id) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${FEATURE_ICONS[id]}</svg>`;

// Matched data, history and window rows make the two modes directly comparable.
function modeCard(prefix, lang, card, index) {
    const facts = card.facts
        .map(
            ([label, value, text], i) =>
                `<div><dt>${featureIcon(["data", "history", "window"][i])}${escape(label)}</dt><dd><strong>${escape(value)}</strong><span>${escape(text)}</span></dd></div>`
        )
        .join("");
    return `<article class="mode-card mode-${card.kind}" data-reveal style="--i:${index}"><div class="mode-shot shot-frame">${still(prefix, lang, card.shot, card.alt)}</div>
<div class="mode-copy"><header><h4>${escape(card.name)}</h4><p class="mode-fit">${escape(card.fit)}</p></header><p class="mode-rate"><strong>${escape(card.rate)}</strong><span>${escape(card.rateNote)}</span></p><dl class="mode-facts">${facts}</dl></div></article>`;
}

function silentSampling(silent) {
    return `<aside class="mode-silent" aria-labelledby="silent-title" data-reveal data-ambient><div><h4 id="silent-title">${escape(silent.title)}<span>${escape(silent.scope)}</span></h4><p>${escape(silent.text)}</p></div><ol class="silent-flow">${silent.steps.map((step, i) => `<li>${featureIcon(["hidden", "record", "export"][i])}<span>${escape(step)}</span></li>`).join("")}</ol></aside>`;
}

// One mark per target state: a free-running trace, the debugger's Continue, a breakpoint.
const STATE_ICONS = [
    '<path d="M2 12c2.5 0 2.5-7 5-7s2.5 14 5 14 2.5-14 5-14 2.5 7 5 7" pathLength="1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    '<path d="M4 4v16" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><path d="M9 4.5v15l11-7.5z" fill="currentColor"/>',
    '<circle cx="12" cy="12" r="7" fill="currentColor"/>'
];

// The three target states, each its own clip, alternating sides along a rail.
function samplingStates(c, prefix, lang, states) {
    const rows = states.items
        .map(
            (item, i) =>
                `<li class="state state-${i + 1}"><div class="state-copy" data-reveal data-ambient><span class="state-mark" aria-hidden="true"><svg viewBox="0 0 24 24">${STATE_ICONS[i]}</svg></span><p class="state-index">${String(i + 1).padStart(2, "0")}</p><h4>${escape(item.name)}</h4><p class="state-tag">${escape(item.tag)}</p><p class="state-text">${escape(item.text)}</p></div>
<div class="state-clip">${clip(c, prefix, lang, item.id, item.alt)}</div></li>`
        )
        .join("");
    return `<ol class="states">${rows}</ol>`;
}

// The type stills, tiled in two columns split where their heights balance, so nothing needs a click.
function typeGrid(prefix, lang, gallery) {
    const heights = gallery.map((item) => timeline[item.id][lang].height + 140);
    const total = heights.reduce((sum, height) => sum + height, 0);
    let split = 1;
    let best = Infinity;
    for (let k = 1, left = 0; k < gallery.length; k++) {
        left += heights[k - 1];
        if (Math.abs(total - 2 * left) < best) [best, split] = [Math.abs(total - 2 * left), k];
    }
    const card = (item, i) =>
        `<li class="type-card" data-reveal style="--i:${i % 3}"><h4>${escape(item.name)}</h4><p>${escape(item.text)}</p><div class="shot-frame">${still(prefix, lang, item.id, item.alt)}</div></li>`;
    const column = (items, offset) =>
        `<ul class="type-col">${items.map((item, i) => card(item, i + offset)).join("")}</ul>`;
    return `<div class="type-grid">${column(gallery.slice(0, split), 0)}${column(gallery.slice(split), 1)}</div>`;
}

// The sampling chapter groups scenarios, target states, variable types and plotting.
function samplingZone(c, prefix, lang, section) {
    const { zone } = section;
    const { modes, states, types, chart } = zone;
    const partHead = (part) =>
        `<header class="part-head" data-reveal><h3>${escape(part.title)}</h3><p>${escape(part.lead)} ${guide(lang, part.id === "waveform" ? "waveform" : "variables")}</p></header>`;
    const stats = zone.stats
        .map(
            ([value, label], i) =>
                `<li data-reveal style="--i:${i}"><strong>${escape(value)}</strong><span>${escape(label)}</span></li>`
        )
        .join("");
    const features = chart.features
        .map(
            ([title, text], i) =>
                `<li data-reveal style="--i:${i % 3}"><strong>${escape(title)}</strong><span>${escape(text)}</span></li>`
        )
        .join("");
    const shots = chart.shots
        .map(
            (shot, i) =>
                `<figure class="chart-shot" data-reveal style="--i:${i}"><div class="shot-frame">${still(prefix, lang, shot.id, shot.alt)}</div></figure>`
        )
        .join("");
    return `<section class="chapter zone zone-sampling" id="${section.id}"><div class="zone-bg" aria-hidden="true"></div>
<div class="wrap zone-intro"><header class="zone-head"><h2 data-reveal>${escape(zone.title)}</h2></header>${scopeTrace()}<ul class="zone-stats">${stats}</ul></div>
<div class="zone-part" id="${modes.id}"><div class="wrap">${partHead(modes)}<div class="mode-cards">${modes.cards.map((card, i) => modeCard(prefix, lang, card, i)).join("")}</div>${silentSampling(modes.silent)}</div></div>
<div class="zone-part" id="${states.id}"><div class="wrap">${partHead(states)}${samplingStates(c, prefix, lang, states)}</div></div>
<div class="zone-part" id="${types.id}"><div class="wrap">${partHead(types)}${typeGrid(prefix, lang, types.gallery)}</div></div>
<div class="zone-part" id="${chart.id}"><div class="wrap">${partHead(chart)}<div class="chapter-body wide-body">${clip(c, prefix, lang, "waveform", chart.alt)}</div><ul class="feature-grid">${features}</ul><div class="chart-shots">${shots}</div></div></div>
</section>`;
}

function agentDetail(agent, prefix) {
    const clients = agentClients
        .map(
            ([id, name]) =>
                `<li><img src="${prefix}assets/clients/${id}.svg" width="40" height="40" alt="" loading="lazy" decoding="async"><span>${escape(name)}</span></li>`
        )
        .join("");
    const cards = agent.groups
        .map(([id, title, text, members]) => {
            const tools = members.flatMap((member) => mcpTools[member]);
            const capabilities = members.map((member) => agent.capabilities.find(([key]) => key === member));
            return `<article class="capability-card capability-${id}"><header><span class="capability-icon">${featureIcon(id)}</span><span class="capability-count">${tools.length} ${escape(agent.toolsLabel)}</span></header><h4>${escape(title)}</h4><p>${escape(text)}</p><ul class="capability-tags">${capabilities.map(([, name]) => `<li>${escape(name)}</li>`).join("")}</ul><details class="capability-tools"><summary>${escape(agent.detailsLabel)}<span aria-hidden="true">+</span></summary>${capabilities.map(([key, name, description]) => `<div class="capability-tool-group"><h5>${escape(name)}</h5><p>${escape(description)}</p><ul>${mcpTools[key].map((tool) => `<li><code>${escape(tool)}</code></li>`).join("")}</ul></div>`).join("")}</details></article>`;
        })
        .join("");
    return `<div class="agent-detail"><section class="agent-clients" aria-labelledby="agent-clients-title"><h3 id="agent-clients-title">${escape(agent.clientsTitle)}</h3><ul class="client-logos">${clients}</ul><p class="support-note">${escape(agent.clientList)}</p></section>
<section class="agent-capabilities" aria-labelledby="agent-capabilities-title"><h3 id="agent-capabilities-title">${escape(agent.capabilitiesTitle)}</h3><div class="capability-grid">${cards}</div></section></div>`;
}

// motion.js turns the grid into a deck that scrolling moves through: cards wait stacked on the right, pass through
// the middle, and settle stacked on the left. Without it the cards stay a plain grid.
function toolsChapter(c, prefix, lang) {
    const tools = c.tools;
    const cards = tools.items
        .map(
            (tool, i) =>
                `<article class="tool" id="${tool.id}" data-card style="--i:${i}"><div class="tool-copy"><h3>${escape(tool.title)}</h3><p class="tool-lead">${escape(tool.lead)} ${guide(lang, tool.id === "peripheral" ? "peripherals" : "flash-debug")}</p></div>${clip(c, prefix, lang, tool.id, tool.alt)}</article>`
        )
        .join("");
    const dots = tools.items
        .map((tool, i) => `<button type="button" data-dot="${i}" aria-label="${escape(tool.title)}"><i></i></button>`)
        .join("");
    return `<section class="chapter tools" id="${tools.id}"><div class="wrap"><header class="chapter-head" data-reveal><h2>${escape(tools.title)}</h2><p>${escape(tools.lead)}</p></header></div>
<div class="tool-track" data-deck style="--count:${tools.items.length}"><div class="tool-deck"><div class="wrap"><div class="tool-grid">${cards}</div><div class="deck-dots" role="group" aria-label="${escape(tools.title)}">${dots}</div></div></div></div></section>`;
}

// The first image is a single still of the real UI.
function heroVisual(c, prefix, lang) {
    const { width, height } = timeline.hero;
    const { src, srcset } = heroSources(prefix, lang);
    return `<figure class="hero-visual"><div class="hero-scene" data-hero-scene><div class="hero-glow" aria-hidden="true"></div><div class="hero-card" data-hero-card style="--shot:${width} / ${height}; --shot-narrow:${width} / ${height}"><a href="${src}"><picture><img src="${src}" srcset="${srcset}" sizes="${heroSizes}" width="${width * 2}" height="${height * 2}" alt="${escape(c.heroAlt)}" fetchpriority="high"></picture></a></div></div></figure>`;
}

function heroCopy(c, links, demo) {
    const letters = [..."EmberProbe"].map((letter, i) => `<span style="--i:${i}">${letter}</span>`).join("");
    return `<div class="hero-copy"><h1><span class="visually-hidden">EmberProbe</span><span class="title-letters" aria-hidden="true">${letters}</span></h1><p class="subtitle" data-reveal style="--i:3">${escape(c.subtitle)}</p>
<div class="hero-actions" data-reveal style="--i:5"><a class="button primary" href="./install/">${escape(c.install)}</a><a class="button" href="${links.marketplace}">${escape(c.marketplace)}</a><a href="${demo}" class="button tour-link">${c.tour}</a><a class="button clips-link" href="#config">${c.watchClips}</a></div><p class="media-note">${c.mediaNote}</p></div>`;
}

function home(lang, version) {
    const c = content[lang];
    const prefix = lang === "en" ? "../" : "./";
    const demo = "./demo/";
    const contents = [...c.chapters, c.tools].flatMap((item) => {
        const itemLink = `<a href="#${item.id}">${escape(item.nav)}</a>`;
        if (item.zone) return [itemLink, `<a href="#waveform">${escape(item.zone.chart.title)} · FFT</a>`];
        return [itemLink];
    });
    return `${head(lang, prefix)}<body>
<a class="skip" href="#main">${c.skip}</a>
<header class="header"><div class="wrap header-row"><a class="brand" href="${lang === "en" ? "./" : prefix}"><img src="${prefix}assets/icon.png" width="24" height="24" alt="">EmberProbe</a>
<nav aria-label="${c.navLabel}"><i class="nav-marker" aria-hidden="true"></i>${[...c.chapters, c.tools].map((s) => `<a href="#${s.id}">${s.nav}</a>`).join("")}</nav>
<div class="header-links"><details class="contents"><summary>${c.menu}</summary><div>${contents.join("")}<a href="#rtt">RTT</a><a href="${lang === "en" ? links.docsEn : links.docs}">${lang === "en" ? "Documentation" : "用户指南"}</a></div></details><a data-language href="${lang === "en" ? "../" : "./en/"}" lang="${lang === "en" ? "zh-CN" : "en"}">${c.language}</a><a href="${links.github}">GitHub</a></div></div><i class="scroll-progress" aria-hidden="true"></i></header>
<main id="main">
<section class="hero" data-hero><div class="hero-grid" aria-hidden="true"><i class="hero-grid-light"></i></div><div class="wrap hero-row">${heroCopy(c, links, demo)}${heroVisual(c, prefix, lang)}</div></section>
${c.chapters.map((section) => (section.zone ? samplingZone(c, prefix, lang, section) : chapter(c, prefix, lang, section))).join("\n")}
${toolsChapter(c, prefix, lang)}
</main>
<footer class="footer"><div class="wrap footer-row"><p>EmberProbe v${escape(version)}</p>
<nav aria-label="${c.projectLabel}"><a href="${lang === "en" ? links.docsEn : links.docs}">${lang === "en" ? "Documentation" : "用户指南"}</a><a href="${links.github}">${c.source}</a><a href="${links.github}/releases">${c.releases}</a><a href="${links.github}/issues">${c.issues}</a><a href="${links.github}/blob/master/LICENSE">${c.license}</a><a href="${prefix}credits.txt">Credits</a></nav></div></footer>
</body></html>`;
}

// Static language routes also work without script. Legacy ?lang links still work in demo.js.
function demoPage(lang = "zh") {
    const c = content[lang];
    const names = [
        "htmlLang",
        "demoTitle",
        "back",
        "simulation",
        "language",
        "reset",
        "tourTitle",
        "tourExit",
        "tourResume",
        "tourPreparing",
        "tourSkip",
        "tourNext",
        "tourNextChapter",
        "tourChapterDone",
        "tourAllDone",
        "mobileHint",
        "mobileLink",
        "loadEditor",
        "tourError",
        "retry",
        "skipped",
        "tourPartial"
    ];
    const translations = Object.fromEntries(
        Object.entries(content).map(([key, value]) => [
            key,
            Object.fromEntries(names.map((name) => [name, value[name]]))
        ])
    );
    const prefix = lang === "en" ? "../../" : "../";
    const alternate = lang === "en" ? "../../demo/" : "../en/demo/";
    return `${head(lang, prefix, true)}<body class="demo-page tour-static" data-lang="${lang}"><header class="demo-header"><a class="brand" id="demo-back" href="../"><img src="${prefix}assets/icon.png" width="24" height="24" alt="">EmberProbe<span id="back-label">${c.back}</span></a><span id="simulation-label">${c.simulation}</span><div><button type="button" id="tour-resume">${c.tourResume}</button><a id="demo-language" href="${alternate}">${c.language}</a><button type="button" id="reset-demo">${c.reset}</button></div></header><main><aside class="tour" aria-labelledby="tour-heading"><div class="tour-head"><h1 id="tour-heading">${c.tourTitle}</h1><button type="button" id="tour-exit">${c.tourExit}</button></div><p class="visually-hidden" role="status" id="tour-status"></p><ol id="tour-chapters"></ol></aside><div class="mobile-note"><p id="mobile-hint">${c.mobileHint}</p><a id="mobile-link" href="../#config">${c.mobileLink}</a> <button id="load-editor" class="tour-button" hidden>${c.loadEditor}</button></div><div class="editor-stage" id="editor-stage"><div class="editor-scroll" role="region" aria-label="${c.simulation}" tabindex="0"><iframe id="demo-editor" title="${c.demoTitle}" allow="clipboard-write"></iframe></div><div class="tour-layer" aria-hidden="true"><i id="tour-spot" hidden></i></div><p class="tour-wait" id="tour-preparing">${c.tourPreparing}</p></div><p class="tour-fallback">${c.noScript} <a href="../#config">${c.mobileLink}</a> · <a href="${alternate}">${c.language}</a></p></main><script type="application/json" id="demo-translations">${JSON.stringify(translations)}</script></body></html>`;
}

function installPage(lang = "zh") {
    const c = content[lang];
    const isEn = lang === "en";
    const prefix = isEn ? "../../" : "../";
    const canonical = origin + (isEn ? "en/install/" : "install/");
    const switchHref = isEn ? "../../install/" : "../en/install/";
    const switchLang = isEn ? "zh-CN" : "en";
    return `<!doctype html><html lang="${c.htmlLang}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(c.installTitle)}</title><meta name="description" content="${escape(c.installDescription)}">
<meta name="theme-color" content="#ffffff"><link rel="icon" href="${prefix}assets/icon.png">
<link rel="canonical" href="${canonical}">
<meta name="robots" content="noindex">
<link rel="preload" as="font" type="font/woff2" href="${prefix}assets/fonts/inter.woff2" crossorigin>
<link rel="stylesheet" href="${prefix}assets/site.css"><script src="${prefix}assets/install.js" defer></script></head>
<body class="install-page"><main class="install-card"><header class="install-top"><a class="brand" href="../"><img src="${prefix}assets/icon.png" width="24" height="24" alt="">EmberProbe</a><a class="install-lang" href="${switchHref}" lang="${switchLang}">${escape(c.language)}</a></header>
<h1 data-attempt="${escape(c.installAttempt)}">${escape(c.installHeading)}</h1>
<p class="install-lead">${escape(c.installLead)}</p>
<div class="install-actions"><a id="install-open" class="button primary" href="${escape(links.install)}">${escape(c.install)}</a><a class="button" href="${links.marketplace}">${escape(c.marketplace)}</a><a class="button" href="${links.vsx}">Open VSX</a></div>
<div class="install-command"><p>${escape(c.installCommandHint)}</p><code>ext install ${escape(extensionId)}</code></div>
<p class="install-foot"><a href="../">${escape(c.back)}</a></p></main></body></html>`;
}

module.exports = { home, demoPage, installPage, origin };
