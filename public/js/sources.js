import { api } from "./api.js";
import { createSourceAccessController } from "./sources-access.js";
import { createMosquitoIdentificationMethodsController } from "./sources-identification-methods.js";
import { createSourcesTaxonomyController } from "./sources-taxonomy.js";
import { normalizeModeCode } from "./modes.js";
import { canCreateSources, canManageMosquitoTaxonomy, canManageSourceAccess } from "./permissions.js";
import { requireAuth, setActiveMode, showStatus, wireShell } from "./shell.js?v=2026-04-03-matrix-removed";
import { createDataTableController } from "./table-tools.js";
import { exportVisibleTableToCsv } from "./table-export.js";
import { getTeamColorStyle, renderTeamBadge } from "./team-colors.js";

const state = {
  mode: "PATIENT",
  sourceTypes: [],
  sources: [],
  teams: [],
  waypoints: [],
  taxonomy: [],
  identificationMethods: [],
  user: null,
  editingSourceId: null,
  editingSourceTypeCode: null,
  pendingOpenSourceId: null,
  sourceExperiments: [],
  currentSourceCreatorId: null,
  excludedUserIds: new Set(),
  teamMembersByTeam: new Map(),
  loadingTeamMembers: new Set(),
  canEdit: false,
  canCreate: false,
  canManageGrants: false,
  canManageTaxonomy: false,
  activeTaxonomySpeciesId: null,
  editingTaxonomySpeciesId: null,
  editingTaxonomySubspeciesId: null,
  editingIdentificationMethodId: null,
  tableTools: null,
};

const els = {
  query: document.getElementById("sources-query"),
  tableHead: document.getElementById("sources-table-head"),
  tableBody: document.getElementById("sources-table-body"),
  addButton: document.getElementById("add-source-btn"),
  exportButton: document.getElementById("export-sources-btn"),
  modal: document.getElementById("source-modal"),
  modalTitle: document.getElementById("source-modal-title"),
  modalClose: document.getElementById("source-modal-close"),
  modalCancel: document.getElementById("source-modal-cancel"),
  deleteButton: document.getElementById("source-delete-btn"),
  submitButton: document.getElementById("source-submit-btn"),
  form: document.getElementById("source-form"),
  sourceTypeSelect: document.getElementById("source-type-select"),
  teamGrantList: document.getElementById("source-team-grants"),
  teamGrantSection: document.getElementById("source-team-grants-section"),
  memberAccessSection: document.getElementById("source-member-access-section"),
  memberAccessList: document.getElementById("source-member-access"),
  waypointSection: document.getElementById("source-waypoint-section"),
  waypointSelect: document.getElementById("source-waypoint-select"),
  publicFields: document.getElementById("source-public-fields"),
  taxonomyModal: document.getElementById("taxonomy-modal"),
  taxonomyModalClose: document.getElementById("taxonomy-modal-close"),
  taxonomyModalCancel: document.getElementById("taxonomy-modal-cancel"),
  taxonomySpeciesInput: document.getElementById("taxonomy-species-input"),
  taxonomySpeciesSubmit: document.getElementById("taxonomy-species-submit"),
  taxonomySpeciesList: document.getElementById("taxonomy-species-list"),
  taxonomySubspeciesLabel: document.getElementById("taxonomy-subspecies-label"),
  taxonomySubspeciesInput: document.getElementById("taxonomy-subspecies-input"),
  taxonomySubspeciesSubmit: document.getElementById("taxonomy-subspecies-submit"),
  taxonomySubspeciesList: document.getElementById("taxonomy-subspecies-list"),
  identificationMethodModal: document.getElementById("identification-method-modal"),
  identificationMethodModalClose: document.getElementById("identification-method-modal-close"),
  identificationMethodModalCancel: document.getElementById("identification-method-modal-cancel"),
  identificationMethodInput: document.getElementById("identification-method-input"),
  identificationMethodSubmit: document.getElementById("identification-method-submit"),
  identificationMethodList: document.getElementById("identification-method-list"),
  sourceExperimentsSection: document.getElementById("source-experiments-section"),
  sourceExperimentsList: document.getElementById("source-experiments-list"),
};

