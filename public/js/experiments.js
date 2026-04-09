import { api } from "./api.js";
import { canManageExperiments, canRecordResults, isAdmin } from "./permissions.js";
import { requireAuth, showStatus, wireShell } from "./shell.js";
import { createDataTableController } from "./table-tools.js";
import { exportVisibleTableToCsv } from "./table-export.js";
import { getTeamColorStyle, renderTeamBadge } from "./team-colors.js";

const state = {
  user: null,
  mode: "PATIENT",
  sourceTypes: [],
  experiments: [],
  templates: [],
  teams: [],
  samples: [],
  formTeams: [],
  editingExperimentId: null,
  editingTemplateId: null,
  activeExperiment: null,
  experimentAssignments: [],
  assignmentResultsById: {},
  activeAssignmentId: null,
  templateMetricDraft: [],
  experimentModalReadOnly: false,
  experimentsTableTools: null,
  templatesTableTools: null,
};

const els = {
  tabExperiments: document.getElementById("tab-experiments"),
  tabTemplates: document.getElementById("tab-templates"),
  experimentsView: document.getElementById("experiments-view"),
  templatesView: document.getElementById("templates-view"),
  experimentsQuery: document.getElementById("experiments-query"),
  templatesQuery: document.getElementById("templates-query"),
  addExperimentBtn: document.getElementById("add-experiment-btn"),
  addTemplateBtn: document.getElementById("add-template-btn"),
  exportExperimentsBtn: document.getElementById("export-experiments-btn"),
  exportTemplatesBtn: document.getElementById("export-templates-btn"),
  experimentsList: document.getElementById("experiments-list"),
  templatesList: document.getElementById("templates-list"),
  experimentModal: document.getElementById("experiment-modal"),
  experimentModalTitle: document.getElementById("experiment-modal-title"),
  experimentModalClose: document.getElementById("experiment-modal-close"),
  experimentModalCancel: document.getElementById("experiment-modal-cancel"),
  experimentDeleteBtn: document.getElementById("experiment-delete-btn"),
  experimentForm: document.getElementById("experiment-form"),
  experimentSubmitBtn: document.getElementById("experiment-submit-btn"),
  experimentTeamSelect: document.getElementById("experiment-team-id"),
  experimentTemplateSelect: document.getElementById("experiment-template-id"),
  experimentResultsSection: document.getElementById("experiment-results-section"),
  experimentResultsHint: document.getElementById("experiment-results-hint"),
  experimentAssignmentControls: document.getElementById("experiment-assignment-controls"),
  experimentAssignmentSample: document.getElementById("experiment-assignment-sample"),
  experimentAssignBtn: document.getElementById("experiment-assign-btn"),
  experimentAssignmentsList: document.getElementById("experiment-assignments-list"),
  resultComposer: document.getElementById("result-composer"),
  resultComposerTitle: document.getElementById("result-composer-title"),
  resultFormHint: document.getElementById("result-form-hint"),
  resultMetricInputs: document.getElementById("result-metric-inputs"),
  resultSaveBtn: document.getElementById("result-save-btn"),
  experimentResultsList: document.getElementById("experiment-results-list"),
  templateModal: document.getElementById("template-modal"),
  templateModalTitle: document.getElementById("template-modal-title"),
  templateModalClose: document.getElementById("template-modal-close"),
  templateModalCancel: document.getElementById("template-modal-cancel"),
  templateForm: document.getElementById("template-form"),
  templateSubmitBtn: document.getElementById("template-submit-btn"),
  templateSourceType: document.getElementById("template-source-type"),
  templateMetrics: document.getElementById("template-metrics"),
  addTemplateMetricBtn: document.getElementById("add-template-metric-btn"),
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

function buildSampleHref(sampleId, sourceTypeCode = state.mode) {
  const query = new URLSearchParams({
    sampleId: String(sampleId),
    mode: String(sourceTypeCode || state.mode),
  });
  return `/samples.html?${query.toString()}`;
}

function currentTemplateById(templateId) {
  return state.templates.find((template) => template.id === templateId) || null;
}

function setView(viewName) {
  const showExperiments = viewName === "experiments";
  els.tabExperiments.classList.toggle("active", showExperiments);
  els.tabTemplates.classList.toggle("active", !showExperiments);
  els.experimentsView.classList.toggle("hidden", !showExperiments);
  els.templatesView.classList.toggle("hidden", showExperiments);
}

function applyPermissionUi() {
  const canManage = canManageExperiments(state.user);
  els.addExperimentBtn.classList.toggle("hidden", !canManage);
  els.addTemplateBtn.classList.toggle("hidden", !canManage);
}

function renderExperimentRows() {
  if (!state.experiments.length) {
    els.experimentsList.innerHTML = `<tr><td class="empty" colspan="6">No experiments for this source mode.</td></tr>`;
    state.experimentsTableTools?.refresh();
    return;
  }

  els.experimentsList.innerHTML = state.experiments
    .map((experiment) => {
      return `
      <tr class="team-accent-row" style="${getTeamColorStyle(experiment.teamId)}" data-open-experiment="${experiment.id}">
        <td><strong>${escapeHtml(experiment.name)}</strong></td>
        <td>${renderTeamBadge(experiment.teamId, experiment.teamName)}</td>
        <td>${escapeHtml(experiment.templateName || "-")}</td>
        <td>${escapeHtml(experiment.status)}</td>
        <td>${new Date(experiment.updatedAt).toLocaleString()}</td>
        <td>
          <button class="btn tiny" type="button" data-open-experiment="${experiment.id}">Open</button>
        </td>
      </tr>
    `;
    })
    .join("");

  state.experimentsTableTools?.refresh();
}

function renderTemplateRows() {
  if (!state.templates.length) {
    els.templatesList.innerHTML = `<tr><td class="empty" colspan="5">No templates for this source mode.</td></tr>`;
    state.templatesTableTools?.refresh();
    return;
  }

  els.templatesList.innerHTML = state.templates
    .map((template) => {
      const metricCount = Array.isArray(template.definition?.metrics) ? template.definition.metrics.length : 0;
      return `
      <tr>
        <td><strong>${escapeHtml(template.name)}</strong></td>
        <td>${escapeHtml(template.description || "-")}</td>
        <td>${metricCount}</td>
        <td>${new Date(template.updatedAt).toLocaleString()}</td>
        <td>
          ${
            canManageExperiments(state.user)
              ? `
            <button class="btn tiny" type="button" data-edit-template="${template.id}">Edit</button>
            <button class="btn tiny ghost" type="button" data-delete-template="${template.id}">Delete</button>`
              : `<span class="muted">Read only</span>`
          }
        </td>
      </tr>
    `;
    })
    .join("");

  state.templatesTableTools?.refresh();
}

function refreshExperimentFormOptions(selectedTeamId = null, selectedTemplateId = null) {
  els.experimentTeamSelect.innerHTML = state.formTeams
    .map((team) => `<option value="${team.id}" ${team.id === selectedTeamId ? "selected" : ""}>#${team.id} ${escapeHtml(team.name)}</option>`)
    .join("");

  els.experimentTemplateSelect.innerHTML = [
    `<option value="">No template</option>`,
    ...state.templates.map(
      (template) => `<option value="${template.id}" ${template.id === selectedTemplateId ? "selected" : ""}>${escapeHtml(template.name)}</option>`
    ),
  ].join("");
}

function currentExperimentTemplate() {
  const templateId = state.editingExperimentId
    ? state.activeExperiment?.templateId || null
    : (els.experimentTemplateSelect.value ? Number(els.experimentTemplateSelect.value) : null);
  return templateId ? currentTemplateById(templateId) : null;
}

function currentTemplateMetrics() {
  const template = currentExperimentTemplate();
  return Array.isArray(template?.definition?.metrics) ? template.definition.metrics : [];
}

function formatResultValue(result) {
  if (result.metricType === "NUMBER") {
    return result.valueNumber ?? "-";
  }
  if (result.metricType === "BOOLEAN") {
    if (result.valueBoolean === null || result.valueBoolean === undefined) {
      return "-";
    }
    return Number(result.valueBoolean) ? "True" : "False";
  }
  return result.valueText || "-";
}

function currentAssignmentResults() {
  if (!state.activeAssignmentId) {
    return [];
  }
  return state.assignmentResultsById[state.activeAssignmentId] || [];
}

function metricInputControl(metric, index, existingResult = null) {
  const metricType = String(metric.type || "TEXT").toUpperCase();
  const metricName = escapeHtml(metric.name);
  const unitSuffix = metric.unit ? ` (${escapeHtml(metric.unit)})` : "";
  const requiredText = metric.required ? "Required" : "Optional";
  const existingTextValue =
    existingResult && existingResult.valueText !== undefined && existingResult.valueText !== null
      ? String(existingResult.valueText)
      : "";
  const existingNumberValue =
    existingResult && existingResult.valueNumber !== undefined && existingResult.valueNumber !== null
      ? String(existingResult.valueNumber)
      : "";
  const existingBooleanValue =
    existingResult && existingResult.valueBoolean !== undefined && existingResult.valueBoolean !== null
      ? (Number(existingResult.valueBoolean) ? "true" : "false")
      : "";

  if (metricType === "NUMBER") {
    return `
      <label class="result-input-row">
        <span>${metricName} • NUMBER${unitSuffix} • ${requiredText}</span>
        <input data-result-index="${index}" data-result-type="NUMBER" type="number" step="any" value="${escapeHtml(existingNumberValue)}" />
      </label>
    `;
  }

  if (metricType === "BOOLEAN") {
    return `
      <label class="result-input-row">
        <span>${metricName} • BOOLEAN • ${requiredText}</span>
        <select data-result-index="${index}" data-result-type="BOOLEAN">
          <option value="" ${existingBooleanValue === "" ? "selected" : ""}>Select...</option>
          <option value="true" ${existingBooleanValue === "true" ? "selected" : ""}>True</option>
          <option value="false" ${existingBooleanValue === "false" ? "selected" : ""}>False</option>
        </select>
      </label>
    `;
  }

  return `
    <label class="result-input-row">
      <span>${metricName} • TEXT${unitSuffix} • ${requiredText}</span>
      <input data-result-index="${index}" data-result-type="TEXT" type="text" value="${escapeHtml(existingTextValue)}" />
    </label>
  `;
}

function renderResultMetricInputs() {
  const metrics = currentTemplateMetrics();
  const existingByMetricName = new Map(
    currentAssignmentResults().map((result) => [String(result.metricName), result])
  );

  if (!metrics.length) {
    els.resultFormHint.textContent = "This template has no metrics. Add metrics in Template settings first.";
    els.resultMetricInputs.innerHTML = `<p class="muted">No result fields available.</p>`;
    return;
  }

  els.resultFormHint.textContent = existingByMetricName.size
    ? "Update values for template metrics, then save."
    : "Fill values for template metrics, then save.";
  els.resultMetricInputs.innerHTML = metrics
    .map((metric, index) => metricInputControl(metric, index, existingByMetricName.get(String(metric.name)) || null))
    .join("");
}

function collectResultEntries() {
  const metrics = currentTemplateMetrics();
  const entries = [];

  for (let index = 0; index < metrics.length; index += 1) {
    const metric = metrics[index];
    const metricType = String(metric.type || "TEXT").toUpperCase();
    const input = els.resultMetricInputs.querySelector(`[data-result-index="${index}"]`);
    if (!input) {
      continue;
    }

    const rawValue = String(input.value || "").trim();
    if (!rawValue) {
      if (metric.required) {
        throw new Error(`Metric "${metric.name}" is required`);
      }
      continue;
    }

    let parsedValue = rawValue;
    if (metricType === "NUMBER") {
      parsedValue = Number(rawValue);
      if (Number.isNaN(parsedValue)) {
        throw new Error(`Metric "${metric.name}" must be numeric`);
      }
    } else if (metricType === "BOOLEAN") {
      parsedValue = rawValue === "true";
    }

    entries.push({
      metricName: metric.name,
      metricType,
      unit: metric.unit ? String(metric.unit) : null,
      value: parsedValue,
    });
  }

  return entries;
}

function availableSamplesForActiveExperiment() {
  if (!state.activeExperiment) {
    return [];
  }

  return state.samples.filter((sample) => {
    if (sample.sourceTypeCode !== state.mode) {
      return false;
    }
    if (isAdmin(state.user)) {
      return true;
    }
    return sample.teamId === state.activeExperiment.teamId;
  });
}

function renderAssignmentOptions() {
  if (state.experimentAssignments.length) {
    const linked = state.experimentAssignments[0];
    els.experimentAssignmentSample.innerHTML = `<option value="">Linked: ${escapeHtml(linked.sample.code)} • ${escapeHtml(
      linked.sample.sourceConfidentialId
    )}</option>`;
    els.experimentAssignmentSample.disabled = true;
    return;
  }

  const candidateSamples = availableSamplesForActiveExperiment();

  if (!candidateSamples.length) {
    els.experimentAssignmentSample.innerHTML = `<option value="">No available samples in this mode</option>`;
    els.experimentAssignmentSample.disabled = true;
    return;
  }

  els.experimentAssignmentSample.disabled = false;
  els.experimentAssignmentSample.innerHTML = candidateSamples
    .map(
      (sample) =>
        `<option value="${sample.id}">${escapeHtml(sample.code)} • ${escapeHtml(sample.sourceConfidentialId)} • ${escapeHtml(
          sample.teamName
        )}</option>`
    )
    .join("");
}

function renderAssignmentRows() {
  if (!state.experimentAssignments.length) {
    els.experimentAssignmentsList.innerHTML = `<tr><td class="empty" colspan="3">No sample linked to this experiment yet.</td></tr>`;
    return;
  }

  els.experimentAssignmentsList.innerHTML = state.experimentAssignments
    .map((assignment) => {
      const activeClass = assignment.id === state.activeAssignmentId ? "result-assignment-active " : "";
      const rowClass = `${activeClass}team-accent-row`;

      return `
        <tr class="${rowClass}" style="${getTeamColorStyle(assignment.sample.teamId)}">
          <td><a class="entity-link" href="${buildSampleHref(assignment.subsampleId, assignment.sample.sourceTypeCode)}">${escapeHtml(
            assignment.sample.code
          )}</a> (#${assignment.subsampleId})<br />${renderTeamBadge(
            assignment.sample.teamId,
            assignment.sample.teamName || `#${assignment.sample.teamId}`
          )}</td>
          <td><a class="entity-link" href="${buildSourceHref(
            assignment.sample.sourceId,
            assignment.sample.sourceTypeCode
          )}">${escapeHtml(assignment.sample.sourceConfidentialId)}</a></td>
          <td>${assignment.resultCount}</td>
        </tr>
      `;
    })
    .join("");
}

function renderAssignmentResults() {
  if (!state.activeAssignmentId) {
    els.experimentResultsList.innerHTML = `<tr><td class="empty" colspan="5">Link a sample to view and save results.</td></tr>`;
    return;
  }

  const results = state.assignmentResultsById[state.activeAssignmentId] || [];
  if (!results.length) {
    els.experimentResultsList.innerHTML = `<tr><td class="empty" colspan="5">No results recorded for this assignment.</td></tr>`;
    return;
  }

  els.experimentResultsList.innerHTML = results
    .map((result) => {
      return `
        <tr>
          <td>${escapeHtml(result.metricName)} • ${escapeHtml(result.metricType)}</td>
          <td>${escapeHtml(formatResultValue(result))}</td>
          <td>${escapeHtml(result.unit || "-")}</td>
          <td>${escapeHtml(result.recordedBy || "-")}</td>
          <td>${new Date(result.recordedAt).toLocaleString()}</td>
        </tr>
      `;
    })
    .join("");
}

function renderResultsSection() {
  const existingExperiment = Boolean(state.editingExperimentId);
  els.experimentResultsSection.classList.toggle("hidden", !existingExperiment);
  if (!existingExperiment) {
    return;
  }

  const hasLinkedSample = state.experimentAssignments.length > 0;
  els.experimentResultsHint.textContent = hasLinkedSample
    ? "One sample is linked. Enter results below."
    : "Link one sample to this experiment.";
  els.experimentAssignmentControls.classList.toggle("hidden", !canRecordResults(state.user) || hasLinkedSample);
  const metricCount = currentTemplateMetrics().length;
  els.resultSaveBtn.disabled = !canRecordResults(state.user) || metricCount === 0;

  renderAssignmentOptions();
  renderAssignmentRows();
  renderResultMetricInputs();
  renderAssignmentResults();

  const activeAssignment = state.experimentAssignments.find((assignment) => assignment.id === state.activeAssignmentId) || null;
  const showComposer = Boolean(activeAssignment && canRecordResults(state.user));
  els.resultComposer.classList.toggle("hidden", !showComposer);
  if (showComposer) {
    els.resultComposerTitle.textContent = `Record Result For ${activeAssignment.sample.code} • ${activeAssignment.sample.sourceConfidentialId}`;
  }
}

async function refreshAssignmentsForActiveExperiment() {
  if (!state.activeExperiment?.id) {
    state.experimentAssignments = [];
    state.activeAssignmentId = null;
    renderResultsSection();
    return;
  }

  const payload = await api(`/api/experiments/${state.activeExperiment.id}/assignments`, { method: "GET" });
  state.experimentAssignments = payload.assignments || [];

  if (!state.experimentAssignments.find((assignment) => assignment.id === state.activeAssignmentId)) {
    state.activeAssignmentId = state.experimentAssignments[0]?.id || null;
  }

  renderResultsSection();

  if (state.activeAssignmentId) {
    await loadAssignmentResults(state.activeAssignmentId, { force: true });
    renderResultsSection();
  }
}

async function loadAssignmentResults(assignmentId, { force = false } = {}) {
  if (!assignmentId) {
    return;
  }

  if (!force && state.assignmentResultsById[assignmentId]) {
    return;
  }

  const payload = await api(`/api/subsample-experiments/${assignmentId}/results`, { method: "GET" });
  state.assignmentResultsById[assignmentId] = payload.results || [];
}

function setExperimentModalReadOnly(readOnly) {
  state.experimentModalReadOnly = Boolean(readOnly);

  for (const field of els.experimentForm.querySelectorAll("[data-meta-field]")) {
    field.disabled = state.experimentModalReadOnly;
  }

  els.experimentSubmitBtn.classList.toggle("hidden", state.experimentModalReadOnly);
  els.experimentDeleteBtn.classList.toggle("hidden", state.experimentModalReadOnly || !state.editingExperimentId);
  els.experimentModalCancel.textContent = state.experimentModalReadOnly ? "Close" : "Cancel";
}

async function openExperimentModal(experiment = null) {
  if (!experiment && !canManageExperiments(state.user)) {
    showStatus("You do not have permission to create experiments", true);
    return;
  }

  if (!state.formTeams.length) {
    showStatus("No accessible team found for this account", true);
    return;
  }

  const readOnly = Boolean(experiment && !canManageExperiments(state.user));

  state.editingExperimentId = experiment?.id || null;
  state.activeExperiment = experiment ? { ...experiment } : null;
  state.experimentAssignments = [];
  state.assignmentResultsById = {};
  state.activeAssignmentId = null;

  if (!experiment) {
    els.experimentModalTitle.textContent = "Create Experiment";
    els.experimentSubmitBtn.textContent = "Create Experiment";
    els.experimentDeleteBtn.classList.add("hidden");
  } else {
    els.experimentModalTitle.textContent = readOnly ? `Experiment #${experiment.id}` : `Edit Experiment #${experiment.id}`;
    els.experimentSubmitBtn.textContent = "Save Changes";
    els.experimentDeleteBtn.classList.toggle("hidden", readOnly);
  }

  els.experimentForm.reset();
  refreshExperimentFormOptions(experiment?.teamId || state.formTeams[0]?.id || null, experiment?.templateId || null);
  els.experimentForm.elements.name.value = experiment?.name || "";
  els.experimentForm.elements.protocol.value = experiment?.protocol || "";
  els.experimentForm.elements.status.value = experiment?.status || "ACTIVE";
  setExperimentModalReadOnly(readOnly);
  renderResultsSection();

  els.experimentModal.classList.add("show");

  if (experiment) {
    try {
      await refreshAssignmentsForActiveExperiment();
    } catch (error) {
      showStatus(error.message, true);
    }
  }
}

