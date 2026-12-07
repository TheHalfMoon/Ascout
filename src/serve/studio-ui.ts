/**
 * Local-first Ascout Studio web bundle served exclusively from `127.0.0.1` over HTTP.
 * Uses only system/open fonts (`system-ui`, `ui-monospace`) and safe DOM APIs (`createElement`,
 * `textContent`, `replaceChildren`) — zero `innerHTML`, `eval`, or inline scripts/styles.
 */

export const STUDIO_CSP_HEADER_VALUE =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export const STUDIO_INDEX_HTML = `<!doctype html>
<html lang="en">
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
    <div id="status-badges" class="badges"></div>
  </header>
  <main id="app-root" class="container"></main>
  <script src="/studio.js"></script>
</body>
</html>
`;

export const STUDIO_CSS = `:root {
  --bg: #0c1118;
  --surface: #141b24;
  --surface-alt: #1b2430;
  --border: #2a3748;
  --text: #e6edf3;
  --muted: #8b9bb0;
  --accent: #38bdf8;
  --ok: #22c55e;
  --warn: #f59e0b;
  --fail: #ef4444;
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

* { box-sizing: border-box; }

body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  line-height: 1.5;
}

.topbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 14px 24px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  gap: 12px;
  flex-wrap: wrap;
}

.brand-group { display: flex; align-items: baseline; gap: 12px; }
.brand-mark { font-weight: 700; letter-spacing: 0.08em; color: var(--accent); font-size: 0.95rem; }
.brand-tagline { color: var(--muted); font-size: 0.85rem; }
.badges { display: flex; gap: 8px; flex-wrap: wrap; }

.badge {
  display: inline-block;
  padding: 2px 10px;
  border-radius: 999px;
  font-family: var(--font-mono);
  font-size: 0.78rem;
  border: 1px solid var(--border);
  background: var(--surface-alt);
}

.badge.ok { border-color: var(--ok); color: var(--ok); }
.badge.warn { border-color: var(--warn); color: var(--warn); }
.badge.fail { border-color: var(--fail); color: var(--fail); }

.container {
  max-width: 1120px;
  margin: 24px auto;
  padding: 0 20px 48px;
  display: grid;
  gap: 20px;
}

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 18px 20px;
}

.card h2 {
  margin: 0 0 12px;
  font-size: 1.05rem;
  font-weight: 600;
}

.pair-form {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 10px;
}

input[type="password"], input[type="text"], select {
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 8px 12px;
  font-family: var(--font-mono);
  min-width: 180px;
}

.kpi-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 12px;
  margin-bottom: 14px;
}

.kpi-tile {
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 10px 12px;
}

.kpi-value {
  font-family: var(--font-mono);
  font-size: 1.15rem;
  font-weight: 700;
}

.filter-row {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 12px;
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
  padding: 8px 14px;
  cursor: pointer;
  font-family: var(--font-sans);
  font-weight: 600;
}

button.primary {
  border-color: var(--accent);
  color: var(--accent);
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

.table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.9rem;
}

.table th, .table td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}

.table th { color: var(--muted); font-weight: 600; font-size: 0.8rem; text-transform: uppercase; }
.mono { font-family: var(--font-mono); font-size: 0.85rem; }
.muted { color: var(--muted); font-size: 0.88rem; }

pre.detail-box {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 12px;
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: 0.82rem;
  white-space: pre-wrap;
  word-break: break-word;
}

.toolbar { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.error-banner { color: var(--fail); font-family: var(--font-mono); font-size: 0.85rem; margin-top: 8px; }
`;

