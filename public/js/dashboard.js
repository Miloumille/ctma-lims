import { api } from "./api.js";
import { requireAuth, showStatus, wireShell } from "./shell.js";
import { sourceTypeIconBadgeHtml } from "./source-icons.js";

const CHART_CONFIG = {
  sources: {
    label: "Sources",
    color: "#4298d8",
    fill: "#87c6ef",
  },
  samples: {
    label: "Samples",
    color: "#2f7fbc",
    fill: "#91bde3",
  },
  experiments: {
    label: "Experiments",
    color: "#4ca68c",
    fill: "#98d7c5",
  },
  results: {
    label: "Results",
    color: "#d88b42",
    fill: "#efc188",
  },
};

const state = {
  mode: "PATIENT",
  modeLabel: "Patient",
  teams: [],
  selectedTeamId: "",
};

const els = {
  pageTitle: document.getElementById("page-title"),
  modeBadge: document.getElementById("mode-badge"),
  teamFilter: document.getElementById("dashboard-team-filter"),
  kpiSources: document.getElementById("kpi-sources"),
  kpiSamples: document.getElementById("kpi-samples"),
  kpiExperiments: document.getElementById("kpi-experiments"),
  kpiResults: document.getElementById("kpi-results"),
  sourceList: document.getElementById("source-list"),
  chartSources: document.getElementById("chart-sources"),
  chartSamples: document.getElementById("chart-samples"),
  chartExperiments: document.getElementById("chart-experiments"),
  chartResults: document.getElementById("chart-results"),
  chartSummarySources: document.getElementById("chart-summary-sources"),
  chartSummarySamples: document.getElementById("chart-summary-samples"),
  chartSummaryExperiments: document.getElementById("chart-summary-experiments"),
  chartSummaryResults: document.getElementById("chart-summary-results"),
};

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function buildSourceHref(sourceId, sourceTypeCode = state.mode) {
  const query = new URLSearchParams({
    sourceId: String(sourceId),
    mode: String(sourceTypeCode || state.mode),
  });
  return `/sources.html?${query.toString()}`;
}

function setModeLabel(sourceTypes) {
  const found = sourceTypes.find((type) => type.code === state.mode);
  state.modeLabel = found ? found.name : state.mode;
  els.modeBadge.innerHTML = `${sourceTypeIconBadgeHtml(state.mode, "", 20)} ${state.modeLabel}`;
}

function renderTeamFilter() {
  const options = [`<option value="">All accessible teams</option>`];
  for (const team of state.teams) {
    const selected = String(team.id) === String(state.selectedTeamId) ? "selected" : "";
    options.push(`<option value="${team.id}" ${selected}>${escapeHtml(team.name)}</option>`);
  }
  els.teamFilter.innerHTML = options.join("");
}