function closeExperimentModal() {
  els.experimentModal.classList.remove("show");
  state.editingExperimentId = null;
  state.activeExperiment = null;
  state.experimentAssignments = [];
  state.assignmentResultsById = {};
  state.activeAssignmentId = null;
  els.experimentForm.reset();
  renderResultsSection();
  setExperimentModalReadOnly(false);
  els.experimentDeleteBtn.classList.add("hidden");
}

function renderTemplateMetricDraft() {
  if (!state.templateMetricDraft.length) {
    els.templateMetrics.innerHTML = `<p class="muted">No metrics yet. Add one to define this template.</p>`;
    return;
  }

  els.templateMetrics.innerHTML = state.templateMetricDraft
    .map((metric, index) => {
      return `
      <div class="template-metric-row" data-index="${index}">
        <input data-metric-name value="${escapeHtml(metric.name || "")}" placeholder="Metric name" />
        <select data-metric-type>
          <option value="TEXT" ${metric.type === "TEXT" ? "selected" : ""}>TEXT</option>
          <option value="NUMBER" ${metric.type === "NUMBER" ? "selected" : ""}>NUMBER</option>
          <option value="BOOLEAN" ${metric.type === "BOOLEAN" ? "selected" : ""}>BOOLEAN</option>
        </select>
        <input data-metric-unit value="${escapeHtml(metric.unit || "")}" placeholder="Unit" />
        <label class="grant-sensitive">
          <input data-metric-required type="checkbox" ${metric.required ? "checked" : ""} />
          Required
        </label>
        <button class="btn tiny ghost" type="button" data-remove-metric="${index}">Remove</button>
      </div>
    `;
    })
    .join("");
}