const taxonomyController = createSourcesTaxonomyController({
  state,
  els,
  api,
  showStatus,
  escapeHtml,
  isMosqType,
  canManageTaxonomy: () => state.canManageTaxonomy,
  captureStructuredFieldValues: (...args) => captureStructuredFieldValues(...args),
  rerenderStructuredFieldsPreservingValues: (...args) => rerenderStructuredFieldsPreservingValues(...args),
});

const accessController = createSourceAccessController({
  state,
  els,
  api,
  showStatus,
  escapeHtml,
  renderTeamBadge,
  updateSourceModalSections: (...args) => updateSourceModalSections(...args),
});

const identificationMethodsController = createMosquitoIdentificationMethodsController({
  state,
  els,
  api,
  showStatus,
  escapeHtml,
  canManageMethods: () => state.canManageTaxonomy,
  captureStructuredFieldValues: (...args) => captureStructuredFieldValues(...args),
  rerenderStructuredFieldsPreservingValues: (...args) => rerenderStructuredFieldsPreservingValues(...args),
});

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function getTypeByCode(code) {
  return state.sourceTypes.find((type) => type.code === code) || null;
}

function currentType() {
  return getTypeByCode(state.mode);
}

function currentModeLabel() {
  const type = currentType();
  return type ? type.name : state.mode;
}

function findTaxonomySpeciesById(speciesId) {
  return taxonomyController.findSpeciesById(speciesId);
}

function findTaxonomySpeciesByName(name) {
  return taxonomyController.findSpeciesByName(name);
}

function getTaxonomySubspecies(speciesName) {
  return taxonomyController.getSubspecies(speciesName);
}

function stripLegacyTrapField(fields) {
  return (Array.isArray(fields) ? fields : []).filter(
    (field) => !/^trap[\s_]?id$/i.test(String(field?.key || ""))
  );
}

function stripLegacyMicroMatrixField(fields, typeCode) {
  const normalizedType = String(typeCode || "").toUpperCase();
  if (normalizedType !== "MICRO") {
    return Array.isArray(fields) ? fields : [];
  }

  return (Array.isArray(fields) ? fields : []).filter((field) => String(field?.key || "") !== "matrix");
}

function structureForType(code) {
  const structure = getTypeByCode(code)?.structure || { publicFields: [], sensitiveFields: [] };
  const publicFields = stripLegacyMicroMatrixField(stripLegacyTrapField(structure.publicFields), code);
  const sensitiveFields = stripLegacyTrapField(structure.sensitiveFields);
  return {
    publicFields,
    sensitiveFields,
  };
}

function isMosqType(code) {
  return String(code || "").toUpperCase() === "MOSQ";
}

function renderMosquitoIdentificationMethodControl(scope, field) {
  return identificationMethodsController.renderControl(scope, field);
}

function formatLinkedSourceValue(sourceId) {
  const linkedSource = state.sources.find((source) => source.id === Number(sourceId));
  if (!linkedSource) {
    return `#${sourceId}`;
  }

  return `${linkedSource.confidentialId || `#${linkedSource.id}`} • ${linkedSource.title || "Untitled"} • ${linkedSource.sourceTypeCode}`;
}

function formatValue(value, field) {
  if (value === undefined || value === null || value === "") {
    return "-";
  }

  if (field?.type === "source") {
    return formatLinkedSourceValue(value);
  }

  if (field?.type === "date") {
    const date = new Date(String(value));
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString();
  }

  if (field?.type === "number") {
    return Number(value).toString();
  }

  return String(value).replace(/\s+/g, " ").trim();
}

function buildWaypointContentHref(waypointId) {
  const params = new URLSearchParams({
    waypointId: String(waypointId),
    view: "content",
  });
  return `/geodata.html?${params.toString()}`;
}

function filteredSources() {
  return state.sources.filter((source) => {
    return source.sourceTypeCode === state.mode;
  });
}

