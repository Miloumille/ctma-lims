import { api } from "./api.js";
import { normalizeModeCode } from "./modes.js";
import { requireAuth, setActiveMode, showStatus, wireShell } from "./shell.js";
import { createDataTableController } from "./table-tools.js";
import { exportVisibleTableToCsv } from "./table-export.js";
import { getTeamColorStyle, renderTeamBadge } from "./team-colors.js";

const state = {
  user: null,
  mode: "PATIENT",
  sourceTypes: [],
  sources: [],
  teams: [],
  samples: [],
  editingSampleId: null,
  pendingOpenSampleId: null,
  tableTools: null,
};

const els = {
  query: document.getElementById("samples-query"),
  tableHead: document.getElementById("samples-table-head"),
  tableBody: document.getElementById("samples-table-body"),
  addButton: document.getElementById("add-sample-btn"),
  exportButton: document.getElementById("export-samples-btn"),
  modal: document.getElementById("sample-modal"),
  modalTitle: document.getElementById("sample-modal-title"),
  modalClose: document.getElementById("sample-modal-close"),
  modalCancel: document.getElementById("sample-modal-cancel"),
  deleteButton: document.getElementById("sample-delete-btn"),
  submitButton: document.getElementById("sample-submit-btn"),
  form: document.getElementById("sample-form"),
  sourceSelect: document.getElementById("sample-source-id"),
  teamSelect: document.getElementById("sample-team-id"),
};

function currentType() {
  return state.sourceTypes.find((type) => type.code === state.mode) || null;
}

function modeLabel() {
  const type = currentType();
  return type ? type.name : state.mode;
}

function isLegacyTrapField(field) {
  return /^trap[\s_]?id$/i.test(String(field?.key || ""));
}

function modePublicFields() {
  return (currentType()?.structure?.publicFields || []).filter((field) => !isLegacyTrapField(field));
}

function filteredSources() {
  return state.sources.filter((source) => source.sourceTypeCode === state.mode);
}

function filteredSamples() {
  return state.samples.filter((sample) => {
    return sample.sourceTypeCode === state.mode;
  });
}

function parseOpenSampleIntent() {
  const url = new URL(window.location.href);
  const modeFromUrl = normalizeModeCode(url.searchParams.get("mode"));
  if (modeFromUrl) {
    setActiveMode(modeFromUrl);
  }

  const sampleId = Number(url.searchParams.get("sampleId"));
  if (Number.isInteger(sampleId) && sampleId > 0) {
    state.pendingOpenSampleId = sampleId;
  }
}

function clearQueryParam(paramName) {
  const url = new URL(window.location.href);
  if (!url.searchParams.has(paramName)) {
    return;
  }
  url.searchParams.delete(paramName);
  const nextUrl = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState({}, "", nextUrl);
}

function buildSourceHref(sample) {
  const query = new URLSearchParams({
    sourceId: String(sample.sourceId),
    mode: String(sample.sourceTypeCode || state.mode),
  });
  return `/sources.html?${query.toString()}`;
}

function buildSampleHref(sample) {
  const query = new URLSearchParams({
    sampleId: String(sample.id),
    mode: String(sample.sourceTypeCode || state.mode),
  });
  return `/samples.html?${query.toString()}`;
}

function formatValue(value, type) {
  if (value === undefined || value === null || value === "") {
    return "-";
  }

  if (type === "date") {
    const date = new Date(String(value));
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString();
  }

  return String(value);
}

function renderTableHead() {
  const dynamicHeaders = modePublicFields()
    .slice(0, 3)
    .map((field) => `<th class="col-field col-field-${field.key}">${field.label}</th>`)
    .join("");

  els.tableHead.innerHTML = `
    <tr>
      <th>ID</th>
      <th>Sample Code</th>
      <th class="col-status">Status</th>
      <th>Source ID</th>
      <th>Source Title</th>
      ${dynamicHeaders}
      <th>Team</th>
      <th>Location</th>
      <th>Created At</th>
      <th data-nosort="1">Actions</th>
    </tr>
  `;
}

function wireSampleActions() {
  for (const button of els.tableBody.querySelectorAll("[data-edit-sample]")) {
    button.addEventListener("click", () => {
      openEditModal(Number(button.dataset.editSample));
    });
  }
}

function renderSamples() {
  renderTableHead();
  const rows = filteredSamples();

  if (!rows.length) {
    const colspan = 9 + Math.min(3, modePublicFields().length);
    els.tableBody.innerHTML = `<tr><td colspan="${colspan}" class="empty">No samples in this mode.</td></tr>`;
    state.tableTools?.refresh();
    return;
  }

  els.tableBody.innerHTML = rows
    .map((sample) => {
      const detailsCells = modePublicFields()
        .slice(0, 3)
        .map((field) => `<td class="col-field col-field-${field.key}">${formatValue(sample.sourcePublicData?.[field.key], field.type)}</td>`)
        .join("");

      return `
      <tr class="team-accent-row" style="${getTeamColorStyle(sample.teamId)}">
        <td>#${sample.id}</td>
        <td><a class="entity-link" href="${buildSampleHref(sample)}"><strong>${sample.code}</strong></a></td>
        <td class="col-status">${sample.status}</td>
        <td><a class="entity-link" href="${buildSourceHref(sample)}">${sample.sourceConfidentialId}</a></td>
        <td><a class="entity-link" href="${buildSourceHref(sample)}">${sample.sourceTitle || "-"}</a></td>
        ${detailsCells}
        <td>${renderTeamBadge(sample.teamId, sample.teamName || "Team")}</td>
        <td>${sample.location || "-"}</td>
        <td>${new Date(sample.createdAt).toLocaleString()}</td>
        <td><button class="btn tiny" type="button" data-edit-sample="${sample.id}">Edit</button></td>
      </tr>
    `;
    })
    .join("");

  wireSampleActions();
  state.tableTools?.refresh();
}