function collectTemplateMetricDraft() {
  const rows = Array.from(els.templateMetrics.querySelectorAll(".template-metric-row"));
  state.templateMetricDraft = rows.map((row) => ({
    name: String(row.querySelector("[data-metric-name]")?.value || "").trim(),
    type: String(row.querySelector("[data-metric-type]")?.value || "TEXT"),
    unit: String(row.querySelector("[data-metric-unit]")?.value || "").trim(),
    required: Boolean(row.querySelector("[data-metric-required]")?.checked),
  }));
}

function refreshTemplateModeOptions(selectedMode = state.mode) {
  els.templateSourceType.innerHTML = state.sourceTypes
    .map((type) => `<option value="${type.code}" ${type.code === selectedMode ? "selected" : ""}>${escapeHtml(type.name)}</option>`)
    .join("");
}

function openTemplateModal(template = null) {
  state.editingTemplateId = template?.id || null;
  els.templateModalTitle.textContent = template ? `Edit Template #${template.id}` : "Create Template";
  els.templateSubmitBtn.textContent = template ? "Save Changes" : "Create Template";
  els.templateForm.reset();
  refreshTemplateModeOptions(template?.sourceTypeCode || state.mode);
  els.templateForm.elements.name.value = template?.name || "";
  els.templateForm.elements.description.value = template?.description || "";
  state.templateMetricDraft = Array.isArray(template?.definition?.metrics)
    ? template.definition.metrics.map((metric) => ({ ...metric }))
    : [];
  renderTemplateMetricDraft();
  els.templateModal.classList.add("show");
}