function parseOpenSourceIntent() {
  const url = new URL(window.location.href);
  const modeFromUrl = normalizeModeCode(url.searchParams.get("mode"));
  if (modeFromUrl) {
    setActiveMode(modeFromUrl);
  }

  const sourceId = Number(url.searchParams.get("sourceId"));
  if (Number.isInteger(sourceId) && sourceId > 0) {
    state.pendingOpenSourceId = sourceId;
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

function renderSourceTableHead() {
  const structure = structureForType(state.mode);
  const tableFields = structure.publicFields.filter((field) => !field.hiddenInTable);
  const waypointHeader = isMosqType(state.mode) ? "<th class=\"col-waypoint\">Waypoint</th>" : "";
  const dynamicHeaders = tableFields
    .map((field) => {
      const label =
        isMosqType(state.mode) && field.key === "species" && state.canManageTaxonomy
          ? `<span class="table-head-inline">${escapeHtml(field.label)}<button class="icon-inline-btn" type="button" data-open-taxonomy aria-label="Manage mosquito taxonomy">🔧</button></span>`
          : isMosqType(state.mode) && field.key === "identification_method" && state.canManageTaxonomy
            ? `<span class="table-head-inline">${escapeHtml(field.label)}<button class="icon-inline-btn" type="button" data-open-identification-methods aria-label="Manage identification methods">🔧</button></span>`
          : escapeHtml(field.label);
      return `<th class="col-field col-field-${field.key}">${label}</th>`;
    })
    .join("");

  els.tableHead.innerHTML = `
    <tr>
      <th>ID</th>
      <th>Confidential ID</th>
      <th>Title</th>
      ${waypointHeader}
      ${dynamicHeaders}
      <th>Team</th>
      <th>Created By</th>
      <th>Created At</th>
      ${state.canEdit ? "<th data-nosort=\"1\">Actions</th>" : ""}
    </tr>
  `;

  const taxonomyTrigger = els.tableHead.querySelector("[data-open-taxonomy]");
  if (taxonomyTrigger) {
    taxonomyTrigger.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      openTaxonomyModal();
    });
  }

  const methodsTrigger = els.tableHead.querySelector("[data-open-identification-methods]");
  if (methodsTrigger) {
    methodsTrigger.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      identificationMethodsController.openModal(false);
    });
  }
}

function renderSourceTeamBadges(source) {
  const teamIds = Array.isArray(source.teamIds) ? source.teamIds : [];
  const teamNames = Array.isArray(source.teamNames) ? source.teamNames : [];
  if (!teamIds.length && !teamNames.length) {
    return "-";
  }

  return teamNames
    .map((teamName, index) => renderTeamBadge(teamIds[index], teamName || "Team"))
    .join(" ");
}

function wireRowActions() {
  for (const button of els.tableBody.querySelectorAll("[data-open-source]")) {
    button.addEventListener("click", async () => {
      await openEditModal(Number(button.dataset.openSource));
    });
  }

  for (const button of els.tableBody.querySelectorAll("[data-edit-source]")) {
    button.addEventListener("click", async () => {
      await openEditModal(Number(button.dataset.editSource));
    });
  }
}

function renderSources() {
  const rows = filteredSources();
  const structure = structureForType(state.mode);
  const tableFields = structure.publicFields.filter((field) => !field.hiddenInTable);

  renderSourceTableHead();

  if (!rows.length) {
    const colspan = 6 + tableFields.length + (isMosqType(state.mode) ? 1 : 0) + (state.canEdit ? 1 : 0);
    els.tableBody.innerHTML = `<tr><td colspan="${colspan}" class="empty">No sources in this mode.</td></tr>`;
    state.tableTools?.refresh();
    return;
  }

  els.tableBody.innerHTML = rows
    .map((source) => {
      const publicDataCells = tableFields
        .map(
          (field) =>
            `<td class="col-field col-field-${field.key}">${escapeHtml(formatValue(source.publicData?.[field.key], field))}</td>`
        )
        .join("");
      const waypointCell = isMosqType(state.mode)
        ? `<td class="col-waypoint">${
            source.waypointId
              ? `<a class="entity-link" href="${buildWaypointContentHref(source.waypointId)}">${escapeHtml(
                  formatValue(source.waypointName || "-", { type: "text" })
                )}</a>`
              : escapeHtml(formatValue(source.waypointName || "-", { type: "text" }))
          }</td>`
        : "";
      const normalizedTitle = formatValue(source.title || "-", { type: "text" });
      const sourceTeams = renderSourceTeamBadges(source);

      return `
      <tr>
        <td>#${source.id}</td>
        <td>
          <button class="entity-link" type="button" data-open-source="${source.id}">
            <strong>${escapeHtml(source.confidentialId)}</strong>
          </button>
        </td>
        <td><button class="entity-link" type="button" data-open-source="${source.id}">${escapeHtml(normalizedTitle)}</button></td>
        ${waypointCell}
        ${publicDataCells}
        <td>${sourceTeams}</td>
        <td>${escapeHtml(source.createdBy)}</td>
        <td>${new Date(source.createdAt).toLocaleString()}</td>
        ${
          state.canEdit
            ? `<td><button class="btn tiny" type="button" data-edit-source="${source.id}">Edit</button></td>`
            : ""
        }
      </tr>
    `;
    })
    .join("");

  wireRowActions();
  state.tableTools?.refresh();
}

