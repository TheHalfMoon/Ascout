/**
 * Local-first Ascout Studio web bundle served exclusively from `127.0.0.1` over HTTP.
 * Uses only system/open fonts (`system-ui`, `ui-monospace`), strict class-based styling
 * (zero inline `style` attributes for `style-src 'self'` CSP compliance), and safe DOM APIs
 * (`createElement`, `textContent`, `replaceChildren`) — zero `innerHTML`, `eval`, or inline scripts.
 */

export const STUDIO_CSP_HEADER_VALUE =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export const STUDIO_INDEX_HTML = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Ascout Studio — Verify everything AI ships</title>
  <link rel="stylesheet" href="/studio.css" />
</head>
<body>
  <header class="topbar">
    <div class="brand-group">
      <span class="brand-mark">ASCOUT STUDIO</span>
      <span class="brand-tagline">Models propose. Evidence decides.</span>
    </div>
    <div class="topbar-controls">
      <div id="status-badges" class="badges"></div>
      <button id="theme-toggle-btn" type="button" class="btn-subtle" aria-label="Toggle color theme">Theme: Dark</button>
    </div>
  </header>
  <nav id="studio-nav" class="studio-nav container-nav" role="tablist" aria-label="Studio sections"></nav>
  <main id="app-root" class="container"></main>
  <script src="/studio.js"></script>
</body>
</html>
`;

export const STUDIO_CSS = `:root {
  --bg: #0b1017;
  --surface: #131b26;
  --surface-alt: #1a2433;
  --border: #2a374b;
  --text: #e6edf5;
  --muted: #8ea0b8;
  --accent: #38bdf8;
  --accent-soft: rgba(56, 189, 248, 0.14);
  --ok: #22c55e;
  --warn: #f59e0b;
  --fail: #ef4444;
  --shadow: 0 6px 20px rgba(0, 0, 0, 0.28);
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

html[data-theme="light"] {
  --bg: #f4f7fb;
  --surface: #ffffff;
  --surface-alt: #eef3f9;
  --border: #cbd5e1;
  --text: #0f172a;
  --muted: #475569;
  --accent: #0284c7;
  --accent-soft: rgba(2, 132, 199, 0.12);
  --ok: #15803d;
  --warn: #b45309;
  --fail: #b91c1c;
  --shadow: 0 4px 14px rgba(15, 23, 42, 0.08);
}

* { box-sizing: border-box; }

body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}

.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 24px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  gap: 12px;
  flex-wrap: wrap;
}

.brand-group { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; }
.brand-mark { font-weight: 700; letter-spacing: 0.08em; color: var(--accent); font-size: 0.96rem; }
.brand-tagline { color: var(--muted); font-size: 0.85rem; }
.topbar-controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.badges { display: flex; gap: 8px; flex-wrap: wrap; }

.badge {
  display: inline-block;
  padding: 2px 10px;
  border-radius: 999px;
  font-family: var(--font-mono);
  font-size: 0.77rem;
  border: 1px solid var(--border);
  background: var(--surface-alt);
}

.badge.ok { border-color: var(--ok); color: var(--ok); }
.badge.warn { border-color: var(--warn); color: var(--warn); }
.badge.fail { border-color: var(--fail); color: var(--fail); }
.badge.accent { border-color: var(--accent); color: var(--accent); }

.container-nav {
  max-width: 1180px;
  margin: 14px auto 0;
  padding: 0 20px;
}

.studio-nav {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.studio-nav.is-hidden,
.section-hidden {
  display: none;
}

.nav-tab {
  background: var(--surface);
  color: var(--muted);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 6px 14px;
  font-size: 0.84rem;
  font-weight: 600;
}

.nav-tab.active {
  background: var(--accent-soft);
  color: var(--accent);
  border-color: var(--accent);
}

.container {
  max-width: 1180px;
  margin: 18px auto 0;
  padding: 0 20px 56px;
  display: grid;
  gap: 20px;
}

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 18px 20px;
  box-shadow: var(--shadow);
}

.card h2 {
  margin: 0 0 12px;
  font-size: 1.06rem;
  font-weight: 600;
}

.pair-form {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 10px;
}

input[type="password"], input[type="text"], select, textarea {
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 8px 12px;
  font-family: var(--font-mono);
  font-size: 0.86rem;
}

input[type="password"], input[type="text"], select {
  min-width: 180px;
}

textarea.claims-editor {
  width: 100%;
  min-height: 180px;
  resize: vertical;
  line-height: 1.45;
  margin-bottom: 10px;
}

.kpi-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(145px, 1fr));
  gap: 12px;
  margin-bottom: 14px;
}

.kpi-tile {
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
}

.kpi-value {
  font-family: var(--font-mono);
  font-size: 1.12rem;
  font-weight: 700;
  word-break: break-word;
}

.filter-row {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  align-items: center;
  margin-bottom: 12px;
}

.pill-strip {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.severity-pill {
  font-family: var(--font-mono);
  font-size: 0.78rem;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--text);
}

.severity-pill.critical,
.severity-pill.high { border-color: var(--fail); color: var(--fail); }
.severity-pill.medium { border-color: var(--warn); color: var(--warn); }
.severity-pill.low { border-color: var(--muted); color: var(--muted); }
.severity-pill.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }

.copy-row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  margin-bottom: 8px;
}

.artifact-preview {
  margin-top: 12px;
  display: grid;
  gap: 10px;
}