function closeTemplateModal() {
  els.templateModal.classList.remove("show");
  state.editingTemplateId = null;
  state.templateMetricDraft = [];
  els.templateForm.reset();
}

async function refreshData() {
  const [experimentsPayload, templatesPayload, teamsPayload, samplesPayload, mePayload] = await Promise.all([
    api(`/api/experiments?sourceTypeCode=${encodeURIComponent(state.mode)}`, { method: "GET" }),
    api(`/api/experiment-templates?sourceTypeCode=${encodeURIComponent(state.mode)}`, { method: "GET" }),
    api("/api/teams", { method: "GET" }),
    api("/api/samples", { method: "GET" }),
    api("/api/auth/me", { method: "GET" }),
  ]);

  state.experiments = experimentsPayload.experiments || [];
  state.templates = templatesPayload.templates || [];
  state.teams = teamsPayload.teams || [];
  state.samples = samplesPayload.samples || [];

  if (isAdmin(state.user)) {
    state.formTeams = state.teams;
  } else {
    state.formTeams = (mePayload.teams || []).map((team) => ({ id: team.id, name: team.name }));
  }

  renderExperimentRows();
  renderTemplateRows();

  if (state.editingExperimentId && state.activeExperiment) {
    const refreshed = state.experiments.find((experiment) => experiment.id === state.editingExperimentId) || null;
    if (refreshed) {
      state.activeExperiment = { ...refreshed };
    }
    renderResultsSection();
  }
}