function renderMosquitoSpeciesControl(scope, field) {
  return taxonomyController.renderSpeciesControl(scope, field);
}

function renderMosquitoSubspeciesControl(scope, field) {
  return taxonomyController.renderSubspeciesControl(scope, field);
}

function fieldInputHtml(field, scope, typeCode) {
  const id = `${scope}-${field.key}`;
  const required = field.required ? "required" : "";

  if (isMosqType(typeCode) && scope === "public" && field.key === "species") {
    return renderMosquitoSpeciesControl(scope, field);
  }

  if (isMosqType(typeCode) && scope === "public" && field.key === "subspecies") {
    return renderMosquitoSubspeciesControl(scope, field);
  }

  if (isMosqType(typeCode) && scope === "public" && field.key === "identification_method") {
    return renderMosquitoIdentificationMethodControl(scope, field);
  }

  if (field.type === "select") {
    return `
      <label>
        ${escapeHtml(field.label)}${field.required ? " *" : ""}
        <select id="${id}" ${required}>
          <option value="">Select...</option>
          ${(field.options || []).map((option) => `<option value="${escapeHtml(option)}">${escapeHtml(option)}</option>`).join("")}
        </select>
      </label>
    `;
  }

  if (field.type === "textarea") {
    return `
      <label>
        ${escapeHtml(field.label)}${field.required ? " *" : ""}
        <textarea id="${id}" ${required}></textarea>
      </label>
    `;
  }

  if (field.type === "source") {
    const options = state.sources
      .filter((source) => source.id !== state.editingSourceId)
      .sort((left, right) => formatLinkedSourceValue(left.id).localeCompare(formatLinkedSourceValue(right.id)))
      .map((source) => `<option value="${source.id}">${escapeHtml(formatLinkedSourceValue(source.id))}</option>`)
      .join("");

    return `
      <label>
        ${escapeHtml(field.label)}${field.required ? " *" : ""}
        <select id="${id}" ${required}>
          <option value="">Select source...</option>
          ${options}
        </select>
      </label>
    `;
  }

  if (field.readonly || field.calculated) {
    return `
      <label>
        ${escapeHtml(field.label)}${field.required ? " *" : ""}
        <input id="${id}" type="number" readonly tabindex="-1" />
      </label>
    `;
  }

  const inputType = field.type === "number" || field.type === "date" ? field.type : "text";
  return `
    <label>
      ${escapeHtml(field.label)}${field.required ? " *" : ""}
      <input id="${id}" type="${inputType}" ${required} />
    </label>
  `;
}

function renderStructuredFormFields(typeCode) {
  const structure = structureForType(typeCode);

  els.publicFields.innerHTML = structure.publicFields.length
    ? structure.publicFields.map((field) => fieldInputHtml(field, "public", typeCode)).join("")
    : `<p class="muted">No specific public fields for this mode.</p>`;

  wireTaxonomyFieldActions(typeCode);
  identificationMethodsController.wireFieldActions(typeCode);
  syncMosquitoTaxonomyInputs();
  wireMosquitoCountSync(typeCode);
}

function syncMosquitoTaxonomyInputs(preferredSubspecies = null) {
  taxonomyController.syncInputs(preferredSubspecies);
}

