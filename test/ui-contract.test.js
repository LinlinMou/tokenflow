import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

// Minimal DOM stub: enough for the pure render helpers we want to exercise.
// app.js is an IIFE that boots on load, so we only assert on its source-level
// contracts plus the static HTML/CSS that the renderers depend on.
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const apiPage = readFileSync(new URL('../public/api.html', import.meta.url), 'utf8');

test('index.html exposes every element id app.js looks up', () => {
  const ids = new Set();
  for (const match of html.matchAll(/\sid="([^"]+)"/g)) ids.add(match[1]);

  const missing = [];
  for (const match of js.matchAll(/\$\("([^"]+)"\)/g)) {
    if (!ids.has(match[1])) missing.push(match[1]);
  }
  assert.deepEqual(missing, [], `app.js looks up ids the HTML does not define: ${missing.join(', ')}`);
});

test('every css class app.js creates has a rule in styles.css', () => {
  const created = new Set();
  for (const match of js.matchAll(/\bel\(\s*"[a-z0-9]+"\s*,\s*"([^"]+)"/gi)) {
    for (const cls of match[1].split(/\s+/)) if (cls) created.add(cls);
  }
  // Classes this change introduced that app.js builds at runtime.
  const createdByJs = ['media-title', 'media-item', 'media-label', 'media-value', 'usage-warning'];
  for (const cls of createdByJs) {
    assert.ok(created.has(cls), `app.js never creates .${cls}`);
  }

  // Authored in index.html instead of being built by app.js.
  const authoredInHtml = ['media-strip'];
  for (const cls of authoredInHtml) {
    assert.ok(html.includes(cls), `index.html has no .${cls}`);
  }

  for (const cls of [...createdByJs, ...authoredInHtml]) {
    assert.ok(css.includes(`.${cls}`), `styles.css has no rule for .${cls}`);
  }
});

test('chrome text removed on request stays removed', () => {
  // These were deliberately deleted: the masthead retention note, the proxy
  // address bar with its copy button, and the footer usageNote line. Guard
  // against them (and their now-dead wiring) creeping back in.
  for (const marker of ['masthead-sub', 'retention-note', 'proxy-button', 'proxy-url',
    'copy-action', 'footer-note']) {
    assert.ok(!html.includes(marker), `index.html still contains ${marker}`);
    assert.ok(!css.includes(`.${marker}`), `styles.css still styles .${marker}`);
    assert.ok(!js.includes(marker), `app.js still references ${marker}`);
  }

  // The proxy address is no longer displayed anywhere in the panel, so the
  // front end has no reason to call /api/config.
  assert.ok(!js.includes('/api/config'), 'app.js should not call /api/config');
  assert.ok(!js.includes('copyText'), 'clipboard helper was removed with the copy button');
});