export const STUDIO_JS = `(() => {
  "use strict";

  const root = document.getElementById("app-root");
  const badgesEl = document.getElementById("status-badges");
  let csrfToken = null;
  let allowExec = false;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function badgeTone(status) {
    if (status === "READY" || status === "VERIFIED" || status === "CONTENT_INTEGRITY_VERIFIED" || status === "PASS") return "ok";
    if (status === "BLOCKED" || status === "FAILED" || status === "TAMPERED" || status === "FINDINGS" || status === "REFUTED") return "fail";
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

  function renderPairingView() {
    renderHeaderBadges(false);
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

  async function loadDashboard() {
    const [overview, evidence, release, findingsData] = await Promise.all([
      apiGet("/api/overview"),
      apiGet("/api/evidence"),
      apiGet("/api/release"),
      apiGet("/api/findings"),
    ]);
    renderHeaderBadges(true);

    const sections = [];

    // 1. Overview card + KPI strip
    const overviewCard = el("section", "card");
    overviewCard.appendChild(el("h2", null, "Repository & Release Overview"));
    const kpiStrip = el("div", "kpi-strip");
    for (const tile of [
      { label: "Evidence Items", val: String(overview.evidence_count) },
      { label: "Latest Findings", val: String(findingsData.counts.total) },
      { label: "CAS Integrity", val: overview.integrity_status },
      { label: "Release Verdict", val: release.verdict },
    ]) {
      const box = el("div", "kpi-tile");
      box.appendChild(el("div", "muted", tile.label));
      box.appendChild(el("div", "kpi-value", tile.val));
      kpiStrip.appendChild(box);
    }
    overviewCard.appendChild(kpiStrip);

    const grid = el("div", "grid-2");
    const sourceCol = el("div");
    sourceCol.appendChild(el("div", "muted", "HEAD SHA"));
    sourceCol.appendChild(el("div", "mono", overview.source.head_sha));
    sourceCol.appendChild(el("div", "muted", "Tree Digest"));
    sourceCol.appendChild(el("div", "mono", overview.source.tree_digest));

    const gateCol = el("div");
    gateCol.appendChild(el("div", "muted", "Release Gate Verdict"));
    gateCol.appendChild(el("span", "badge " + badgeTone(release.verdict), release.verdict + " (" + release.reason_code + ")"));
    gateCol.appendChild(el("p", "muted", release.reason_text));
    grid.appendChild(sourceCol);
    grid.appendChild(gateCol);
    overviewCard.appendChild(grid);
    sections.push(overviewCard);

    // 1b. Filterable Security & Review Findings card
    const findingsCard = el("section", "card");
    findingsCard.id = "findings-card";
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
    findingsCard.appendChild(filterRow);

    const findingsContainer = el("div");
    findingsContainer.id = "findings-table-container";
    const renderFindingsTable = () => {
      const sevVal = sevSelect.value;
      const kindVal = kindSelect.value;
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
      findingsContainer.replaceChildren(fTable);
    };
    sevSelect.addEventListener("change", renderFindingsTable);
    kindSelect.addEventListener("change", renderFindingsTable);
    searchInput.addEventListener("input", renderFindingsTable);
    renderFindingsTable();
    findingsCard.appendChild(findingsContainer);
    sections.push(findingsCard);

    // 2. Domains breakdown
    const domainCard = el("section", "card");
    domainCard.appendChild(el("h2", null, "Verification Domains"));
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
    domainCard.appendChild(domTable);
    sections.push(domainCard);

    // 3. Evidence ledger & payload inspector
    const evCard = el("section", "card");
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
      const evTable = el("table", "table");
      const evHead = el("thead");
      const evHeadRow = el("tr");
      for (const h of ["Evidence ID", "Kind", "Verdict", "Exit", "Summary", "Inspect"]) {
        evHeadRow.appendChild(el("th", null, h));
      }
      evHead.appendChild(evHeadRow);
      const evBody = el("tbody");
      for (const m of evidence.manifests) {
        const tr = el("tr");
        tr.appendChild(el("td", "mono", m.evidence_id));
        tr.appendChild(el("td", "mono", m.kind));
        const vTd = el("td");
        vTd.appendChild(el("span", "badge " + badgeTone(m.verdict), m.verdict));
        tr.appendChild(vTd);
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
      evCard.appendChild(evTable);
    }
    evCard.appendChild(detailBox);
    evCard.appendChild(artifactBox);
    sections.push(evCard);

    // 4. Controlled Execution Triggers
    const execCard = el("section", "card");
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

    root.replaceChildren(...sections);
  }

  async function init() {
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