function wireTaxonomyFieldActions(typeCode) {
  taxonomyController.wireFieldActions(typeCode);
}

function updateMosquitoTotalIndividuals() {
  if (!isMosqType(els.sourceTypeSelect.value || state.mode)) {
    return;
  }

  const maleInput = document.getElementById("public-male_count");
  const femaleInput = document.getElementById("public-female_count");
  const totalInput = document.getElementById("public-total_ind");
  if (!maleInput || !femaleInput || !totalInput) {
    return;
  }

  const male = Number(maleInput.value || 0);
  const female = Number(femaleInput.value || 0);
  const total = (Number.isFinite(male) ? male : 0) + (Number.isFinite(female) ? female : 0);
  totalInput.value = String(total);
}

function wireMosquitoCountSync(typeCode) {
  if (!isMosqType(typeCode)) {
    return;
  }

  const maleInput = document.getElementById("public-male_count");
  const femaleInput = document.getElementById("public-female_count");
  for (const input of [maleInput, femaleInput]) {
    if (input) {
      input.addEventListener("input", () => updateMosquitoTotalIndividuals());
    }
  }
  updateMosquitoTotalIndividuals();
}

async function refreshTaxonomy() {
  await taxonomyController.refresh();
}

function openTaxonomyModal(focus = null, createIntent = false) {
  taxonomyController.openModal(focus, createIntent);
}

function closeTaxonomyModal() {
  taxonomyController.closeModal();
}

async function saveTaxonomySpecies() {
  await taxonomyController.saveSpecies();
}

async function saveTaxonomySubspecies() {
  await taxonomyController.saveSubspecies();
}

async function deleteTaxonomySpecies(speciesId) {
  await taxonomyController.deleteSpecies(speciesId);
}

async function deleteTaxonomySubspecies(subspeciesId) {
  await taxonomyController.deleteSubspecies(subspeciesId);
}

function renderWaypointOptions(selectedWaypointId = null) {
  accessController.renderWaypointOptions(selectedWaypointId);
}

function selectedTeamIds() {
  return accessController.selectedTeamIds();
}

async function ensureTeamMembersLoaded(teamId) {
  await accessController.ensureTeamMembersLoaded(teamId);
}

async function hydrateSelectedTeamMembers() {
  await accessController.hydrateSelectedTeamMembers();
}

function renderMemberAccess() {
  accessController.renderMemberAccess();
}

function updateSourceModalSections(typeCode = els.sourceTypeSelect.value || state.mode) {
  els.teamGrantSection?.classList.toggle("hidden", !state.canManageGrants);
  const selectedTeams = selectedTeamIds();
  els.memberAccessSection?.classList.toggle("hidden", !state.canManageGrants || !selectedTeams.length);
  const showWaypoint = isMosqType(typeCode);
  els.waypointSection?.classList.toggle("hidden", !showWaypoint);
  els.sourceExperimentsSection?.classList.toggle("hidden", !state.editingSourceId);
}

function renderSourceExperiments() {
  if (!els.sourceExperimentsList) {
    return;
  }

  if (!state.editingSourceId) {
    els.sourceExperimentsList.innerHTML = "";
    return;
  }

  if (!state.sourceExperiments.length) {
    els.sourceExperimentsList.innerHTML = `<tr><td class="empty" colspan="6">No experiments linked to this source yet.</td></tr>`;
    return;
  }

  els.sourceExperimentsList.innerHTML = state.sourceExperiments
    .map((experiment) => {
      const done = `${experiment.completedCount}/${experiment.assignmentCount}`;
      return `
      <tr class="team-accent-row" style="${getTeamColorStyle(experiment.teamId)}">
        <td><a class="entity-link" href="/experiments.html?mode=${encodeURIComponent(state.editingSourceTypeCode || state.mode)}">${escapeHtml(
          experiment.name
        )}</a></td>
        <td>${renderTeamBadge(experiment.teamId, experiment.teamName)}</td>
        <td>${escapeHtml(experiment.templateName || "-")}</td>
        <td>${escapeHtml(experiment.status)}</td>
        <td>${escapeHtml(done)}</td>
        <td>${new Date(experiment.updatedAt).toLocaleString()}</td>
      </tr>
    `;
    })
    .join("");
}