function formatDayLabel(dateString) {
  const date = new Date(`${dateString}T00:00:00`);
  if (Number.isNaN(date.getTime())) {
    return dateString;
  }
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function renderLineChart(container, summaryEl, series, config) {
  if (!container || !summaryEl) {
    return;
  }

  const safeSeries = Array.isArray(series) ? series : [];
  const total = safeSeries.reduce((sum, item) => sum + Number(item.count || 0), 0);
  const peak = safeSeries.reduce((max, item) => Math.max(max, Number(item.count || 0)), 0);
  summaryEl.textContent = `Last 30 days • Total ${total}`;

  if (!safeSeries.length) {
    container.innerHTML = `<div class="chart-empty">No data available.</div>`;
    return;
  }

  const width = 320;
  const height = 190;
  const padding = { top: 16, right: 16, bottom: 28, left: 28 };
  const innerWidth = width - padding.left - padding.right;
  const innerHeight = height - padding.top - padding.bottom;
  const maxValue = Math.max(peak, 1);
  const stepX = safeSeries.length > 1 ? innerWidth / (safeSeries.length - 1) : 0;

  const points = safeSeries.map((item, index) => {
    const count = Number(item.count || 0);
    const x = padding.left + stepX * index;
    const y = padding.top + innerHeight - (count / maxValue) * innerHeight;
    return { x, y, count, date: item.date };
  });

  const linePath = points
    .map((point, index) => `${index === 0 ? "M" : "L"} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`)
    .join(" ");
  const areaPath = `${linePath} L ${padding.left + innerWidth} ${padding.top + innerHeight} L ${padding.left} ${
    padding.top + innerHeight
  } Z`;
  const firstLabel = formatDayLabel(points[0]?.date || "");
  const lastLabel = formatDayLabel(points[points.length - 1]?.date || "");

  container.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(config.label)} volume over time">
      <line class="chart-grid-line" x1="${padding.left}" y1="${padding.top + innerHeight}" x2="${width - padding.right}" y2="${
        padding.top + innerHeight
      }"></line>
      <line class="chart-grid-line" x1="${padding.left}" y1="${padding.top + innerHeight / 2}" x2="${width - padding.right}" y2="${
        padding.top + innerHeight / 2
      }"></line>
      <line class="chart-axis-line" x1="${padding.left}" y1="${padding.top}" x2="${padding.left}" y2="${
        padding.top + innerHeight
      }"></line>
      <line class="chart-axis-line" x1="${padding.left}" y1="${padding.top + innerHeight}" x2="${width - padding.right}" y2="${
        padding.top + innerHeight
      }"></line>
      <path class="chart-area" d="${areaPath}" fill="${config.fill}"></path>
      <path class="chart-line" d="${linePath}" stroke="${config.color}"></path>
      ${points
        .map(
          (point) =>
            `<circle class="chart-point" cx="${point.x.toFixed(2)}" cy="${point.y.toFixed(2)}" r="3.2" fill="${config.color}">
              <title>${escapeHtml(formatDayLabel(point.date))}: ${point.count}</title>
            </circle>`
        )
        .join("")}
      <text class="chart-label" x="${padding.left}" y="${height - 8}">${escapeHtml(firstLabel)}</text>
      <text class="chart-label" x="${width - padding.right}" y="${height - 8}" text-anchor="end">${escapeHtml(lastLabel)}</text>
      <text class="chart-label" x="8" y="${padding.top + 4}">${maxValue}</text>
      <text class="chart-label" x="12" y="${padding.top + innerHeight}">0</text>
    </svg>
  `;
}

function renderRecentSources(sources) {
  const rows = Array.isArray(sources) ? sources : [];
  if (!rows.length) {
    els.sourceList.innerHTML = `<li>No sources match the current filters.</li>`;
    return;
  }

  els.sourceList.innerHTML = rows
    .map((source) => {
      const createdAt = new Date(source.createdAt);
      const createdLabel = Number.isNaN(createdAt.getTime()) ? source.createdAt : createdAt.toLocaleString();
      return `
        <li>
          <a class="entity-link" href="${buildSourceHref(source.id, source.sourceTypeCode)}">
            <strong>${escapeHtml(createdLabel)}</strong> - ${escapeHtml(source.confidentialId)} - ${escapeHtml(source.title)}
          </a>
        </li>
      `;
    })
    .join("");
}

async function refreshMetrics() {
  const params = new URLSearchParams({
    sourceTypeCode: state.mode,
  });
  if (state.selectedTeamId) {
    params.set("teamId", state.selectedTeamId);
  }

  const payload = await api(`/api/dashboard?${params.toString()}`, { method: "GET" });

  els.kpiSources.textContent = String(payload.metrics?.sources ?? 0);
  els.kpiSamples.textContent = String(payload.metrics?.samples ?? 0);
  els.kpiExperiments.textContent = String(payload.metrics?.experiments ?? 0);
  els.kpiResults.textContent = String(payload.metrics?.results ?? 0);

  renderLineChart(els.chartSources, els.chartSummarySources, payload.series?.sources, CHART_CONFIG.sources);
  renderLineChart(els.chartSamples, els.chartSummarySamples, payload.series?.samples, CHART_CONFIG.samples);
  renderLineChart(
    els.chartExperiments,
    els.chartSummaryExperiments,
    payload.series?.experiments,
    CHART_CONFIG.experiments
  );
  renderLineChart(els.chartResults, els.chartSummaryResults, payload.series?.results, CHART_CONFIG.results);
  renderRecentSources(payload.recentSources || []);
}

async function init() {
  const user = await requireAuth();
  if (!user) {
    return;
  }

  try {
    const teamPayload = await api("/api/teams", { method: "GET" });
    state.teams = Array.isArray(teamPayload.teams) ? teamPayload.teams : [];
    renderTeamFilter();

    els.teamFilter.addEventListener("change", async () => {
      state.selectedTeamId = String(els.teamFilter.value || "");
      await refreshMetrics();
    });

    await wireShell({
      activeKey: "dashboard",
      user,
      pageTitle: "Dashboard",
      onModeChange: async (mode, sourceTypes) => {
        state.mode = mode;
        setModeLabel(sourceTypes);
        await refreshMetrics();
      },
    });
  } catch (error) {
    showStatus(error.message, true);
  }
}

init();