test('no inline event handlers and no external resources', () => {
  assert.doesNotMatch(html, /\son[a-z]+\s*=\s*"/i);
  assert.doesNotMatch(html, /(src|href)="https?:\/\//i);
  assert.doesNotMatch(css, /url\(\s*['"]?https?:\/\//i);
});

test('the API reference page reuses the dashboard stylesheet and tokens', () => {
  // Same shell as the dashboard: shared stylesheet, no page-private CSS.
  assert.match(apiPage, /<link rel="stylesheet" href="\/styles\.css">/);
  assert.ok(!apiPage.includes('<style'), 'api.html should not carry its own style block');

  // Same rules as every other page: no inline handlers, no external resources.
  assert.doesNotMatch(apiPage, /\son[a-z]+\s*=\s*"/i);
  assert.doesNotMatch(apiPage, /(src|href)="https?:\/\//i);

  // Every class the page uses must exist either in the shared stylesheet or as
  // a theme/state hook the page wires itself.
  const used = new Set();
  for (const match of apiPage.matchAll(/class="([^"]+)"/g)) {
    for (const cls of match[1].split(/\s+/)) if (cls) used.add(cls);
  }
  const shared = ['page-grain', 'skip-link', 'masthead', 'masthead-main', 'brand', 'brand-mark',
    'brand-copy', 'wordmark', 'wordmark-dot', 'brand-kicker', 'live-status', 'live-dot',
    'live-label', 'live-sep', 'live-time', 'masthead-actions', 'theme-switch', 'page-shell',
    'api-section', 'section-head', 'section-title', 'kicker', 'section-deck', 'window-stamp',
    'api-index', 'panel', 'api-panel', 'panel-head', 'panel-title', 'panel-desc', 'panel-count',
    'is-post', 'is-sse', 'api-body', 'api-lede', 'api-cols', 'micro-label', 'api-field-label',
    'api-params', 'api-note', 'api-sample-wrap', 'api-sample', 'api-curl',
    'site-footer', 'footer-bottom'];
  const missing = shared.filter((cls) => !used.has(cls));
  assert.deepEqual(missing, [], `api.html stopped using: ${missing.join(', ')}`);

  // Anything the page styles beyond the shared components must be defined.
  // `js-base` is a script hook rather than a styling class, so it needs no rule.
  const hooksWithoutCss = new Set(['is-post', 'is-sse', 'js-base']);
  for (const cls of used) {
    if (shared.includes(cls) || hooksWithoutCss.has(cls)) continue;
    assert.ok(css.includes(`.${cls}`), `api.html uses .${cls} with no rule in styles.css`);
  }

  // Theme state is shared with the dashboard via the same localStorage key.
  assert.match(apiPage, /tokenflow-theme/);
  // The example URLs are filled from the current origin, never hard-coded elsewhere.
  assert.match(apiPage, /js-base/);
  assert.match(apiPage, /window\.location\.origin/);
});

test('the API page footer is a bare copyright line, like the 404 page', () => {
  // Removed on request: the footer brand block and the version / retention /
  // database / uptime stats. The dashboard keeps them; this page must not.
  for (const marker of ['footer-top', 'footer-brand', 'footer-mark', 'footer-wordmark',
    'footer-tagline', 'footer-stats', 'health-dot', 'api-footer-']) {
    assert.ok(!apiPage.includes(marker), `api.html still contains ${marker}`);
  }

  // The footer is exactly one line of copyright text.
  const footer = apiPage.slice(apiPage.indexOf('<footer'));
  assert.match(footer, /<div class="footer-bottom">\s*<p>© 2026 TokenFlow<\/p>\s*<\/div>/);
  assert.ok(!footer.includes('<dt>'), 'footer still carries a stats column');

  // With the stats gone the page has no reason to call /api/health at all.
  // (A curl *example* in the docs mentions the path; the page itself must not
  // issue any request.)
  assert.ok(!apiPage.includes('fetch('), 'api.html should not issue any request');
  assert.ok(!apiPage.includes('formatUptime'), 'uptime formatter was removed with the stats');
});

test('media strip stays hidden until there is media usage', () => {
  assert.match(html, /id="media-strip"[^>]*hidden/);
  assert.match(js, /if \(!entries\.length\) \{\s*strip\.hidden = true;/);
  assert.match(css, /\.media-strip\[hidden\]\s*\{\s*display:\s*none;/);
});

test('the dashboard links to the media ledger page', () => {
  // The persistent entry is a mid-page jump card, not masthead chrome and not
  // an underlined text link: the whole card is the affordance.
  assert.match(html, /class="page-jump"/);
  assert.match(html, /href="\/media"/);
  assert.match(css, /\.page-jump\s*\{/);
  assert.match(css, /\.page-jump-go\s*\{/);
  assert.match(css, /\.page-jump:hover \.page-jump-go/);
  // The jump must live below the fold: the masthead carries no /media link,
  // and app.js builds no strip link of its own.
  const masthead = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.ok(!masthead.includes('/media'), 'masthead must not link to /media');
  assert.ok(!js.includes('/media'), 'app.js should not build its own jump link');
});

test('the masthead never grows page-entry links; new pages get jump cards', () => {
  // 移动端顶栏一折行就变两行——页面入口一律放页尾/页中跳转卡（见 CONTRACT.md）。
  const masthead = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  for (const entry of ['/media', '/chat']) {
    assert.ok(!masthead.includes(`href="${entry}`), `masthead must not link to ${entry}`);
  }
  // The chat page's entry is a jump card beside the media one.
  assert.match(html, /<a class="page-jump" href="\/chat\/">/);
  assert.match(html, /和任意厂商的模型对话/);
});

test('the media page returns to the overview via a jump card, not masthead chrome', () => {
  const mediaPage = readFileSync(new URL('../public/media.html', import.meta.url), 'utf8');
  // The return entry is its own card at the end of the page, styled by the
  // shared component with the overview accent.
  assert.match(mediaPage, /class="page-jump page-jump-overview"/);
  assert.match(mediaPage, /href="\/"/);
  assert.match(css, /\.page-jump-overview\s*\{/);
  // No permanent masthead button: the masthead keeps only refresh + theme.
  const masthead = mediaPage.slice(mediaPage.indexOf('<header'), mediaPage.indexOf('</header>'));
  assert.ok(!masthead.includes('masthead-link'), 'media masthead must not carry a page link');
  assert.ok(!masthead.includes('用量总览'), '用量总览 must not live in the media masthead');
});

test('the media ledger page reuses the dashboard shell and tokens', () => {
  const mediaPage = readFileSync(new URL('../public/media.html', import.meta.url), 'utf8');
  const mediaJs = readFileSync(new URL('../public/media.js', import.meta.url), 'utf8');

  // Same shell as the dashboard: shared stylesheet, no page-private CSS block.
  assert.match(mediaPage, /<link rel="stylesheet" href="\/styles\.css">/);
  assert.match(mediaPage, /<script src="\/media\.js" defer><\/script>/);
  assert.ok(!mediaPage.includes('<style'), 'media.html should not carry its own style block');

  // Same rules as every other page: no inline handlers, no external resources.
  assert.doesNotMatch(mediaPage, /\son[a-z]+\s*=\s*"/i);
  assert.doesNotMatch(mediaPage, /(src|href)="https?:\/\//i);
  assert.doesNotMatch(mediaJs, /(src|href)\s*=\s*['"]https?:\/\//i);

  // Theme state is shared with the dashboard via the same localStorage key.
  assert.match(mediaPage, /tokenflow-theme/);
  // The page links back to the main dashboard.
  assert.match(mediaPage, /href="\/"/);

  // Every id the page script looks up must exist in the markup.
  const ids = new Set();
  for (const match of mediaPage.matchAll(/\sid="([^"]+)"/g)) ids.add(match[1]);
  const missingIds = [];
  for (const match of mediaJs.matchAll(/\$\("([^"]+)"\)/g)) {
    if (!ids.has(match[1])) missingIds.push(match[1]);
  }
  assert.deepEqual(missingIds, [], `media.js looks up ids the HTML does not define: ${missingIds.join(', ')}`);

  // Every class the page script creates must have a rule in the shared stylesheet.
  const created = new Set();
  for (const match of mediaJs.matchAll(/\b(?:el|svgEl)\(\s*"[a-z0-9]+"\s*,\s*\{\s*class:\s*"([^"]+)"/gi)) {
    for (const cls of match[1].split(/\s+/)) if (cls) created.add(cls);
  }
  for (const match of mediaJs.matchAll(/\bel\(\s*"[a-z0-9]+"\s*,\s*"([^"]+)"/gi)) {
    for (const cls of match[1].split(/\s+/)) if (cls) created.add(cls);
  }
  // State hooks applied with classList rather than constructor classes.
  const hooksWithoutCss = new Set(['is-below', 'is-error', 'is-success', 'is-healthy', 'is-unhealthy', 'is-visible']);
  const missingClasses = [];
  for (const cls of created) {
    if (hooksWithoutCss.has(cls)) continue;
    assert.ok(css.includes(`.${cls}`), `media.js creates .${cls} with no rule in styles.css`);
  }

  // Every class used in the markup must exist in the shared stylesheet too.
  const used = new Set();
  for (const match of mediaPage.matchAll(/class="([^"]+)"/g)) {
    for (const cls of match[1].split(/\s+/)) if (cls) used.add(cls);
  }
  for (const cls of used) {
    if (hooksWithoutCss.has(cls)) continue;
    assert.ok(css.includes(`.${cls}`), `media.html uses .${cls} with no rule in styles.css`);
  }

  // The page fetches exactly the media endpoint it documents.
  assert.match(mediaJs, /\/api\/media/);
  assert.ok(!mediaJs.includes('/api/overview'), 'media.js should read the media endpoint, not the overview');
});


test('usage note renders as an amber warning, never as an error', () => {
  // The warning is keyed on usageNote; the error badge is keyed on status.
  assert.match(js, /if \(item\.usageNote\) \{/);
  assert.match(js, /status-badge" \+ \(item\.status >= 400 \? " is-error" : ""\)/);
  assert.match(css, /\.usage-warning\s*\{[^}]*color:\s*var\(--warning\)/);
});

test('TTFT: own column, TPS counts decode time only, badge colors by threshold', () => {
  // The request table carries a 首字 column keyed for the TTFT badge.
  assert.match(html, /id="column-ttft"/);
  // TPS for streamed requests divides by (total - TTFT); non-stream keeps total.
  assert.match(js, /outputTokens \/ denominator \* 1000/);
  assert.match(js, /decode >= latency \* 0\.05/);
  // The badge only shows for successful streamed requests; non-stream and
  // error rows get a gray 不适用 badge in the same chip style.
  assert.match(js, /if \(item\.stream && item\.ttfbMs !== null && !hasError\) \{/);
  assert.match(js, /"status-badge ttft-badge is-na"/);
  assert.match(css, /\.ttft-badge\.is-na\s*\{[^}]*color:\s*var\(--ink-faint\)/);
  assert.match(css, /\.ttft-badge\.is-na \.status-dot\s*\{[^}]*background:\s*var\(--ink-muted\)/);
  // Badge levels: green within 10s, yellow 10-30s, red at 30s+.
  assert.match(js, /ttfbMs < 10_000 \? "is-fast" : ttfbMs < 30_000 \? "is-mid" : "is-slow"/);
  assert.match(css, /\.ttft-badge\.is-mid\s*\{[^}]*color:\s*var\(--warning\)/);
  assert.match(css, /\.ttft-badge\.is-slow\s*\{[^}]*color:\s*var\(--danger\)/);
  // Small-width record cards park the badge in the bottom-right corner.
  assert.match(css, /"status \. \. ttft"/);
});

test('refresh motion: numbers roll and the tide waves in from the right', () => {
  // Rolled numbers remember their previous value per logical slot, because the
  // DOM is rebuilt on every refresh.
  assert.match(js, /const rolledNumbers = new Map\(\)/);
  assert.match(js, /function rollNumber\(node, key, to, render, exactText\)/);
  for (const slot of ['hero.total', 'metric.input', 'metric.ratio', 'metric.requests',
    'cum.total', 'cum.visits.24h', 'cum.visits.total', 'spark.peak']) {
    assert.ok(js.includes(`"${slot}"`), `no roll slot for ${slot}`);
  }
  // Counter strings beyond Number precision must land exactly on the last frame.
  assert.match(js, /exactText === undefined \|\| exactText === null \? render\(numericTo\) : exactText/);

  // Sparkline roll-in: the curve draws itself from left to right, exactly once
  // per site entry. The line is fully visible by default; the dash offset is
  // applied only at play time, inside the visibility gate, and is cleared when
  // the draw finishes. No clip/mask is involved.
  assert.doesNotMatch(js, /spark-tide-clip/);
  assert.doesNotMatch(js, /spark-rise-clip/);
  assert.doesNotMatch(js, /spark-line-clip/);
  assert.doesNotMatch(js, /spark-wave-clip/);
  assert.match(js, /strokeDashoffset/);
  assert.match(js, /getTotalLength/);
  assert.match(js, /cubic-bezier\(0\.16, 0\.84, 0\.24, 1\)/);
  assert.match(js, /!state\.spark\.drawn/);
  assert.match(js, /state\.spark\.drawn = true/);
  assert.doesNotMatch(js, /spark\.lastPath/);

  // 默认显示: outside the play callback the line carries no dash styles at all.
  const sparkBody = js.slice(js.indexOf('function buildSparkline'), js.indexOf('function smoothPath'));
  const dashApplyAt = sparkBody.indexOf('line.style.strokeDashoffset');
  const gateAt = sparkBody.indexOf('whenSeenOnceAttached(svg');
  assert.ok(gateAt >= 0, 'visibility gate missing');
  assert.ok(dashApplyAt > gateAt, 'dash offset must only be applied when the entrance plays');

  // Tide entrance: the oldest hour leads, the wave travels right.
  assert.match(js, /delay: index \* step/);
  assert.doesNotMatch(js, /delay: \(bucketCount - 1 - index\) \* step/);
  assert.match(js, /fill: "backwards"/);
  // Refreshes morph from the previous heights instead of re-waving.
  assert.match(js, /state\.chart\.lastHeights/);
  assert.match(js, /scaleY\("\s*\+ \(previous \/ height\)/);

  // Bars scale from their own baseline, not the SVG origin, and hold a
  // pre-wave state while waiting to scroll into view.
  assert.match(css, /\.chart-bar\s*\{[^}]*transform-box:\s*fill-box/);
  assert.match(css, /\.chart-bar\s*\{[^}]*transform-origin:\s*bottom/);
  assert.match(css, /\.chart-bar\.is-wave-pending\s*\{[^}]*opacity:\s*0\.2/);

  // Everything animated is gated on visibility via a shared observer.
  assert.match(js, /new IntersectionObserver\(handleSeen, \{ threshold: 0\.05 \}\)/);
  assert.match(js, /function whenSeen\(node, play\)/);
  assert.match(js, /whenSeenOnceAttached\(svg, function \(\)/);
  assert.match(js, /is-wave-pending/);
  const rollBody = js.slice(js.indexOf('function rollNumber'), js.indexOf('function animateWidth'));
  assert.match(rollBody, /whenSeenOnceAttached/);

  // The observer's first report may be "not intersecting" (chart below the
  // fold): the pending play must survive it, or the bars stay invisible.
  const seenBody = js.slice(js.indexOf('function handleSeen'), js.indexOf('function isNodeInViewport'));
  assert.match(seenBody, /if \(!entry\.isIntersecting\) continue;/);
  assert.match(seenBody, /!entry\.target\.isConnected/);
  // Elements already on screen play immediately, not on the observer's schedule.
  assert.match(js, /function isNodeInViewport\(node\)/);
  assert.match(js, /if \(isNodeInViewport\(node\)\) \{\s*requestAnimationFrame\(function \(\) \{ play\(\); \}\);/);

  // Every animated path respects prefers-reduced-motion.
  assert.match(js, /function prefersReducedMotion\(\)/);
  assert.match(rollBody, /prefersReducedMotion\(\)/);
  const chartBody = js.slice(js.indexOf('const canAnimate'), js.indexOf('state.chart.lastHeights = hasData'));
  assert.match(chartBody, /!prefersReducedMotion\(\)/);
});

test('chat page reuses the shared stylesheet and keeps everything local', () => {
  const chatHtml = readFileSync(new URL('../public/chat.html', import.meta.url), 'utf8');
  const chatJs = readFileSync(new URL('../public/chat.js', import.meta.url), 'utf8');
  // Same rules as every other page: shared stylesheet, no inline handlers,
  // no external resources. The theme bootstrap ships inline (CSP allows it).
  assert.match(chatHtml, /<link rel="stylesheet" href="\/styles\.css">/);
  assert.doesNotMatch(chatHtml, /\son[a-z]+\s*=\s*"/i);
  assert.doesNotMatch(chatHtml, /(src|href)="https?:\/\//i);
  assert.match(chatHtml, /tokenflow-theme/);
  // Settings, share (upload/update), usage and import modals are all present.
  for (const id of ['settings-modal', 'share-modal', 'usage-modal', 'import-modal',
    'btn-settings-close', 'f-baseurl', 'f-key', 'f-protocol', 'f-model', 'f-ttl',
    'f-share-id', 'f-import-id']) {
    assert.ok(chatHtml.includes(`id="${id}"`), `chat.html has no #${id}`);
  }
  // Three provider protocols and the three local storage keys (settings,
  // conversations, cloud identifier history).
  for (const marker of ['openai', 'anthropic', 'gemini',
    'tfchat.settings.v1', 'tfchat.chats.v1', 'tfchat.uploads.v1']) {
    assert.ok(chatJs.includes(marker), `chat.js lacks ${marker}`);
  }
  // Streaming usage extraction feeds per-message chips and conversation totals.
  assert.match(chatJs, /extractStreamUsage/);
  assert.match(chatJs, /chatUsageTotals/);
  assert.match(chatJs, /include_usage: true/);
  // The shared masthead ports over with a one-click theme toggle on the site's
  // own tokenflow-theme key, synced live across tabs via storage events.
  assert.match(chatHtml, /id="theme-toggle"/);
  assert.match(chatHtml, /theme-color-meta/);
  assert.match(chatJs, /effectiveTheme/);
  assert.match(chatJs, /addEventListener\((['"])storage\1/);
  assert.match(chatJs, /matchMedia\('\(prefers-color-scheme: dark\)'\)|matchMedia\("\(prefers-color-scheme: dark\)"\)/);
  // Motion: message entrance, modal rise-in, and a reduced-motion guard.
  assert.match(css, /@keyframes chat-msg-in/);
  assert.match(css, /@keyframes chat-modal-in/);
  assert.match(css, /\.chat-msg\.is-entering \{[^}]*animation: chat-msg-in/);
  const chatMotionGuard = css.slice(css.lastIndexOf('prefers-reduced-motion'));
  assert.ok(chatMotionGuard.includes('.chat-msg.is-entering'), 'chat entrance animation needs a reduced-motion guard');
  assert.ok(chatMotionGuard.includes('.chat-modal'), 'chat modal animation needs a reduced-motion guard');
});