function collectStructuredFields(scope, fields) {
  const payload = {};

  for (const field of fields) {
    const element = document.getElementById(`${scope}-${field.key}`);
    if (!element) {
      continue;
    }

    const rawValue = element.value;
    if (rawValue === "") {
      continue;
    }

    if (field.type === "number") {
      payload[field.key] = Number(rawValue);
    } else {
      payload[field.key] = rawValue;
    }
  }

  return payload;
}

function captureStructuredFieldValues(typeCode) {
  const structure = structureForType(typeCode);
  const values = {};
  for (const field of structure.publicFields) {
    const element = document.getElementById(`public-${field.key}`);
    if (element) {
      values[field.key] = element.value;
    }
  }
  return values;
}

function rerenderStructuredFieldsPreservingValues(nextValues = {}) {
  const typeCode = els.sourceTypeSelect.value || state.mode;
  const currentValues = captureStructuredFieldValues(typeCode);
  const mergedValues = { ...currentValues, ...nextValues };
  renderStructuredFormFields(typeCode);
  fillStructuredFields(typeCode, mergedValues);
}

function renderTeamGrants() {
  accessController.renderTeamGrants();
}

function resetTeamGrants() {
  accessController.resetTeamGrants();
}

function applyTeamGrants(grants) {
  accessController.applyTeamGrants(grants);
}

function collectTeamGrants() {
  return accessController.collectTeamGrants();
}

function syncExplicitUsersFromDom() {
  accessController.syncExcludedUsersFromDom();
}

function collectAllowedUserGrants() {
  return accessController.collectDeniedUserIds();
}

function applyMemberBulkAction(action) {
  accessController.applyMemberBulkAction(action);
}

function fillStructuredFields(typeCode, publicData) {
  const structure = structureForType(typeCode);

  for (const field of structure.publicFields) {
    const element = document.getElementById(`public-${field.key}`);
    if (element) {
      element.value = publicData?.[field.key] ?? "";
    }
  }

  if (isMosqType(typeCode)) {
    syncMosquitoTaxonomyInputs(publicData?.subspecies ?? "");
    updateMosquitoTotalIndividuals();
  }
}

function openCreateModal() {
  if (!state.canCreate) {
    showStatus("Only admins and managers can create sources", true);
    return;
  }

  state.editingSourceId = null;
  state.editingSourceTypeCode = null;
  state.sourceExperiments = [];
  state.currentSourceCreatorId = state.user?.id || null;
  state.excludedUserIds = new Set();
  els.modalTitle.textContent = `Create Source In Mode: ${currentModeLabel()}`;
  els.submitButton.textContent = "Create source";
  els.deleteButton.classList.add("hidden");
  els.form.reset();
  els.sourceTypeSelect.value = state.mode;
  renderStructuredFormFields(state.mode);
  renderWaypointOptions(null);
  renderTeamGrants();
  resetTeamGrants();
  updateSourceModalSections(state.mode);
  renderSourceExperiments();
  els.modal.classList.add("show");
}

async function openEditModal(sourceId) {
  try {
    const [payload, experimentsPayload] = await Promise.all([
      api(`/api/sources/${sourceId}`, { method: "GET" }),
      api(`/api/sources/${sourceId}/experiments`, { method: "GET" }),
    ]);
    const source = payload.source;
    const grants = payload.grants || [];
    const sourceExperiments = experimentsPayload.experiments || [];

    state.editingSourceId = source.id;
    state.editingSourceTypeCode = source.sourceType.code;
    state.sourceExperiments = sourceExperiments;
    state.currentSourceCreatorId = source.createdBy?.id || state.user?.id || null;
    state.excludedUserIds = new Set(
      (payload.excludedUserIds || [])
        .map((userId) => Number(userId))
        .filter((userId) => Number.isInteger(userId) && userId > 0 && userId !== source.createdBy?.id)
    );
    els.modalTitle.textContent = `Edit Source #${source.id}`;
    els.submitButton.textContent = "Save changes";
    els.deleteButton.classList.remove("hidden");
    els.form.reset();
    els.sourceTypeSelect.value = source.sourceType.code;
    renderStructuredFormFields(source.sourceType.code);
    renderWaypointOptions(source.waypointId || null);
    renderTeamGrants();
    applyTeamGrants(grants);
    await hydrateSelectedTeamMembers();
    renderMemberAccess();
    updateSourceModalSections(source.sourceType.code);

    els.form.elements.confidentialId.value = source.confidentialId || "";
    els.form.elements.title.value = source.title || "";
    els.form.elements.description.value = source.description || "";
    fillStructuredFields(source.sourceType.code, source.publicData || {});
    renderSourceExperiments();
    clearQueryParam("sourceId");

    els.modal.classList.add("show");
  } catch (error) {
    showStatus(error.message, true);
  }
}