function wireEvents() {
  els.tabExperiments.addEventListener("click", () => setView("experiments"));
  els.tabTemplates.addEventListener("click", () => setView("templates"));

  els.addExperimentBtn.addEventListener("click", () => {
    void openExperimentModal();
  });
  els.experimentModalClose.addEventListener("click", closeExperimentModal);
  els.experimentModalCancel.addEventListener("click", closeExperimentModal);
  els.experimentDeleteBtn.addEventListener("click", async () => {
    if (!state.editingExperimentId) {
      return;
    }
    if (!window.confirm("Delete this experiment? Linked assignments and results will also be deleted.")) {
      return;
    }
    try {
      await api(`/api/experiments/${state.editingExperimentId}`, { method: "DELETE" });
      showStatus("Experiment deleted");
      closeExperimentModal();
      await refreshData();
    } catch (error) {
      showStatus(error.message, true);
    }
  });
  els.experimentModal.addEventListener("click", (event) => {
    if (event.target === els.experimentModal) {
      closeExperimentModal();
    }
  });

  els.experimentTemplateSelect.addEventListener("change", () => {
    const templateId = els.experimentTemplateSelect.value ? Number(els.experimentTemplateSelect.value) : null;
    if (state.activeExperiment) {
      state.activeExperiment.templateId = templateId;
    }
    renderResultsSection();
  });

  els.experimentForm.addEventListener("submit", async (event) => {
    event.preventDefault();

    if (state.experimentModalReadOnly) {
      closeExperimentModal();
      return;
    }

    if (!canManageExperiments(state.user)) {
      showStatus("You do not have permission to edit experiments", true);
      return;
    }

    try {
      const formData = new FormData(els.experimentForm);
      const teamId = Number(formData.get("teamId"));
      if (!Number.isInteger(teamId) || teamId <= 0) {
        throw new Error("Select a valid team");
      }

      const payload = {
        sourceTypeCode: state.mode,
        name: String(formData.get("name") || "").trim(),
        teamId,
        templateId: formData.get("templateId") ? Number(formData.get("templateId")) : null,
        protocol: String(formData.get("protocol") || "").trim() || null,
        status: formData.get("status"),
      };

      if (state.editingExperimentId) {
        await api(`/api/experiments/${state.editingExperimentId}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        showStatus("Experiment updated");
      } else {
        await api("/api/experiments", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        showStatus("Experiment created");
      }

      closeExperimentModal();
      await refreshData();
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.experimentAssignBtn.addEventListener("click", async () => {
    if (!state.activeExperiment?.id) {
      showStatus("Create and save experiment first", true);
      return;
    }

    if (!canRecordResults(state.user)) {
      showStatus("You do not have permission to link samples", true);
      return;
    }

    const sampleId = Number(els.experimentAssignmentSample.value);
    if (!Number.isInteger(sampleId) || sampleId <= 0) {
      showStatus("Select a valid sample to link", true);
      return;
    }

    try {
      await api(`/api/samples/${sampleId}/experiments`, {
        method: "POST",
        body: JSON.stringify({
          experimentId: state.activeExperiment.id,
          status: "PLANNED",
        }),
      });
      showStatus("Sample linked to experiment");
      await refreshAssignmentsForActiveExperiment();
      await refreshData();
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.resultSaveBtn.addEventListener("click", async () => {
    if (!canRecordResults(state.user)) {
      showStatus("You do not have permission to record results", true);
      return;
    }

    const assignmentId = state.activeAssignmentId;
    if (!assignmentId) {
      showStatus("Link one sample first", true);
      return;
    }

    try {
      const entries = collectResultEntries();
      if (!entries.length) {
        showStatus("Enter at least one result value", true);
        return;
      }

      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        await api(`/api/subsample-experiments/${assignmentId}/results`, {
          method: "POST",
          body: JSON.stringify({
            metricName: entry.metricName,
            metricType: entry.metricType,
            value: entry.value,
            unit: entry.unit,
            markCompleted: index === entries.length - 1,
          }),
        });
      }

      showStatus("Results saved");
      await loadAssignmentResults(assignmentId, { force: true });
      await refreshAssignmentsForActiveExperiment();
      await refreshData();
      renderResultsSection();
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.addTemplateBtn.addEventListener("click", () => openTemplateModal());
  els.templateModalClose.addEventListener("click", closeTemplateModal);
  els.templateModalCancel.addEventListener("click", closeTemplateModal);
  els.templateModal.addEventListener("click", (event) => {
    if (event.target === els.templateModal) {
      closeTemplateModal();
    }
  });

  els.addTemplateMetricBtn.addEventListener("click", () => {
    collectTemplateMetricDraft();
    state.templateMetricDraft.push({
      name: "",
      type: "TEXT",
      unit: "",
      required: false,
    });
    renderTemplateMetricDraft();
  });

  els.templateMetrics.addEventListener("click", (event) => {
    const removeButton = event.target.closest("[data-remove-metric]");
    if (!removeButton) {
      return;
    }

    collectTemplateMetricDraft();
    const index = Number(removeButton.dataset.removeMetric);
    state.templateMetricDraft = state.templateMetricDraft.filter((_, idx) => idx !== index);
    renderTemplateMetricDraft();
  });

  els.templateForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!canManageExperiments(state.user)) {
      showStatus("You do not have permission to edit templates", true);
      return;
    }

    try {
      collectTemplateMetricDraft();
      const formData = new FormData(els.templateForm);
      const payload = {
        sourceTypeCode: formData.get("sourceTypeCode"),
        name: String(formData.get("name") || "").trim(),
        description: String(formData.get("description") || "").trim() || null,
        definition: {
          metrics: state.templateMetricDraft.filter((metric) => metric.name),
        },
      };

      if (state.editingTemplateId) {
        await api(`/api/experiment-templates/${state.editingTemplateId}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        showStatus("Template updated");
      } else {
        await api("/api/experiment-templates", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        showStatus("Template created");
      }

      closeTemplateModal();
      await refreshData();
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.experimentsList.addEventListener("click", (event) => {
    const target = event.target.closest("[data-open-experiment]");
    if (!target) {
      return;
    }

    const experiment = state.experiments.find((item) => item.id === Number(target.dataset.openExperiment));
    if (experiment) {
      void openExperimentModal(experiment);
    }
  });

  els.templatesList.addEventListener("click", async (event) => {
    const editButton = event.target.closest("[data-edit-template]");
    if (editButton) {
      const template = state.templates.find((item) => item.id === Number(editButton.dataset.editTemplate));
      if (template) {
        openTemplateModal(template);
      }
      return;
    }

    const deleteButton = event.target.closest("[data-delete-template]");
    if (!deleteButton) {
      return;
    }

    const templateId = Number(deleteButton.dataset.deleteTemplate);
    const confirmed = window.confirm("Delete this template?");
    if (!confirmed) {
      return;
    }

    try {
      await api(`/api/experiment-templates/${templateId}`, { method: "DELETE" });
      showStatus("Template deleted");
      await refreshData();
    } catch (error) {
      showStatus(error.message, true);
    }
  });
}

async function init() {
  state.user = await requireAuth();
  if (!state.user) {
    return;
  }

  state.experimentsTableTools = createDataTableController({
    table: els.experimentsList.closest("table"),
    searchInput: els.experimentsQuery,
  });
  state.templatesTableTools = createDataTableController({
    table: els.templatesList.closest("table"),
    searchInput: els.templatesQuery,
  });
  els.exportExperimentsBtn?.addEventListener("click", () => {
    try {
      exportVisibleTableToCsv({
        table: els.experimentsList.closest("table"),
        filename: `${state.mode}-experiments`,
      });
      showStatus("Experiments exported");
    } catch (error) {
      showStatus(error.message, true);
    }
  });
  els.exportTemplatesBtn?.addEventListener("click", () => {
    try {
      exportVisibleTableToCsv({
        table: els.templatesList.closest("table"),
        filename: `${state.mode}-experiment-templates`,
      });
      showStatus("Templates exported");
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  applyPermissionUi();
  wireEvents();
  setView("experiments");

  try {
    await wireShell({
      activeKey: "experiments",
      user: state.user,
      pageTitle: "Experiments",
      onModeChange: async (mode, sourceTypes) => {
        state.mode = mode;
        state.sourceTypes = sourceTypes;
        await refreshData();
      },
    });
  } catch (error) {
    showStatus(error.message, true);
  }
}

init();