function fillSourceOptions(options, selectedId) {
  els.sourceSelect.innerHTML = options
    .map(
      (source) =>
        `<option value="${source.id}" ${source.id === selectedId ? "selected" : ""}>#${source.id} ${source.confidentialId} - ${source.title}</option>`
    )
    .join("");
}

function refreshFormOptions(selectedSourceId = null, selectedTeamId = null, includeAllSources = false) {
  const sourceOptions = includeAllSources ? state.sources : filteredSources();
  fillSourceOptions(sourceOptions, selectedSourceId);

  els.teamSelect.innerHTML = state.teams
    .map(
      (team) =>
        `<option value="${team.id}" ${team.id === selectedTeamId ? "selected" : ""}>#${team.id} ${team.name}</option>`
    )
    .join("");
}

function openCreateModal() {
  state.editingSampleId = null;
  els.modalTitle.textContent = `Create Sample In Mode: ${modeLabel()}`;
  els.submitButton.textContent = "Create sample";
  els.deleteButton.classList.add("hidden");
  els.form.reset();
  refreshFormOptions(null, null, false);

  if (!els.sourceSelect.options.length) {
    showStatus("No source available in this mode. Create a source first.", true);
    return;
  }

  els.modal.classList.add("show");
}

function openEditModal(sampleId) {
  const sample = state.samples.find((item) => item.id === sampleId);
  if (!sample) {
    showStatus("Sample not found in local list", true);
    return;
  }

  state.editingSampleId = sample.id;
  els.modalTitle.textContent = `Edit Sample #${sample.id}`;
  els.submitButton.textContent = "Save changes";
  els.deleteButton.classList.remove("hidden");
  els.form.reset();

  refreshFormOptions(sample.sourceId, sample.teamId, true);
  els.form.elements.code.value = sample.code || "";
  els.form.elements.status.value = sample.status || "RECEIVED";
  els.form.elements.location.value = sample.location || "";

  els.modal.classList.add("show");
  clearQueryParam("sampleId");
}

function closeModal() {
  els.modal.classList.remove("show");
  els.form.reset();
  state.editingSampleId = null;
  els.modalTitle.textContent = `Create Sample In Mode: ${modeLabel()}`;
  els.submitButton.textContent = "Create sample";
  els.deleteButton.classList.add("hidden");
}

async function refreshData() {
  const [samplePayload, sourcePayload, teamPayload] = await Promise.all([
    api("/api/samples", { method: "GET" }),
    api("/api/sources", { method: "GET" }),
    api("/api/teams", { method: "GET" }),
  ]);

  state.samples = samplePayload.samples;
  state.sources = sourcePayload.sources;
  state.teams = teamPayload.teams;

  renderSamples();
  refreshFormOptions();

  if (state.pendingOpenSampleId) {
    const targetSample = state.samples.find((sample) => sample.id === state.pendingOpenSampleId);
    if (targetSample) {
      const sampleIdToOpen = state.pendingOpenSampleId;
      state.pendingOpenSampleId = null;
      openEditModal(sampleIdToOpen);
    }
  }
}

async function init() {
  state.user = await requireAuth();
  if (!state.user) {
    return;
  }

  parseOpenSampleIntent();

  try {
    await wireShell({
      activeKey: "samples",
      user: state.user,
      pageTitle: "Samples",
      onModeChange: async (mode, sourceTypes) => {
        state.mode = mode;
        state.sourceTypes = sourceTypes;
        await refreshData();
      },
    });
  } catch (error) {
    showStatus(error.message, true);
    return;
  }

  state.tableTools = createDataTableController({
    table: els.tableBody.closest("table"),
    searchInput: els.query,
  });
  els.exportButton?.addEventListener("click", () => {
    try {
      exportVisibleTableToCsv({
        table: els.tableBody.closest("table"),
        filename: `${state.mode}-samples`,
        excludeHeaders: ["Source ID"],
      });
      showStatus("Samples exported");
    } catch (error) {
      showStatus(error.message, true);
    }
  });
  els.addButton.addEventListener("click", openCreateModal);
  els.modalClose.addEventListener("click", closeModal);
  els.modalCancel.addEventListener("click", closeModal);
  els.deleteButton.addEventListener("click", async () => {
    if (!state.editingSampleId) {
      return;
    }
    if (!window.confirm("Delete this sample? Linked experiment assignments and results will also be deleted.")) {
      return;
    }
    try {
      await api(`/api/samples/${state.editingSampleId}`, { method: "DELETE" });
      showStatus("Sample deleted");
      closeModal();
      await refreshData();
    } catch (error) {
      showStatus(error.message, true);
    }
  });
  els.modal.addEventListener("click", (event) => {
    if (event.target === els.modal) {
      closeModal();
    }
  });

  els.form.addEventListener("submit", async (event) => {
    event.preventDefault();

    try {
      const formData = new FormData(els.form);
      const payload = {
        sourceId: Number(formData.get("sourceId")),
        teamId: Number(formData.get("teamId")),
        code: formData.get("code") || null,
        status: formData.get("status"),
        location: formData.get("location") || null,
      };

      if (state.editingSampleId) {
        await api(`/api/samples/${state.editingSampleId}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        showStatus("Sample updated");
      } else {
        await api("/api/samples", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        showStatus("Sample created");
      }

      closeModal();
      await refreshData();
    } catch (error) {
      showStatus(error.message, true);
    }
  });
}

init();