function closeModal() {
  els.modal.classList.remove("show");
  els.form.reset();
  state.editingSourceId = null;
  state.editingSourceTypeCode = null;
  state.sourceExperiments = [];
  state.currentSourceCreatorId = state.user?.id || null;
  state.excludedUserIds = new Set();
  els.modalTitle.textContent = `Create Source In Mode: ${currentModeLabel()}`;
  els.submitButton.textContent = "Create source";
  els.deleteButton.classList.add("hidden");
  els.sourceTypeSelect.value = state.mode;
  renderStructuredFormFields(state.mode);
  renderWaypointOptions(null);
  renderTeamGrants();
  resetTeamGrants();
  updateSourceModalSections(state.mode);
  renderSourceExperiments();
}

function refreshTypeOptions() {
  els.sourceTypeSelect.innerHTML = state.sourceTypes
    .map((type) => `<option value="${type.code}">${escapeHtml(type.name)}</option>`)
    .join("");

  if (!state.sourceTypes.some((type) => type.code === els.sourceTypeSelect.value)) {
    els.sourceTypeSelect.value = state.mode;
  }
}

async function refreshData() {
  const [sourcePayload, teamPayload, waypointPayload, taxonomyPayload] = await Promise.all([
    api("/api/sources", { method: "GET" }),
    api("/api/teams", { method: "GET" }),
    api("/api/waypoints?sourceTypeCode=MOSQ", { method: "GET" }),
    api("/api/mosquito-taxonomy", { method: "GET" }),
  ]);

  state.sources = sourcePayload.sources;
  state.teams = teamPayload.teams;
  state.waypoints = waypointPayload.waypoints || [];
  state.taxonomy = Array.isArray(taxonomyPayload.species) ? taxonomyPayload.species : [];
  state.identificationMethods = Array.isArray(taxonomyPayload.identificationMethods) ? taxonomyPayload.identificationMethods : [];
  if (!findTaxonomySpeciesById(state.activeTaxonomySpeciesId)) {
    state.activeTaxonomySpeciesId = state.taxonomy[0]?.id || null;
  }

  refreshTypeOptions();
  renderWaypointOptions();
  renderTeamGrants();
  renderStructuredFormFields(els.sourceTypeSelect.value || state.mode);
  updateSourceModalSections();
  renderSources();

  if (state.pendingOpenSourceId) {
    const targetSource = state.sources.find((source) => source.id === state.pendingOpenSourceId);
    if (targetSource) {
      const sourceIdToOpen = state.pendingOpenSourceId;
      state.pendingOpenSourceId = null;
      await openEditModal(sourceIdToOpen);
    }
  }
}