.artifact-preview img {
  max-width: 100%;
  border-radius: 6px;
  border: 1px solid var(--border);
}

button {
  background: var(--surface-alt);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 7px 13px;
  cursor: pointer;
  font-family: var(--font-sans);
  font-weight: 600;
  font-size: 0.88rem;
}

button.primary {
  border-color: var(--accent);
  color: var(--accent);
}

button.btn-subtle {
  padding: 5px 11px;
  font-size: 0.8rem;
}

button:focus-visible,
input:focus-visible,
select:focus-visible,
textarea:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 16px;
}

.table-scroll {
  overflow-x: auto;
}

.table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.88rem;
}

.table th, .table td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}

.table th { color: var(--muted); font-weight: 600; font-size: 0.78rem; text-transform: uppercase; }
.mono { font-family: var(--font-mono); font-size: 0.83rem; word-break: break-word; }
.muted { color: var(--muted); font-size: 0.87rem; }

pre.detail-box {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 12px;
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: 0.81rem;
  white-space: pre-wrap;
  word-break: break-word;
}

.toolbar { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-bottom: 10px; }
.error-banner { color: var(--fail); font-family: var(--font-mono); font-size: 0.85rem; margin-top: 8px; }
.chip-list { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }

@media (prefers-reduced-motion: reduce) {
  * {
    scroll-behavior: auto;
    transition: none;
    animation: none;
  }
}
`;

export const STUDIO_JS = `(() => {
  "use strict";

  const root = document.getElementById("app-root");
  const badgesEl = document.getElementById("status-badges");
  const navEl = document.getElementById("studio-nav");
  const themeBtn = document.getElementById("theme-toggle-btn");
  let csrfToken = null;
  let allowExec = false;
  let activeTab = "all";
  let sectionNodes = [];

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function applyTheme(theme) {
    const normalized = theme === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", normalized);
    if (themeBtn) {
      themeBtn.textContent = normalized === "light" ? "Theme: Light" : "Theme: Dark";
    }
    try {
      window.localStorage.setItem("ascout_studio_theme", normalized);
    } catch {
      // Ignore storage failures in locked-down sandboxes.
    }
  }

  function initTheme() {
    let saved = null;
    try {
      saved = window.localStorage.getItem("ascout_studio_theme");
    } catch {
      saved = null;
    }
    if (saved === "light" || saved === "dark") {
      applyTheme(saved);
    } else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) {
      applyTheme("light");
    } else {
      applyTheme("dark");
    }
    if (themeBtn) {
      themeBtn.addEventListener("click", () => {
        const current = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
        applyTheme(current === "light" ? "dark" : "light");
      });
    }
  }

  function badgeTone(status) {
    if (
      status === "READY" ||
      status === "VERIFIED" ||
      status === "CONTENT_INTEGRITY_VERIFIED" ||
      status === "PASS" ||
      status === "dsse_attested"
    ) {
      return "ok";
    }
    if (
      status === "BLOCKED" ||
      status === "FAILED" ||
      status === "TAMPERED" ||
      status === "FINDINGS" ||
      status === "REFUTED" ||
      status === "INVALID_EVIDENCE"
    ) {
      return "fail";
    }
    return "warn";
  }

  async function apiGet(path) {
    const res = await fetch(path, { credentials: "same-origin" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.code || ("HTTP " + res.status));
    return data;
  }

  async function apiPost(path, body) {
    const headers = { "Content-Type": "application/json" };
    if (csrfToken) headers["X-Ascout-Csrf"] = csrfToken;
    const res = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.code || ("HTTP " + res.status));
    return data;
  }

  function renderHeaderBadges(authenticated) {
    const list = [
      el("span", "badge ok", "127.0.0.1 loopback-only"),
      el("span", allowExec ? "badge warn" : "badge", allowExec ? "exec: --allow-exec enabled" : "mode: read-only"),
      el("span", authenticated ? "badge ok" : "badge warn", authenticated ? "session: paired" : "session: pairing required"),
    ];
    badgesEl.replaceChildren(...list);
  }

  function applySectionFilter(tabId) {
    activeTab = tabId;
    if (navEl) {
      for (const btn of navEl.querySelectorAll("button.nav-tab")) {
        const selected = btn.getAttribute("data-tab") === activeTab;
        btn.classList.toggle("active", selected);
        btn.setAttribute("aria-selected", selected ? "true" : "false");
      }
    }
    for (const sec of sectionNodes) {
      const key = sec.getAttribute("data-section");
      const visible = activeTab === "all" || key === activeTab;
      sec.classList.toggle("section-hidden", !visible);
    }
  }

  function renderSectionNav(visible) {
    if (!navEl) return;
    if (!visible) {
      navEl.classList.add("is-hidden");
      navEl.replaceChildren();
      return;
    }
    navEl.classList.remove("is-hidden");
    const tabs = [
      { id: "all", label: "All Sections" },
      { id: "overview", label: "Overview & Capabilities" },
      { id: "findings", label: "Findings" },
      { id: "evidence", label: "Evidence Ledger" },
      { id: "sbom", label: "Supply Chain" },
      { id: "claims", label: "Claim Verifier" },
      { id: "actions", label: "Actions" },
    ];
    const buttons = tabs.map((t) => {
      const btn = el("button", t.id === activeTab ? "nav-tab active" : "nav-tab", t.label);
      btn.type = "button";
      btn.id = "nav-tab-" + t.id;
      btn.setAttribute("role", "tab");
      btn.setAttribute("data-tab", t.id);
      btn.setAttribute("aria-selected", t.id === activeTab ? "true" : "false");
      btn.addEventListener("click", () => applySectionFilter(t.id));
      return btn;
    });
    navEl.replaceChildren(...buttons);
  }

  function renderPairingView() {
    renderHeaderBadges(false);
    renderSectionNav(false);
    const card = el("section", "card");
    card.appendChild(el("h2", null, "Pair Local Studio Session"));
    card.appendChild(el("p", "muted", "Enter the single-use pairing code printed on stderr by ascout serve."));

    const form = el("div", "pair-form");
    const input = el("input");
    input.id = "pair-code-input";
    input.type = "password";
    input.placeholder = "64-hex pairing code";
    input.setAttribute("aria-label", "Pairing code");

    const btn = el("button", "primary", "Pair Session");
    btn.id = "pair-submit-btn";
    btn.type = "button";

    const err = el("div", "error-banner");
    err.id = "pair-error";

    btn.addEventListener("click", async () => {
      err.textContent = "";
      try {
        const out = await apiPost("/api/pair", { code: input.value.trim() });
        csrfToken = out.csrf_token;
        await loadDashboard();
      } catch (e) {
        err.textContent = e instanceof Error ? e.message : String(e);
      }
    });

    form.appendChild(input);
    form.appendChild(btn);
    card.appendChild(form);
    card.appendChild(err);
    root.replaceChildren(card);
  }

  function makeCopyButton(label, value, statusEl) {
    const btn = el("button", "btn-subtle", label);
    btn.type = "button";
    btn.addEventListener("click", async () => {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          await navigator.clipboard.writeText(value);
          statusEl.textContent = "Copied " + label + ".";
          return;
        }
      } catch {
        // Fall through to non-clipboard feedback.
      }
      statusEl.textContent = label + ": " + value;
    });
    return btn;
  }

  async function loadDashboard() {
    const [overview, evidence, release, findingsData, sbomData, capabilitiesData] = await Promise.all([
      apiGet("/api/overview"),
      apiGet("/api/evidence"),
      apiGet("/api/release"),
      apiGet("/api/findings"),
      apiGet("/api/sbom"),
      apiGet("/api/capabilities"),
    ]);
    renderHeaderBadges(true);
    renderSectionNav(true);

    const sections = [];
    const componentList = sbomData.sbom && Array.isArray(sbomData.sbom.components) ? sbomData.sbom.components : [];
    const advisoryList = Array.isArray(sbomData.offline_advisories) ? sbomData.offline_advisories : [];
    const predicateKinds = Array.isArray(capabilitiesData.claim_predicate_kinds)
      ? capabilitiesData.claim_predicate_kinds
      : [];

    // 1. Overview card + KPI strip
    const overviewCard = el("section", "card");
    overviewCard.id = "overview-card";
    overviewCard.setAttribute("data-section", "overview");
    overviewCard.appendChild(el("h2", null, "Repository & Release Overview"));

    const kpiStrip = el("div", "kpi-strip");
    for (const tile of [
      { label: "Evidence Items", val: String(overview.evidence_count) },
      { label: "DSSE Attested", val: String(overview.attested_count ?? 0) },
      { label: "Latest Findings", val: String(findingsData.counts.total) },
      { label: "SBOM Components", val: String(componentList.length) },
      { label: "Offline OSV Matches", val: String(advisoryList.length) },
      { label: "CAS Integrity", val: overview.integrity_status },
      { label: "Release Verdict", val: release.verdict },
    ]) {
      const box = el("div", "kpi-tile");
      box.appendChild(el("div", "muted", tile.label));
      box.appendChild(el("div", "kpi-value", tile.val));
      kpiStrip.appendChild(box);
    }
    overviewCard.appendChild(kpiStrip);

    const copyStatus = el("span", "muted");
    copyStatus.id = "copy-status-text";

    const grid = el("div", "grid-2");
    const sourceCol = el("div");
    sourceCol.appendChild(el("div", "muted", "HEAD SHA"));
    const headShaRow = el("div", "copy-row");
    headShaRow.appendChild(el("span", "mono", overview.source.head_sha));
    headShaRow.appendChild(makeCopyButton("Copy HEAD SHA", overview.source.head_sha, copyStatus));
    sourceCol.appendChild(headShaRow);

    sourceCol.appendChild(el("div", "muted", "Tree Digest"));
    const digestRow = el("div", "copy-row");
    digestRow.appendChild(el("span", "mono", overview.source.tree_digest));
    digestRow.appendChild(makeCopyButton("Copy Digest", overview.source.tree_digest, copyStatus));
    sourceCol.appendChild(digestRow);
    sourceCol.appendChild(copyStatus);

    const gateCol = el("div");
    gateCol.appendChild(el("div", "muted", "Release Gate Verdict"));
    gateCol.appendChild(el("span", "badge " + badgeTone(release.verdict), release.verdict + " (" + release.reason_code + ")"));
    gateCol.appendChild(el("p", "muted", release.reason_text));
    const provTier = overview.provenance_tier || "local_content_hash_only";
    gateCol.appendChild(el("span", "badge " + badgeTone(provTier), "Provenance: " + provTier));
    grid.appendChild(sourceCol);
    grid.appendChild(gateCol);
    overviewCard.appendChild(grid);
    sections.push(overviewCard);

    // 1b. Filterable Security & Review Findings card
    const findingsCard = el("section", "card");
    findingsCard.id = "findings-card";
    findingsCard.setAttribute("data-section", "findings");
    findingsCard.appendChild(
      el(
        "h2",
        null,
        "Security & Review Findings (" + findingsData.counts.total + ")",
      ),
    );

    const filterRow = el("div", "filter-row");
    const sevSelect = el("select");
    sevSelect.id = "findings-severity-filter";
    sevSelect.setAttribute("aria-label", "Filter findings by severity");
    for (const opt of ["all", "critical", "high", "medium", "low"]) {
      const o = el("option", null, "Severity: " + opt);
      o.value = opt;
      sevSelect.appendChild(o);
    }
    const kindSelect = el("select");
    kindSelect.id = "findings-kind-filter";
    kindSelect.setAttribute("aria-label", "Filter findings by kind");
    for (const opt of ["all", "security", "review"]) {
      const o = el("option", null, "Kind: " + opt);
      o.value = opt;
      kindSelect.appendChild(o);
    }
    const searchInput = el("input");
    searchInput.id = "findings-search-input";
    searchInput.type = "text";
    searchInput.placeholder = "Filter by rule, path, or message";
    searchInput.setAttribute("aria-label", "Search findings");
    filterRow.appendChild(sevSelect);
    filterRow.appendChild(kindSelect);
    filterRow.appendChild(searchInput);

    const sevPillStrip = el("div", "pill-strip");
    const sevPills = [];
    for (const bucket of ["critical", "high", "medium", "low"]) {
      const count = findingsData.counts[bucket] ?? 0;
      const pill = el("button", "severity-pill " + bucket, bucket + ": " + count);
      pill.type = "button";
      pill.id = "findings-pill-" + bucket;
      pill.addEventListener("click", () => {
        sevSelect.value = sevSelect.value === bucket ? "all" : bucket;
        renderFindingsTable();
      });
      sevPills.push({ bucket, pill });
      sevPillStrip.appendChild(pill);
    }

    findingsCard.appendChild(sevPillStrip);
    findingsCard.appendChild(filterRow);

    const findingsContainer = el("div");
    findingsContainer.id = "findings-table-container";
    const renderFindingsTable = () => {
      const sevVal = sevSelect.value;
      const kindVal = kindSelect.value;
      for (const entry of sevPills) {
        entry.pill.classList.toggle("active", sevVal === entry.bucket);
      }
      const q = searchInput.value.trim().toLowerCase();
      const filtered = findingsData.findings.filter((f) => {
        if (sevVal !== "all" && f.bucket !== sevVal) return false;
        if (kindVal !== "all" && f.source_kind !== kindVal) return false;
        if (q !== "" && !(f.rule_id + " " + f.path + " " + f.message).toLowerCase().includes(q)) return false;
        return true;
      });
      if (filtered.length === 0) {
        findingsContainer.replaceChildren(el("p", "muted", "No findings match the current filter."));
        return;
      }
      const wrap = el("div", "table-scroll");
      const fTable = el("table", "table");
      const fHead = el("thead");
      const fHeadRow = el("tr");
      for (const h of ["Kind", "Severity", "Rule", "Location", "Message"]) {
        fHeadRow.appendChild(el("th", null, h));
      }
      fHead.appendChild(fHeadRow);
      const fBody = el("tbody");
      for (const f of filtered) {
        const tr = el("tr");
        tr.appendChild(el("td", "mono", f.source_kind));
        const sTd = el("td");
        sTd.appendChild(el("span", "badge " + (f.bucket === "critical" || f.bucket === "high" ? "fail" : "warn"), f.severity));
        tr.appendChild(sTd);
        tr.appendChild(el("td", "mono", f.rule_id));
        tr.appendChild(el("td", "mono", f.path + (f.line !== null ? ":" + f.line : "")));
        tr.appendChild(el("td", null, f.message));
        fBody.appendChild(tr);
      }
      fTable.appendChild(fHead);
      fTable.appendChild(fBody);
      wrap.appendChild(fTable);
      findingsContainer.replaceChildren(wrap);
    };
    sevSelect.addEventListener("change", renderFindingsTable);
    kindSelect.addEventListener("change", renderFindingsTable);
    searchInput.addEventListener("input", renderFindingsTable);
    renderFindingsTable();
    findingsCard.appendChild(findingsContainer);
    sections.push(findingsCard);

    // 2. Domains breakdown
    const domainCard = el("section", "card");
    domainCard.id = "domains-card";
    domainCard.setAttribute("data-section", "overview");
    domainCard.appendChild(el("h2", null, "Verification Domains"));
    const domWrap = el("div", "table-scroll");
    const domTable = el("table", "table");
    const domHead = el("thead");
    const headRow = el("tr");
    for (const h of ["Domain", "Required", "State", "Evidence ID", "Detail"]) {
      headRow.appendChild(el("th", null, h));
    }
    domHead.appendChild(headRow);
    const domBody = el("tbody");
    for (const d of release.domains) {
      const tr = el("tr");
      tr.appendChild(el("td", "mono", d.domain));
      tr.appendChild(el("td", "mono", d.required ? "yes" : "optional"));
      const stateTd = el("td");
      stateTd.appendChild(el("span", "badge " + badgeTone(d.state), d.state));
      tr.appendChild(stateTd);
      tr.appendChild(el("td", "mono", d.evidence_id || "-"));
      tr.appendChild(el("td", null, d.detail));
      domBody.appendChild(tr);
    }
    domTable.appendChild(domHead);
    domTable.appendChild(domBody);
    domWrap.appendChild(domTable);
    domainCard.appendChild(domWrap);
    sections.push(domainCard);

    // 3. Evidence ledger & payload inspector
    const evCard = el("section", "card");
    evCard.id = "evidence-card";
    evCard.setAttribute("data-section", "evidence");
    evCard.appendChild(el("h2", null, "Evidence Ledger (" + evidence.manifests.length + ")"));
    const statusBadge = el("span", "badge " + badgeTone(evidence.integrity.status), "CAS Integrity: " + evidence.integrity.status);
    evCard.appendChild(statusBadge);
    const scopeDisclosure = el(
      "p",
      "muted",
      evidence.integrity.disclosure + " (Scope: " + evidence.integrity.integrity_scope + ")",
    );
    scopeDisclosure.id = "evidence-integrity-disclosure";
    evCard.appendChild(scopeDisclosure);
    if (evidence.corrupt_files.length > 0 || overview.corrupt_count > 0) {
      const corruptBanner = el(
        "div",
        "error-banner",
        "Warning: " + evidence.corrupt_files.length + " corrupt or non-conforming evidence manifest file(s): " + evidence.corrupt_files.join(", "),
      );
      corruptBanner.id = "evidence-corrupt-warning";
      evCard.appendChild(corruptBanner);
    }

    const detailBox = el("pre", "detail-box", "Select an evidence item below to inspect its verified manifest and CAS payload.");
    detailBox.id = "evidence-detail-box";
    const artifactBox = el("div", "artifact-preview");
    artifactBox.id = "evidence-artifact-preview";

    if (evidence.manifests.length === 0) {
      evCard.appendChild(el("p", "muted", "No evidence manifests recorded in .ascout/evidence yet."));
    } else {
      const evFilterRow = el("div", "filter-row");
      const evKindSelect = el("select");
      evKindSelect.id = "evidence-kind-filter";
      evKindSelect.setAttribute("aria-label", "Filter evidence by kind");
      for (const opt of ["all", "check", "review", "security", "test", "browser", "runtime", "verify", "release", "benchmark"]) {
        const o = el("option", null, "Kind: " + opt);
        o.value = opt;
        evKindSelect.appendChild(o);
      }
      const evSearchInput = el("input");
      evSearchInput.id = "evidence-search-input";
      evSearchInput.type = "text";
      evSearchInput.placeholder = "Filter by evidence ID or summary";
      evSearchInput.setAttribute("aria-label", "Search evidence");
      evFilterRow.appendChild(evKindSelect);
      evFilterRow.appendChild(evSearchInput);
      evCard.appendChild(evFilterRow);

      const evTableWrap = el("div", "table-scroll");
      evTableWrap.id = "evidence-table-container";
      const renderEvidenceTable = () => {
        const kVal = evKindSelect.value;
        const eq = evSearchInput.value.trim().toLowerCase();
        const filteredEv = evidence.manifests.filter((m) => {
          if (kVal !== "all" && m.kind !== kVal) return false;
          if (eq !== "" && !(m.evidence_id + " " + m.kind + " " + m.summary).toLowerCase().includes(eq)) return false;
          return true;
        });
        if (filteredEv.length === 0) {
          evTableWrap.replaceChildren(el("p", "muted", "No evidence items match the current filter."));
          return;
        }
        const evTable = el("table", "table");
        const evHead = el("thead");
        const evHeadRow = el("tr");
        for (const h of ["Evidence ID", "Kind", "Verdict", "Provenance", "Exit", "Summary", "Inspect"]) {
          evHeadRow.appendChild(el("th", null, h));
        }
        evHead.appendChild(evHeadRow);
        const evBody = el("tbody");
        for (const m of filteredEv) {
          const tr = el("tr");
          tr.appendChild(el("td", "mono", m.evidence_id));
          tr.appendChild(el("td", "mono", m.kind));
          const vTd = el("td");
          vTd.appendChild(el("span", "badge " + badgeTone(m.verdict), m.verdict));
          tr.appendChild(vTd);
          const pTd = el("td");
          const hasAttest = typeof m.attestation_sha256 === "string" && m.attestation_sha256.length > 0;
          pTd.appendChild(el("span", "badge " + (hasAttest ? "ok" : "warn"), hasAttest ? "DSSE" : "CAS hash"));
          tr.appendChild(pTd);
          tr.appendChild(el("td", "mono", String(m.exit_code)));
          tr.appendChild(el("td", "evidence-summary-cell", m.summary));
          const actTd = el("td");
          const inspectBtn = el("button", null, "Inspect");
          inspectBtn.type = "button";
          inspectBtn.addEventListener("click", async () => {
            try {
              const detail = await apiGet("/api/evidence/" + encodeURIComponent(m.evidence_id));
              detailBox.textContent = JSON.stringify(detail, null, 2);
              const previews = [];
              const arts = Array.isArray(detail.manifest && detail.manifest.artifacts) ? detail.manifest.artifacts : [];
              for (const art of arts) {
                const baseMime = String(art.media_type || "").split(";")[0].trim().toLowerCase();
                const item = el("div", "kpi-tile");
                item.appendChild(el("div", "mono", art.role + " (" + art.media_type + ", " + art.byte_length + " bytes)"));
                if (baseMime === "image/png") {
                  const img = el("img");
                  img.alt = "Artifact preview: " + art.role;
                  img.src = "/api/evidence/" + encodeURIComponent(m.evidence_id) + "/artifact/" + encodeURIComponent(art.sha256);
                  item.appendChild(img);
                }
                previews.push(item);
              }
              artifactBox.replaceChildren(...previews);
            } catch (e) {
              detailBox.textContent = e instanceof Error ? e.message : String(e);
              artifactBox.replaceChildren();
            }
          });
          actTd.appendChild(inspectBtn);
          tr.appendChild(actTd);
          evBody.appendChild(tr);
        }
        evTable.appendChild(evHead);
        evTable.appendChild(evBody);
        evTableWrap.replaceChildren(evTable);
      };
      evKindSelect.addEventListener("change", renderEvidenceTable);
      evSearchInput.addEventListener("input", renderEvidenceTable);
      renderEvidenceTable();
      evCard.appendChild(evTableWrap);
    }
    evCard.appendChild(detailBox);
    evCard.appendChild(artifactBox);
    sections.push(evCard);

    // 4. Supply Chain & SBOM card
    const sbomCard = el("section", "card");
    sbomCard.id = "sbom-card";
    sbomCard.setAttribute("data-section", "sbom");
    sbomCard.appendChild(el("h2", null, "Supply Chain & CycloneDX 1.5 SBOM"));
    const lic = sbomData.licenses || { scanned_packages: 0, permissive: [], copyleft: [], unknown: [] };
    const sbomKpi = el("div", "kpi-strip");
    for (const tile of [
      { label: "Components", val: String(componentList.length) },
      { label: "License Scanned", val: String(lic.scanned_packages ?? 0) },
      { label: "Copyleft Packages", val: String(Array.isArray(lic.copyleft) ? lic.copyleft.length : 0) },
      { label: "Offline OSV Matches", val: String(advisoryList.length) },
    ]) {
      const box = el("div", "kpi-tile");
      box.appendChild(el("div", "muted", tile.label));
      box.appendChild(el("div", "kpi-value", tile.val));
      sbomKpi.appendChild(box);
    }
    sbomCard.appendChild(sbomKpi);
    sbomCard.appendChild(
      el(
        "p",
        "muted",
        "Offline OSV catalog matching only (network-free local lockfile and node_modules analysis).",
      ),
    );

    if (advisoryList.length > 0) {
      const advWrap = el("div", "table-scroll");
      const advTable = el("table", "table");
      const advHead = el("thead");
      const advHeadRow = el("tr");
      for (const h of ["Advisory", "Package", "Version", "Fixed", "Severity", "Summary"]) {
        advHeadRow.appendChild(el("th", null, h));
      }
      advHead.appendChild(advHeadRow);
      const advBody = el("tbody");
      for (const match of advisoryList) {
        const pkg = match.package || {};
        const adv = match.advisory || {};
        const tr = el("tr");
        tr.appendChild(el("td", "mono", adv.id || ""));
        tr.appendChild(el("td", "mono", pkg.name || adv.package || ""));
        tr.appendChild(el("td", "mono", pkg.version || ""));
        tr.appendChild(el("td", "mono", adv.fixed || "-"));
        const sevTd = el("td");
        sevTd.appendChild(el("span", "badge fail", adv.severity || "unknown"));
        tr.appendChild(sevTd);
        tr.appendChild(el("td", null, adv.summary || ""));
        advBody.appendChild(tr);
      }
      advTable.appendChild(advHead);
      advTable.appendChild(advBody);
      advWrap.appendChild(advTable);
      sbomCard.appendChild(advWrap);
    }

    const sbomFilterRow = el("div", "filter-row");
    const sbomSearch = el("input");
    sbomSearch.id = "sbom-search-input";
    sbomSearch.type = "text";
    sbomSearch.placeholder = "Filter components by name, version, or purl";
    sbomSearch.setAttribute("aria-label", "Search SBOM components");
    sbomFilterRow.appendChild(sbomSearch);
    sbomCard.appendChild(sbomFilterRow);

    const sbomContainer = el("div");
    sbomContainer.id = "sbom-table-container";
    const renderSbomTable = () => {
      const q = sbomSearch.value.trim().toLowerCase();
      const filtered = componentList.filter((c) => {
        if (q === "") return true;
        return (String(c.name || "") + " " + String(c.version || "") + " " + String(c.purl || "")).toLowerCase().includes(q);
      });
      if (filtered.length === 0) {
        sbomContainer.replaceChildren(el("p", "muted", "No SBOM components match the current filter."));
        return;
      }
      const shown = filtered.slice(0, 100);
      const wrap = el("div", "table-scroll");
      const sTable = el("table", "table");
      const sHead = el("thead");
      const sHeadRow = el("tr");
      for (const h of ["Package", "Version", "PURL"]) {
        sHeadRow.appendChild(el("th", null, h));
      }
      sHead.appendChild(sHeadRow);
      const sBody = el("tbody");
      for (const c of shown) {
        const tr = el("tr");
        tr.appendChild(el("td", "mono", c.name));
        tr.appendChild(el("td", "mono", c.version));
        tr.appendChild(el("td", "mono", c.purl));
        sBody.appendChild(tr);
      }
      sTable.appendChild(sHead);
      sTable.appendChild(sBody);
      wrap.appendChild(sTable);
      if (filtered.length > shown.length) {
        wrap.appendChild(el("p", "muted", "Showing first " + shown.length + " of " + filtered.length + " matching components."));
      }
      sbomContainer.replaceChildren(wrap);
    };
    sbomSearch.addEventListener("input", renderSbomTable);
    renderSbomTable();
    sbomCard.appendChild(sbomContainer);
    sections.push(sbomCard);

    // 5. Interactive Agent Claim Verifier Workbench
    const claimsCard = el("section", "card");
    claimsCard.id = "claims-card";
    claimsCard.setAttribute("data-section", "claims");
    claimsCard.appendChild(el("h2", null, "Interactive Agent Claim Verifier"));
    claimsCard.appendChild(
      el(
        "p",
        "muted",
        "Evaluate an inline claims manifest against current git state and verified CAS evidence (read-only; never mutates .ascout/evidence).",
      ),
    );

    const claimsControls = el("div", "filter-row");
    const claimKindSelect = el("select");
    claimKindSelect.id = "claim-kind-select";
    claimKindSelect.setAttribute("aria-label", "Select claim predicate kind");
    for (const kindName of predicateKinds) {
      const opt = el("option", null, kindName);
      opt.value = kindName;
      claimKindSelect.appendChild(opt);
    }
    const presetBtn = el("button", null, "Load Sample Manifest");
    presetBtn.id = "claim-preset-btn";
    presetBtn.type = "button";
    const addPredBtn = el("button", null, "Add Predicate Template");
    addPredBtn.id = "claims-add-predicate-btn";
    addPredBtn.type = "button";
    const verifyBtn = el("button", "primary", "Verify Claims");
    verifyBtn.id = "claims-verify-btn";
    verifyBtn.type = "button";

    claimsControls.appendChild(claimKindSelect);
    claimsControls.appendChild(presetBtn);
    claimsControls.appendChild(addPredBtn);
    claimsControls.appendChild(verifyBtn);
    claimsCard.appendChild(claimsControls);

    const claimsTextarea = el("textarea", "claims-editor");
    claimsTextarea.id = "claims-json-input";
    claimsTextarea.setAttribute("aria-label", "Claims manifest JSON");
    const makeSampleManifest = () =>
      JSON.stringify(
        {
          version: 1,
          agent: "studio-operator",
          claims: [
            { id: "head-commit", kind: "git_commit_verified", commit_sha: overview.source.head_sha },
            { id: "recorded-evidence", kind: "evidence_recorded" },
          ],
        },
        null,
        2,
      );
    claimsTextarea.value = makeSampleManifest();

    const claimsError = el("div", "error-banner");
    claimsError.id = "claims-error";
    const claimsResultBox = el("div");
    claimsResultBox.id = "claims-result-container";
    claimsResultBox.appendChild(el("p", "muted", "Submit a manifest to inspect 6-state predicate classifications."));

    const renderVerifyReport = (report) => {
      const wrap = el("div");
      const summaryRow = el("div", "toolbar");
      summaryRow.appendChild(el("span", "badge " + badgeTone(report.verdict), "Verdict: " + report.verdict));
      summaryRow.appendChild(el("span", "mono", report.reason_code + " — " + report.reason_text));
      wrap.appendChild(summaryRow);

      const preds = Array.isArray(report.predicates) ? report.predicates : [];
      const counts = {};
      for (const p of preds) {
        const key = p.classification || p.status || "UNKNOWN";
        counts[key] = (counts[key] || 0) + 1;
      }
      const clsStrip = el("div", "pill-strip");
      for (const [label, count] of Object.entries(counts)) {
        clsStrip.appendChild(el("span", "badge " + badgeTone(label), label + ": " + count));
      }
      wrap.appendChild(clsStrip);

      const tWrap = el("div", "table-scroll");
      const cTable = el("table", "table");
      const cHead = el("thead");
      const cHeadRow = el("tr");
      for (const h of ["ID", "Kind", "Classification", "Status", "Reason", "Detail"]) {
        cHeadRow.appendChild(el("th", null, h));
      }
      cHead.appendChild(cHeadRow);
      const cBody = el("tbody");
      for (const p of preds) {
        const tr = el("tr");
        tr.appendChild(el("td", "mono", p.id));
        tr.appendChild(el("td", "mono", p.kind));
        const clTd = el("td");
        const clsLabel = p.classification || p.status;
        clTd.appendChild(el("span", "badge " + badgeTone(clsLabel), clsLabel));
        tr.appendChild(clTd);
        tr.appendChild(el("td", "mono", p.status));
        tr.appendChild(el("td", "mono", p.reason_code));
        tr.appendChild(el("td", null, p.detail));
        cBody.appendChild(tr);
      }
      cTable.appendChild(cHead);
      cTable.appendChild(cBody);
      tWrap.appendChild(cTable);
      wrap.appendChild(tWrap);
      claimsResultBox.replaceChildren(wrap);
    };

    presetBtn.addEventListener("click", () => {
      claimsError.textContent = "";
      claimsTextarea.value = makeSampleManifest();
    });

    addPredBtn.addEventListener("click", () => {
      claimsError.textContent = "";
      try {
        const obj = JSON.parse(claimsTextarea.value || '{"version":1,"claims":[]}');
        if (!Array.isArray(obj.claims)) obj.claims = [];
        const selectedKind = claimKindSelect.value || "evidence_recorded";
        const template = { id: "claim-" + (obj.claims.length + 1), kind: selectedKind };
        if (selectedKind === "files_changed" || selectedKind === "files_created" || selectedKind === "files_deleted" || selectedKind === "feature_implemented") {
          template.paths = ["src/cli.ts"];
        } else if (selectedKind === "git_commit_verified") {
          template.commit_sha = overview.source.head_sha;
        } else if (selectedKind === "security_vulnerability_fixed") {
          template.rule_id = "SEC001";
        } else if (selectedKind === "api_endpoint_verified") {
          template.endpoint = "/api/overview";
        }
        obj.claims.push(template);
        claimsTextarea.value = JSON.stringify(obj, null, 2);
      } catch (e) {
        claimsError.textContent = "Malformed JSON in editor: " + (e instanceof Error ? e.message : String(e));
      }
    });

    verifyBtn.addEventListener("click", async () => {
      claimsError.textContent = "";
      let parsedBody;
      try {
        parsedBody = JSON.parse(claimsTextarea.value);
      } catch (e) {
        claimsError.textContent = "Invalid JSON: " + (e instanceof Error ? e.message : String(e));
        return;
      }
      try {
        const report = await apiPost("/api/verify", parsedBody);
        renderVerifyReport(report);
      } catch (e) {
        claimsError.textContent = e instanceof Error ? e.message : String(e);
      }
    });

    claimsCard.appendChild(claimsTextarea);
    claimsCard.appendChild(claimsError);
    claimsCard.appendChild(claimsResultBox);
    sections.push(claimsCard);

    // 6. Platform Capabilities Matrix
    const capCard = el("section", "card");
    capCard.id = "capabilities-card";
    capCard.setAttribute("data-section", "overview");
    capCard.appendChild(el("h2", null, "Platform Capabilities Matrix"));
    const capGrid = el("div", "grid-2");

    const rulesCol = el("div");
    rulesCol.appendChild(el("div", "muted", "Deterministic Rule Sets"));
    const ruleChips = el("div", "chip-list");
    ruleChips.appendChild(el("span", "badge ok", "Review: " + capabilitiesData.review_rules));
    ruleChips.appendChild(el("span", "badge ok", "Security: " + capabilitiesData.security_rules));
    ruleChips.appendChild(el("span", "badge accent", "Predicates: " + predicateKinds.length));
    ruleChips.appendChild(
      el("span", "badge", "MCP: " + (capabilitiesData.mcp_protocol_versions || []).join(", ")),
    );
    rulesCol.appendChild(ruleChips);

    const provCol = el("div");
    provCol.appendChild(el("div", "muted", "Provenance & Agent Integrations"));
    const provChips = el("div", "chip-list");
    for (const fmt of capabilitiesData.provenance_formats || []) {
      provChips.appendChild(el("span", "badge ok", fmt));
    }
    for (const target of capabilitiesData.agent_integrations || []) {
      provChips.appendChild(el("span", "badge accent", target));
    }
    provCol.appendChild(provChips);

    capGrid.appendChild(rulesCol);
    capGrid.appendChild(provCol);
    capCard.appendChild(capGrid);
    sections.push(capCard);

    // 7. Controlled Execution Triggers
    const execCard = el("section", "card");
    execCard.id = "actions-card";
    execCard.setAttribute("data-section", "actions");
    execCard.appendChild(el("h2", null, "Verification Actions"));
    execCard.appendChild(
      el(
        "p",
        "muted",
        allowExec
          ? "Execution is explicitly enabled (--allow-exec). Changed command surfaces remain blocked by Principle IV."
          : "Read-only server mode. Restart with --allow-exec to permit triggering verification runs.",
      ),
    );
    const toolbar = el("div", "toolbar");
    const execOut = el("pre", "detail-box", "No action triggered in this view.");
    execOut.id = "exec-result-box";

    for (const action of ["security", "review", "release", "check"]) {
      const btn = el("button", "primary", "Run " + action);
      btn.type = "button";
      btn.id = "exec-btn-" + action;
      btn.disabled = !allowExec;
      btn.addEventListener("click", async () => {
        execOut.textContent = "Running " + action + "...";
        try {
          const out = await apiPost("/api/exec", { action });
          execOut.textContent = JSON.stringify(out, null, 2);
          await loadDashboard();
        } catch (e) {
          execOut.textContent = "Error: " + (e instanceof Error ? e.message : String(e));
        }
      });
      toolbar.appendChild(btn);
    }
    execCard.appendChild(toolbar);
    execCard.appendChild(execOut);
    sections.push(execCard);

    sectionNodes = sections;
    root.replaceChildren(...sections);
    applySectionFilter(activeTab);
  }

  async function init() {
    initTheme();
    try {
      const session = await apiGet("/api/session");
      allowExec = Boolean(session.allow_exec);
      if (session.authenticated && session.csrf_token) {
        csrfToken = session.csrf_token;
        await loadDashboard();
      } else {
        renderPairingView();
      }
    } catch (e) {
      root.replaceChildren(el("div", "error-banner", e instanceof Error ? e.message : String(e)));
    }
  }

  void init();
})();
`;
