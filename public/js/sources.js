import { api } from "./api.js";
import { requireAuth, setActiveMode, showStatus, wireShell } from "./shell.js";
import { createDataTableController } from "./table-tools.js";
import { exportVisibleTableToCsv } from "./table-export.js";
import { getTeamColorStyle, renderTeamBadge } from "./team-colors.js";

const SOURCE_ACCESS_ROLE_OPTIONS = [
  { code: "MANAGER", label: "Managers" },
  { code: "SCIENTIST", label: "Scientists" },
  { code: "TECHNICIAN", label: "Technicians" },
];

const state = {
  mode: "PATIENT",
  sourceTypes: [],
  sources: [],
  teams: [],
  waypoints: [],
  taxonomy: [],
  user: null,
  editingSourceId: null,
  editingSourceTypeCode: null,
  pendingOpenSourceId: null,
  sourceExperiments: [],
  currentSourceCreatorId: null,
  deniedUserIds: new Set(),
  explicitUserGrantIds: new Set(),
  memberAclStrict: false,
  sensitiveUserIds: new Set(),
  roleGrants: new Set(SOURCE_ACCESS_ROLE_OPTIONS.map((role) => role.code)),
  teamMembersByTeam: new Map(),
  loadingTeamMembers: new Set(),
  canEdit: false,
  canCreate: false,
  canManageGrants: false,
  canManageTaxonomy: false,
  activeTaxonomySpeciesId: null,
  editingTaxonomySpeciesId: null,
  editingTaxonomySubspeciesId: null,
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
  submitButton: document.getElementById("source-submit-btn"),
  form: document.getElementById("source-form"),
  sourceTypeSelect: document.getElementById("source-type-select"),
  teamGrantList: document.getElementById("source-team-grants"),
  teamGrantSection: document.getElementById("source-team-grants-section"),
  roleAccessSection: document.getElementById("source-role-access-section"),
  roleAccessList: document.getElementById("source-role-access"),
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
  sourceExperimentsSection: document.getElementById("source-experiments-section"),
  sourceExperimentsList: document.getElementById("source-experiments-list"),
};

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
  return state.taxonomy.find((species) => species.id === Number(speciesId)) || null;
}

function findTaxonomySpeciesByName(name) {
  const normalized = String(name || "").trim().toLowerCase();
  return state.taxonomy.find((species) => String(species.name || "").trim().toLowerCase() === normalized) || null;
}

function getTaxonomySubspecies(speciesName) {
  const species = findTaxonomySpeciesByName(speciesName);
  return Array.isArray(species?.subspecies) ? species.subspecies : [];
}

function stripLegacyTrapField(fields) {
  return (Array.isArray(fields) ? fields : []).filter(
    (field) => !/^trap[\s_]?id$/i.test(String(field?.key || ""))
  );
}

function structureForType(code) {
  const structure = getTypeByCode(code)?.structure || { publicFields: [], sensitiveFields: [] };
  return {
    publicFields: stripLegacyTrapField(structure.publicFields),
    sensitiveFields: stripLegacyTrapField(structure.sensitiveFields),
  };
}

function isMosqType(code) {
  return String(code || "").toUpperCase() === "MOSQ";
}