async function init() {
  state.user = await requireAuth();
  if (!state.user) {
    return;
  }

  parseOpenSourceIntent();

  state.canEdit = true;
  state.canCreate = canCreateSources(state.user);
  state.canManageGrants = canManageSourceAccess(state.user);
  state.canManageTaxonomy = canManageMosquitoTaxonomy(state.user);
  if (!state.canCreate) {
    els.addButton.classList.add("hidden");
  }

  try {
    await wireShell({
      activeKey: "sources",
      user: state.user,
      pageTitle: "Sources",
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

  els.sourceTypeSelect.addEventListener("change", () => {
    const selectedType = els.sourceTypeSelect.value;
    renderStructuredFormFields(selectedType);
    renderWaypointOptions();
    updateSourceModalSections(selectedType);
  });

  state.tableTools = createDataTableController({
    table: els.tableBody.closest("table"),
    searchInput: els.query,
  });
  els.exportButton?.addEventListener("click", () => {
    try {
      exportVisibleTableToCsv({
        table: els.tableBody.closest("table"),
        filename: `${state.mode}-sources`,
        excludeHeaders: ["Confidential ID"],
      });
      showStatus("Sources exported");
    } catch (error) {
      showStatus(error.message, true);
    }
  });
  els.addButton.addEventListener("click", openCreateModal);
  els.modalClose.addEventListener("click", closeModal);
  els.modalCancel.addEventListener("click", closeModal);
  els.deleteButton.addEventListener("click", async () => {
    if (!state.editingSourceId) {
      return;
    }
    if (!window.confirm("Delete this source? Samples linked to it will also be deleted.")) {
      return;
    }
    try {
      await api(`/api/sources/${state.editingSourceId}`, { method: "DELETE" });
      showStatus("Source deleted");
      closeModal();
      await refreshData();
    } catch (error) {
      showStatus(error.message, true);
    }
  });
  els.taxonomyModalClose?.addEventListener("click", closeTaxonomyModal);
  els.taxonomyModalCancel?.addEventListener("click", closeTaxonomyModal);
  els.taxonomyModal?.addEventListener("click", (event) => {
    if (event.target === els.taxonomyModal) {
      closeTaxonomyModal();
    }
  });
  els.identificationMethodModalClose?.addEventListener("click", () => identificationMethodsController.closeModal());
  els.identificationMethodModalCancel?.addEventListener("click", () => identificationMethodsController.closeModal());
  els.identificationMethodModal?.addEventListener("click", (event) => {
    if (event.target === els.identificationMethodModal) {
      identificationMethodsController.closeModal();
    }
  });
  els.identificationMethodSubmit?.addEventListener("click", async () => {
    try {
      await identificationMethodsController.saveMethod();
    } catch (error) {
      showStatus(error.message, true);
    }
  });
  els.identificationMethodInput?.addEventListener("keydown", async (event) => {
    if (event.key !== "Enter") {
      return;
    }
    event.preventDefault();
    try {
      await identificationMethodsController.saveMethod();
    } catch (error) {
      showStatus(error.message, true);
    }
  });
  els.taxonomySpeciesSubmit?.addEventListener("click", async () => {
    try {
      await saveTaxonomySpecies();
    } catch (error) {
      showStatus(error.message, true);
    }
  });
  els.taxonomySubspeciesSubmit?.addEventListener("click", async () => {
    try {
      await saveTaxonomySubspecies();
    } catch (error) {
      showStatus(error.message, true);
    }
  });
  els.taxonomySpeciesInput?.addEventListener("keydown", async (event) => {
    if (event.key !== "Enter") {
      return;
    }
    event.preventDefault();
    try {
      await saveTaxonomySpecies();
    } catch (error) {
      showStatus(error.message, true);
    }
  });
  els.taxonomySubspeciesInput?.addEventListener("keydown", async (event) => {
    if (event.key !== "Enter") {
      return;
    }
    event.preventDefault();
    try {
      await saveTaxonomySubspecies();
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
      const sourceTypeCode = els.sourceTypeSelect.value;
      const structure = structureForType(sourceTypeCode);

      const payload = {
        title: formData.get("title"),
        description: formData.get("description") || null,
        confidentialId: formData.get("confidentialId") || null,
        sourceTypeCode,
        publicData: collectStructuredFields("public", structure.publicFields || []),
        waypointId: isMosqType(sourceTypeCode)
          ? (formData.get("waypointId") ? Number(formData.get("waypointId")) : null)
          : null,
      };

      if (state.canManageGrants) {
        payload.teamGrants = collectTeamGrants();
        payload.userGrants = [];
        payload.deniedUserIds = collectAllowedUserGrants();
      }

      if (state.editingSourceId) {
        await api(`/api/sources/${state.editingSourceId}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        showStatus("Source updated");
      } else {
        await api("/api/sources", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        showStatus("Source created");
      }

      closeModal();
      await refreshData();
    } catch (error) {
      showStatus(error.message, true);
    }
  });
}

init();