function formatValue(value, field) {
  if (value === undefined || value === null || value === "") {
    return "-";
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

function normalizeModeCode(rawValue) {
  const normalized = String(rawValue || "")
    .trim()
    .toUpperCase();
  if (!normalized) {
    return null;
  }
  if (normalized === "ANIMAL") {
    return "MOSQ";
  }
  if (["PATIENT", "MOSQ", "MICRO", "ENV", "OTHER"].includes(normalized)) {
    return normalized;
  }
  return null;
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
  const waypointHeader = isMosqType(state.mode) ? "<th class=\"col-waypoint\">Waypoint</th>" : "";
  const dynamicHeaders = structure.publicFields
    .map((field) => {
      const label =
        isMosqType(state.mode) && field.key === "species" && state.canManageTaxonomy
          ? `<span class="table-head-inline">${escapeHtml(field.label)}<button class="icon-inline-btn" type="button" data-open-taxonomy aria-label="Manage mosquito taxonomy">🔧</button></span>`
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

  renderSourceTableHead();

  if (!rows.length) {
    const colspan = 5 + structure.publicFields.length + (isMosqType(state.mode) ? 1 : 0) + (state.canEdit ? 1 : 0);
    els.tableBody.innerHTML = `<tr><td colspan="${colspan}" class="empty">No sources in this mode.</td></tr>`;
    state.tableTools?.refresh();
    return;
  }

  els.tableBody.innerHTML = rows
    .map((source) => {
      const publicDataCells = structure.publicFields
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
  const id = `${scope}-${field.key}`;
  const speciesOptions = state.taxonomy
    .map((species) => `<option value="${escapeHtml(species.name)}">${escapeHtml(species.name)}</option>`)
    .join("");

  return `
    <label>
      ${escapeHtml(field.label)}${field.required ? " *" : ""}
      <div class="taxonomy-input-row">
        <select id="${id}" ${field.required ? "required" : ""}>
          <option value="">Select species...</option>
          ${speciesOptions}
        </select>
        ${
          state.canManageTaxonomy
            ? `<button class="icon-inline-btn" type="button" data-open-taxonomy data-taxonomy-focus="species" aria-label="Manage species">🔧</button>
               <button class="btn tiny" type="button" data-taxonomy-create="species">+ Add</button>`
            : ""
        }
      </div>
    </label>
  `;
}

function renderMosquitoSubspeciesControl(scope, field) {
  const id = `${scope}-${field.key}`;
  return `
    <label>
      ${escapeHtml(field.label)}${field.required ? " *" : ""}
      <div class="taxonomy-input-row">
        <select id="${id}" ${field.required ? "required" : ""}>
          <option value="">Select subspecies...</option>
        </select>
        ${
          state.canManageTaxonomy
            ? `<button class="icon-inline-btn" type="button" data-open-taxonomy data-taxonomy-focus="subspecies" aria-label="Manage subspecies">🔧</button>
               <button class="btn tiny" type="button" data-taxonomy-create="subspecies">+ Add</button>`
            : ""
        }
      </div>
    </label>
  `;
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
  syncMosquitoTaxonomyInputs();
}

function syncMosquitoTaxonomyInputs(preferredSubspecies = null) {
  if (!isMosqType(els.sourceTypeSelect.value || state.mode)) {
    return;
  }

  const speciesSelect = document.getElementById("public-species");
  const subspeciesSelect = document.getElementById("public-subspecies");
  if (!speciesSelect || !subspeciesSelect) {
    return;
  }

  const currentSpecies = findTaxonomySpeciesByName(speciesSelect.value);
  const selectedSpeciesName = currentSpecies?.name || "";
  if (selectedSpeciesName && speciesSelect.value !== selectedSpeciesName) {
    speciesSelect.value = selectedSpeciesName;
  }

  const subspeciesOptions = getTaxonomySubspecies(selectedSpeciesName);
  const currentSubspeciesValue = preferredSubspecies !== null ? preferredSubspecies : subspeciesSelect.value;
  const normalizedSubspecies = String(currentSubspeciesValue || "").trim().toLowerCase();

  const optionRows = [`<option value="">${selectedSpeciesName ? "No subspecies" : "Select species first"}</option>`];
  for (const subspecies of subspeciesOptions) {
    const selected = String(subspecies.name || "").trim().toLowerCase() === normalizedSubspecies ? "selected" : "";
    optionRows.push(`<option value="${escapeHtml(subspecies.name)}" ${selected}>${escapeHtml(subspecies.name)}</option>`);
  }
  subspeciesSelect.innerHTML = optionRows.join("");

  if (
    normalizedSubspecies &&
    !subspeciesOptions.some((item) => String(item.name || "").trim().toLowerCase() === normalizedSubspecies)
  ) {
    subspeciesSelect.value = "";
  }
}

function wireTaxonomyFieldActions(typeCode) {
  if (!isMosqType(typeCode)) {
    return;
  }

  const speciesSelect = document.getElementById("public-species");
  const subspeciesSelect = document.getElementById("public-subspecies");
  if (speciesSelect) {
    speciesSelect.addEventListener("change", () => {
      syncMosquitoTaxonomyInputs("");
    });
  }

  for (const button of els.publicFields.querySelectorAll("[data-open-taxonomy]")) {
    button.addEventListener("click", () => {
      openTaxonomyModal(button.dataset.taxonomyFocus || null);
    });
  }

  for (const button of els.publicFields.querySelectorAll("[data-taxonomy-create]")) {
    button.addEventListener("click", () => {
      openTaxonomyModal(button.dataset.taxonomyCreate || null, true);
    });
  }

  if (subspeciesSelect) {
    subspeciesSelect.addEventListener("focus", () => {
      syncMosquitoTaxonomyInputs();
    });
  }
}

function setActiveTaxonomySpecies(speciesId) {
  const species = findTaxonomySpeciesById(speciesId);
  state.activeTaxonomySpeciesId = species ? species.id : state.taxonomy[0]?.id || null;
}

function resetTaxonomyEditors() {
  state.editingTaxonomySpeciesId = null;
  state.editingTaxonomySubspeciesId = null;
  if (els.taxonomySpeciesInput) {
    els.taxonomySpeciesInput.value = "";
  }
  if (els.taxonomySubspeciesInput) {
    els.taxonomySubspeciesInput.value = "";
  }
  if (els.taxonomySpeciesSubmit) {
    els.taxonomySpeciesSubmit.textContent = "Add Species";
  }
  if (els.taxonomySubspeciesSubmit) {
    els.taxonomySubspeciesSubmit.textContent = "Add Subspecies";
  }
}

function renderTaxonomyManager() {
  if (!els.taxonomySpeciesList || !els.taxonomySubspeciesList) {
    return;
  }

  setActiveTaxonomySpecies(state.activeTaxonomySpeciesId);
  const activeSpecies = findTaxonomySpeciesById(state.activeTaxonomySpeciesId);
  const speciesRows = state.taxonomy.length
    ? state.taxonomy
        .map((species) => {
          const isActive = species.id === state.activeTaxonomySpeciesId;
          return `
            <div class="taxonomy-list-row${isActive ? " is-active" : ""}">
              <button class="taxonomy-list-main" type="button" data-taxonomy-select-species="${species.id}">
                <strong>${escapeHtml(species.name)}</strong>
                <span class="muted">${species.subspecies?.length || 0} subspecies</span>
              </button>
              ${
                state.canManageTaxonomy
                  ? `<div class="taxonomy-list-actions">
                      <button class="btn tiny" type="button" data-taxonomy-edit-species="${species.id}">Edit</button>
                      <button class="btn tiny ghost" type="button" data-taxonomy-delete-species="${species.id}">Delete</button>
                    </div>`
                  : ""
              }
            </div>
          `;
        })
        .join("")
    : `<p class="muted">No species yet.</p>`;

  els.taxonomySpeciesList.innerHTML = speciesRows;
  els.taxonomySubspeciesLabel.textContent = activeSpecies
    ? `Subspecies for ${activeSpecies.name}`
    : "Subspecies";

  const subspeciesRows = activeSpecies?.subspecies?.length
    ? activeSpecies.subspecies
        .map(
          (subspecies) => `
            <div class="taxonomy-list-row">
              <div class="taxonomy-list-main is-static">
                <strong>${escapeHtml(subspecies.name)}</strong>
              </div>
              ${
                state.canManageTaxonomy
                  ? `<div class="taxonomy-list-actions">
                      <button class="btn tiny" type="button" data-taxonomy-edit-subspecies="${subspecies.id}">Edit</button>
                      <button class="btn tiny ghost" type="button" data-taxonomy-delete-subspecies="${subspecies.id}">Delete</button>
                    </div>`
                  : ""
              }
            </div>
          `
        )
        .join("")
    : `<p class="muted">${activeSpecies ? "No subspecies for this species yet." : "Select a species first."}</p>`;
  els.taxonomySubspeciesList.innerHTML = subspeciesRows;

  for (const button of els.taxonomySpeciesList.querySelectorAll("[data-taxonomy-select-species]")) {
    button.addEventListener("click", () => {
      setActiveTaxonomySpecies(Number(button.dataset.taxonomySelectSpecies));
      state.editingTaxonomySubspeciesId = null;
      if (els.taxonomySubspeciesInput) {
        els.taxonomySubspeciesInput.value = "";
      }
      if (els.taxonomySubspeciesSubmit) {
        els.taxonomySubspeciesSubmit.textContent = "Add Subspecies";
      }
      renderTaxonomyManager();
    });
  }

  for (const button of els.taxonomySpeciesList.querySelectorAll("[data-taxonomy-edit-species]")) {
    button.addEventListener("click", () => {
      const species = findTaxonomySpeciesById(Number(button.dataset.taxonomyEditSpecies));
      if (!species) {
        return;
      }
      setActiveTaxonomySpecies(species.id);
      state.editingTaxonomySpeciesId = species.id;
      els.taxonomySpeciesInput.value = species.name;
      els.taxonomySpeciesSubmit.textContent = "Save Species";
      renderTaxonomyManager();
    });
  }

  for (const button of els.taxonomySpeciesList.querySelectorAll("[data-taxonomy-delete-species]")) {
    button.addEventListener("click", async () => {
      await deleteTaxonomySpecies(Number(button.dataset.taxonomyDeleteSpecies));
    });
  }

  for (const button of els.taxonomySubspeciesList.querySelectorAll("[data-taxonomy-edit-subspecies]")) {
    button.addEventListener("click", () => {
      const active = findTaxonomySpeciesById(state.activeTaxonomySpeciesId);
      const subspecies = active?.subspecies?.find((item) => item.id === Number(button.dataset.taxonomyEditSubspecies));
      if (!subspecies) {
        return;
      }
      state.editingTaxonomySubspeciesId = subspecies.id;
      els.taxonomySubspeciesInput.value = subspecies.name;
      els.taxonomySubspeciesSubmit.textContent = "Save Subspecies";
    });
  }

  for (const button of els.taxonomySubspeciesList.querySelectorAll("[data-taxonomy-delete-subspecies]")) {
    button.addEventListener("click", async () => {
      await deleteTaxonomySubspecies(Number(button.dataset.taxonomyDeleteSubspecies));
    });
  }
}

async function refreshTaxonomy() {
  const payload = await api("/api/mosquito-taxonomy", { method: "GET" });
  state.taxonomy = Array.isArray(payload.species) ? payload.species : [];
  if (!findTaxonomySpeciesById(state.activeTaxonomySpeciesId)) {
    state.activeTaxonomySpeciesId = state.taxonomy[0]?.id || null;
  }
}

function openTaxonomyModal(focus = null, createIntent = false) {
  if (!state.canManageTaxonomy) {
    return;
  }

  const activeFormSpecies = findTaxonomySpeciesByName(document.getElementById("public-species")?.value);
  if (activeFormSpecies) {
    state.activeTaxonomySpeciesId = activeFormSpecies.id;
  }

  resetTaxonomyEditors();
  renderTaxonomyManager();
  els.taxonomyModal.classList.add("show");

  if (focus === "subspecies" && !state.activeTaxonomySpeciesId && state.taxonomy.length) {
    state.activeTaxonomySpeciesId = state.taxonomy[0].id;
    renderTaxonomyManager();
  }

  if (createIntent && focus === "species") {
    els.taxonomySpeciesInput.focus();
  } else if (createIntent && focus === "subspecies") {
    els.taxonomySubspeciesInput.focus();
  }
}

function closeTaxonomyModal() {
  els.taxonomyModal.classList.remove("show");
  resetTaxonomyEditors();
}

async function saveTaxonomySpecies() {
  const name = String(els.taxonomySpeciesInput.value || "").trim();
  if (!name) {
    showStatus("Species name is required", true);
    return;
  }

  if (state.editingTaxonomySpeciesId) {
    await api(`/api/mosquito-taxonomy/species/${state.editingTaxonomySpeciesId}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    });
    showStatus("Species updated");
  } else {
    await api("/api/mosquito-taxonomy/species", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    showStatus("Species added");
  }

  const currentValues = captureStructuredFieldValues(els.sourceTypeSelect.value || state.mode);
  await refreshTaxonomy();
  const selected = findTaxonomySpeciesByName(name) || findTaxonomySpeciesByName(currentValues.species);
  state.activeTaxonomySpeciesId = selected?.id || state.activeTaxonomySpeciesId;
  resetTaxonomyEditors();
  renderTaxonomyManager();
  rerenderStructuredFieldsPreservingValues({
    ...currentValues,
    species: selected?.name || currentValues.species || "",
  });
}

async function saveTaxonomySubspecies() {
  const species = findTaxonomySpeciesById(state.activeTaxonomySpeciesId);
  if (!species) {
    showStatus("Select a species first", true);
    return;
  }

  const name = String(els.taxonomySubspeciesInput.value || "").trim();
  if (!name) {
    showStatus("Subspecies name is required", true);
    return;
  }

  if (state.editingTaxonomySubspeciesId) {
    await api(`/api/mosquito-taxonomy/subspecies/${state.editingTaxonomySubspeciesId}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    });
    showStatus("Subspecies updated");
  } else {
    await api(`/api/mosquito-taxonomy/species/${species.id}/subspecies`, {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    showStatus("Subspecies added");
  }

  const currentValues = captureStructuredFieldValues(els.sourceTypeSelect.value || state.mode);
  await refreshTaxonomy();
  state.activeTaxonomySpeciesId = species.id;
  resetTaxonomyEditors();
  renderTaxonomyManager();
  rerenderStructuredFieldsPreservingValues({
    ...currentValues,
    species: currentValues.species || species.name,
    subspecies: name,
  });
}

async function deleteTaxonomySpecies(speciesId) {
  const species = findTaxonomySpeciesById(speciesId);
  if (!species || !window.confirm(`Delete species "${species.name}"?`)) {
    return;
  }

  await api(`/api/mosquito-taxonomy/species/${speciesId}`, { method: "DELETE" });
  showStatus("Species deleted");
  const currentValues = captureStructuredFieldValues(els.sourceTypeSelect.value || state.mode);
  await refreshTaxonomy();
  const deletingSelectedSpecies =
    String(currentValues.species || "").trim().toLowerCase() === String(species.name).trim().toLowerCase();
  rerenderStructuredFieldsPreservingValues({
    ...currentValues,
    species: deletingSelectedSpecies ? "" : currentValues.species || "",
    subspecies: deletingSelectedSpecies ? "" : currentValues.subspecies || "",
  });
  renderTaxonomyManager();
}

async function deleteTaxonomySubspecies(subspeciesId) {
  const activeSpecies = findTaxonomySpeciesById(state.activeTaxonomySpeciesId);
  const subspecies = activeSpecies?.subspecies?.find((item) => item.id === subspeciesId);
  if (!subspecies || !window.confirm(`Delete subspecies "${subspecies.name}"?`)) {
    return;
  }

  await api(`/api/mosquito-taxonomy/subspecies/${subspeciesId}`, { method: "DELETE" });
  showStatus("Subspecies deleted");
  const currentValues = captureStructuredFieldValues(els.sourceTypeSelect.value || state.mode);
  await refreshTaxonomy();
  renderTaxonomyManager();
  rerenderStructuredFieldsPreservingValues({
    ...currentValues,
    species: currentValues.species || activeSpecies?.name || "",
    subspecies:
      String(currentValues.subspecies || "").trim().toLowerCase() === String(subspecies.name).trim().toLowerCase()
        ? ""
        : currentValues.subspecies || "",
  });
}

function renderWaypointOptions(selectedWaypointId = null) {
  const options = [`<option value="">No waypoint</option>`];
  for (const waypoint of state.waypoints) {
    const selected = waypoint.id === selectedWaypointId ? "selected" : "";
    const teamLabel = waypoint.teamName ? ` (${waypoint.teamName})` : "";
    options.push(`<option value="${waypoint.id}" ${selected}>${escapeHtml(waypoint.name)}${escapeHtml(teamLabel)}</option>`);
  }
  els.waypointSelect.innerHTML = options.join("");
}

function selectedTeamIds() {
  return Array.from(els.teamGrantList.querySelectorAll("[data-team-enabled]"))
    .filter((input) => input.checked)
    .map((input) => Number(input.value))
    .filter((teamId) => Number.isInteger(teamId) && teamId > 0);
}

function selectedRoleCodes() {
  return Array.from(els.roleAccessList.querySelectorAll("[data-role-enabled]"))
    .filter((input) => input.checked)
    .map((input) => String(input.value || "").trim().toUpperCase())
    .filter(Boolean);
}

async function ensureTeamMembersLoaded(teamId) {
  if (!Number.isInteger(teamId) || teamId <= 0 || state.teamMembersByTeam.has(teamId) || state.loadingTeamMembers.has(teamId)) {
    return;
  }
  state.loadingTeamMembers.add(teamId);
  try {
    const payload = await api(`/api/teams/${teamId}`, { method: "GET" });
    state.teamMembersByTeam.set(teamId, Array.isArray(payload.team?.members) ? payload.team.members : []);
  } finally {
    state.loadingTeamMembers.delete(teamId);
  }
}

async function hydrateSelectedTeamMembers() {
  const teamIds = selectedTeamIds();
  await Promise.all(teamIds.map((teamId) => ensureTeamMembersLoaded(teamId)));
}

function renderMemberAccess() {
  if (!state.canManageGrants) {
    els.memberAccessSection?.classList.add("hidden");
    return;
  }

  const teamIds = selectedTeamIds();
  els.memberAccessSection?.classList.toggle("hidden", !teamIds.length);
  if (!teamIds.length) {
    els.memberAccessList.innerHTML = `<p class="muted">Select one or more teams to manage who can access this source.</p>`;
    return;
  }

  els.memberAccessList.innerHTML = teamIds
    .map((teamId) => {
      const team = state.teams.find((item) => item.id === teamId);
      const members = state.teamMembersByTeam.get(teamId);
      if (!members) {
        return `
          <section class="member-access-team">
            <div class="member-access-team-head">
              ${renderTeamBadge(teamId, team?.name || `Team ${teamId}`)}
            </div>
            <p class="muted">Loading team members...</p>
          </section>
        `;
      }

      if (!members.length) {
        return `
          <section class="member-access-team">
            <div class="member-access-team-head">
              ${renderTeamBadge(teamId, team?.name || `Team ${teamId}`)}
            </div>
            <p class="muted">No members in this team.</p>
          </section>
        `;
      }

      const rows = members
        .map((member) => {
          const user = member.user || {};
          const userId = Number(member.userId);
          const forcedAccess = userId === state.currentSourceCreatorId;
          const isLead = String(member.membershipRole || "").toUpperCase() === "LEAD";
          const roleCode = String(user.role || "").trim().toUpperCase();
          const roleAllowed = state.roleGrants.has(roleCode);
          const hasExplicitMemberAcl = state.memberAclStrict || state.explicitUserGrantIds.size > 0;
          const disabledByRole = !forcedAccess && !isLead && !roleAllowed;
          const checked = forcedAccess
            ? true
            : state.deniedUserIds.has(userId)
              ? false
              : hasExplicitMemberAcl
                ? state.explicitUserGrantIds.has(userId)
                : !disabledByRole;
          return `
            <label class="member-access-row${disabledByRole && !checked ? " is-disabled" : ""}">
              <input
                type="checkbox"
                data-member-access
                data-team-id="${teamId}"
                data-membership-role="${escapeHtml(member.membershipRole)}"
                data-platform-role="${escapeHtml(roleCode)}"
                value="${userId}"
                ${checked ? "checked" : ""}
                ${forcedAccess ? "disabled" : ""}
              />
              <span class="member-access-main">
                <strong>${escapeHtml(user.fullName || user.username || `User #${userId}`)}</strong>
                <span class="muted">@${escapeHtml(user.username || String(userId))}</span>
              </span>
              <span class="member-access-meta muted">${escapeHtml(member.membershipRole)} • ${escapeHtml(
                user.role || "-"
              )}${disabledByRole && !checked ? " • role filtered" : checked && disabledByRole ? " • explicit exception" : ""}</span>
            </label>
          `;
        })
        .join("");

      return `
        <section class="member-access-team">
          <div class="member-access-team-head">
            ${renderTeamBadge(teamId, team?.name || `Team ${teamId}`)}
          </div>
          <div class="member-access-list">${rows}</div>
        </section>
      `;
    })
    .join("");

  for (const checkbox of els.memberAccessList.querySelectorAll("[data-member-access]")) {
    checkbox.addEventListener("change", () => {
      syncDeniedUsersFromDom(true);
    });
  }
}

function renderRoleAccess() {
  if (!state.canManageGrants) {
    els.roleAccessSection?.classList.add("hidden");
    return;
  }

  const teamIds = selectedTeamIds();
  els.roleAccessSection?.classList.toggle("hidden", !teamIds.length);
  if (!teamIds.length) {
    els.roleAccessList.innerHTML = "";
    return;
  }

  els.roleAccessList.innerHTML = SOURCE_ACCESS_ROLE_OPTIONS.map((role) => {
    const checked = state.roleGrants.has(role.code);
    return `
      <label class="role-access-card">
        <input type="checkbox" data-role-enabled value="${role.code}" ${checked ? "checked" : ""} />
        <span class="role-access-text">
          <strong>${escapeHtml(role.label)}</strong>
          <span class="muted">${escapeHtml(role.code)}</span>
        </span>
      </label>
    `;
  }).join("");

  for (const checkbox of els.roleAccessList.querySelectorAll("[data-role-enabled]")) {
    checkbox.addEventListener("change", () => {
      syncDeniedUsersFromDom(false);
      state.roleGrants = new Set(selectedRoleCodes());
      renderMemberAccess();
    });
  }
}

function updateSourceModalSections(typeCode = els.sourceTypeSelect.value || state.mode) {
  els.teamGrantSection?.classList.toggle("hidden", !state.canManageGrants);
  const selectedTeams = selectedTeamIds();
  els.roleAccessSection?.classList.toggle("hidden", !state.canManageGrants || !selectedTeams.length);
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
  if (!state.teams.length) {
    els.teamGrantList.innerHTML = `<p class="muted">No teams available.</p>`;
    renderRoleAccess();
    renderMemberAccess();
    return;
  }

  els.teamGrantList.innerHTML = state.teams
    .map(
      (team) => `
      <label class="grant-row">
        <input data-team-enabled type="checkbox" value="${team.id}" />
        <span>${renderTeamBadge(team.id, team.name)}</span>
      </label>
    `
    )
    .join("");

  for (const checkbox of els.teamGrantList.querySelectorAll("[data-team-enabled]")) {
    checkbox.addEventListener("change", async () => {
      syncDeniedUsersFromDom(false);
      if (checkbox.checked) {
        try {
          await ensureTeamMembersLoaded(Number(checkbox.value));
        } catch (error) {
          checkbox.checked = false;
          showStatus(error.message, true);
        }
      }
      renderRoleAccess();
      renderMemberAccess();
      updateSourceModalSections();
    });
  }

  renderRoleAccess();
  renderMemberAccess();
}

function resetTeamGrants() {
  for (const input of els.teamGrantList.querySelectorAll("[data-team-enabled]")) {
    input.checked = false;
  }
  renderRoleAccess();
  renderMemberAccess();
}

function applyTeamGrants(grants) {
  resetTeamGrants();

  for (const grant of grants || []) {
    if (grant.subjectType !== "TEAM") {
      continue;
    }

    const enabled = els.teamGrantList.querySelector(`[data-team-enabled][value="${grant.subjectId}"]`);
    if (!enabled) {
      continue;
    }

    enabled.checked = true;
  }

  renderRoleAccess();
  renderMemberAccess();
}

function collectTeamGrants() {
  return Array.from(els.teamGrantList.querySelectorAll("[data-team-enabled]"))
    .filter((input) => input.checked)
    .map((input) => ({
      teamId: Number(input.value),
      canViewSensitive: false,
    }));
}

function collectRoleGrants() {
  return selectedRoleCodes();
}

function collectDeniedUserIds() {
  return Array.from(els.memberAccessList.querySelectorAll("[data-member-access]"))
    .filter((input) => !input.checked && !input.disabled)
    .map((input) => Number(input.value))
    .filter((userId) => Number.isInteger(userId) && userId > 0);
}

function syncDeniedUsersFromDom(markStrict = false) {
  state.deniedUserIds = new Set(collectDeniedUserIds());
  state.explicitUserGrantIds = new Set(
    collectSensitiveUserGrants()
      .map((grant) => Number(grant.userId))
      .filter((userId) => Number.isInteger(userId) && userId > 0)
  );
  if (markStrict) {
    state.memberAclStrict = true;
  }
}

function collectSensitiveUserGrants() {
  const seen = new Set();
  return Array.from(els.memberAccessList.querySelectorAll("[data-member-access]"))
    .filter((input) => input.checked && !input.disabled)
    .map((input) => Number(input.value))
    .filter((userId) => Number.isInteger(userId) && userId > 0 && !seen.has(userId) && seen.add(userId))
    .map((userId) => ({
      userId,
      canViewSensitive: false,
    }));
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
  state.deniedUserIds = new Set();
  state.explicitUserGrantIds = new Set();
  state.memberAclStrict = false;
  state.sensitiveUserIds = new Set();
  state.roleGrants = new Set(SOURCE_ACCESS_ROLE_OPTIONS.map((role) => role.code));
  els.modalTitle.textContent = `Create Source In Mode: ${currentModeLabel()}`;
  els.submitButton.textContent = "Create source";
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
    state.deniedUserIds = new Set((payload.deniedUserIds || []).map((userId) => Number(userId)).filter((userId) => Number.isInteger(userId)));
    state.explicitUserGrantIds = new Set(
      (grants || [])
        .filter((grant) => grant.subjectType === "USER")
        .map((grant) => Number(grant.subjectId))
        .filter((userId) => Number.isInteger(userId) && userId > 0 && userId !== source.createdBy?.id)
    );
    state.memberAclStrict = Boolean(payload.memberAclStrict);
    state.sensitiveUserIds = new Set();
    state.roleGrants = new Set(
      (payload.roleGrants || SOURCE_ACCESS_ROLE_OPTIONS.map((role) => role.code))
        .map((role) => String(role || "").trim().toUpperCase())
        .filter(Boolean)
    );
    els.modalTitle.textContent = `Edit Source #${source.id}`;
    els.submitButton.textContent = "Save changes";
    els.form.reset();
    els.sourceTypeSelect.value = source.sourceType.code;
    renderStructuredFormFields(source.sourceType.code);
    renderWaypointOptions(source.waypointId || null);
    renderTeamGrants();
    applyTeamGrants(grants);
    renderRoleAccess();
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
  state.deniedUserIds = new Set();
  state.explicitUserGrantIds = new Set();
  state.memberAclStrict = false;
  state.sensitiveUserIds = new Set();
  state.roleGrants = new Set(SOURCE_ACCESS_ROLE_OPTIONS.map((role) => role.code));
  els.modalTitle.textContent = `Create Source In Mode: ${currentModeLabel()}`;
  els.submitButton.textContent = "Create source";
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
  state.canCreate = ["ADMIN", "MANAGER"].includes(state.user.role);
  state.canManageGrants = ["ADMIN", "MANAGER"].includes(state.user.role);
  state.canManageTaxonomy = ["ADMIN", "MANAGER"].includes(state.user.role);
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
  els.taxonomyModalClose?.addEventListener("click", closeTaxonomyModal);
  els.taxonomyModalCancel?.addEventListener("click", closeTaxonomyModal);
  els.taxonomyModal?.addEventListener("click", (event) => {
    if (event.target === els.taxonomyModal) {
      closeTaxonomyModal();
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
        payload.roleGrants = collectRoleGrants();
        payload.userGrants = collectSensitiveUserGrants();
        payload.deniedUserIds = collectDeniedUserIds();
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
