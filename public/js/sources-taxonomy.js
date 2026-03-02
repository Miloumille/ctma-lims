export function createSourcesTaxonomyController(deps) {
  const {
    state,
    els,
    api,
    showStatus,
    escapeHtml,
    isMosqType,
    canManageTaxonomy,
    captureStructuredFieldValues,
    rerenderStructuredFieldsPreservingValues,
  } = deps;

  function findSpeciesById(speciesId) {
    return state.taxonomy.find((species) => species.id === Number(speciesId)) || null;
  }

  function findSpeciesByName(name) {
    const normalized = String(name || "").trim().toLowerCase();
    return state.taxonomy.find((species) => String(species.name || "").trim().toLowerCase() === normalized) || null;
  }

  function getSubspecies(speciesName) {
    const species = findSpeciesByName(speciesName);
    return Array.isArray(species?.subspecies) ? species.subspecies : [];
  }

  function renderSpeciesControl(scope, field) {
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
            canManageTaxonomy()
              ? `<button class="icon-inline-btn" type="button" data-open-taxonomy data-taxonomy-focus="species" aria-label="Manage species">🔧</button>
                 <button class="btn tiny" type="button" data-taxonomy-create="species">+ Add</button>`
              : ""
          }
        </div>
      </label>
    `;
  }

  function renderSubspeciesControl(scope, field) {
    const id = `${scope}-${field.key}`;
    return `
      <label>
        ${escapeHtml(field.label)}${field.required ? " *" : ""}
        <div class="taxonomy-input-row">
          <select id="${id}" ${field.required ? "required" : ""}>
            <option value="">Select subspecies...</option>
          </select>
          ${
            canManageTaxonomy()
              ? `<button class="icon-inline-btn" type="button" data-open-taxonomy data-taxonomy-focus="subspecies" aria-label="Manage subspecies">🔧</button>
                 <button class="btn tiny" type="button" data-taxonomy-create="subspecies">+ Add</button>`
              : ""
          }
        </div>
      </label>
    `;
  }

  function syncInputs(preferredSubspecies = null) {
    if (!isMosqType(els.sourceTypeSelect.value || state.mode)) {
      return;
    }

    const speciesSelect = document.getElementById("public-species");
    const subspeciesSelect = document.getElementById("public-subspecies");
    if (!speciesSelect || !subspeciesSelect) {
      return;
    }

    const currentSpecies = findSpeciesByName(speciesSelect.value);
    const selectedSpeciesName = currentSpecies?.name || "";
    if (selectedSpeciesName && speciesSelect.value !== selectedSpeciesName) {
      speciesSelect.value = selectedSpeciesName;
    }

    const subspeciesOptions = getSubspecies(selectedSpeciesName);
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

  function wireFieldActions(typeCode) {
    if (!isMosqType(typeCode)) {
      return;
    }

    const speciesSelect = document.getElementById("public-species");
    const subspeciesSelect = document.getElementById("public-subspecies");
    if (speciesSelect) {
      speciesSelect.addEventListener("change", () => {
        syncInputs("");
      });
    }

    for (const button of els.publicFields.querySelectorAll("[data-open-taxonomy]")) {
      button.addEventListener("click", () => {
        openModal(button.dataset.taxonomyFocus || null);
      });
    }

    for (const button of els.publicFields.querySelectorAll("[data-taxonomy-create]")) {
      button.addEventListener("click", () => {
        openModal(button.dataset.taxonomyCreate || null, true);
      });
    }

    if (subspeciesSelect) {
      subspeciesSelect.addEventListener("focus", () => {
        syncInputs();
      });
    }
  }

  function setActiveSpecies(speciesId) {
    const species = findSpeciesById(speciesId);
    state.activeTaxonomySpeciesId = species ? species.id : state.taxonomy[0]?.id || null;
  }

  function resetEditors() {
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

  function renderManager() {
    if (!els.taxonomySpeciesList || !els.taxonomySubspeciesList) {
      return;
    }

    setActiveSpecies(state.activeTaxonomySpeciesId);
    const activeSpecies = findSpeciesById(state.activeTaxonomySpeciesId);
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
                  canManageTaxonomy()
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
    els.taxonomySubspeciesLabel.textContent = activeSpecies ? `Subspecies for ${activeSpecies.name}` : "Subspecies";

    const subspeciesRows = activeSpecies?.subspecies?.length
      ? activeSpecies.subspecies
          .map(
            (subspecies) => `
              <div class="taxonomy-list-row">
                <div class="taxonomy-list-main is-static">
                  <strong>${escapeHtml(subspecies.name)}</strong>
                </div>
                ${
                  canManageTaxonomy()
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
        setActiveSpecies(Number(button.dataset.taxonomySelectSpecies));
        state.editingTaxonomySubspeciesId = null;
        if (els.taxonomySubspeciesInput) {
          els.taxonomySubspeciesInput.value = "";
        }
        if (els.taxonomySubspeciesSubmit) {
          els.taxonomySubspeciesSubmit.textContent = "Add Subspecies";
        }
        renderManager();
      });
    }

    for (const button of els.taxonomySpeciesList.querySelectorAll("[data-taxonomy-edit-species]")) {
      button.addEventListener("click", () => {
        const species = findSpeciesById(Number(button.dataset.taxonomyEditSpecies));
        if (!species) {
          return;
        }
        setActiveSpecies(species.id);
        state.editingTaxonomySpeciesId = species.id;
        els.taxonomySpeciesInput.value = species.name;
        els.taxonomySpeciesSubmit.textContent = "Save Species";
        renderManager();
      });
    }

    for (const button of els.taxonomySpeciesList.querySelectorAll("[data-taxonomy-delete-species]")) {
      button.addEventListener("click", async () => {
        await deleteSpecies(Number(button.dataset.taxonomyDeleteSpecies));
      });
    }

    for (const button of els.taxonomySubspeciesList.querySelectorAll("[data-taxonomy-edit-subspecies]")) {
      button.addEventListener("click", () => {
        const active = findSpeciesById(state.activeTaxonomySpeciesId);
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
        await deleteSubspecies(Number(button.dataset.taxonomyDeleteSubspecies));
      });
    }
  }

  async function refresh() {
    const payload = await api("/api/mosquito-taxonomy", { method: "GET" });
    state.taxonomy = Array.isArray(payload.species) ? payload.species : [];
    if (!findSpeciesById(state.activeTaxonomySpeciesId)) {
      state.activeTaxonomySpeciesId = state.taxonomy[0]?.id || null;
    }
  }

  function openModal(focus = null, createIntent = false) {
    if (!canManageTaxonomy()) {
      return;
    }

    const activeFormSpecies = findSpeciesByName(document.getElementById("public-species")?.value);
    if (activeFormSpecies) {
      state.activeTaxonomySpeciesId = activeFormSpecies.id;
    }

    resetEditors();
    renderManager();
    els.taxonomyModal.classList.add("show");

    if (focus === "subspecies" && !state.activeTaxonomySpeciesId && state.taxonomy.length) {
      state.activeTaxonomySpeciesId = state.taxonomy[0].id;
      renderManager();
    }

    if (createIntent && focus === "species") {
      els.taxonomySpeciesInput.focus();
    } else if (createIntent && focus === "subspecies") {
      els.taxonomySubspeciesInput.focus();
    }
  }

  function closeModal() {
    els.taxonomyModal.classList.remove("show");
    resetEditors();
  }

  async function saveSpecies() {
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
    await refresh();
    const selected = findSpeciesByName(name) || findSpeciesByName(currentValues.species);
    state.activeTaxonomySpeciesId = selected?.id || state.activeTaxonomySpeciesId;
    resetEditors();
    renderManager();
    rerenderStructuredFieldsPreservingValues({
      ...currentValues,
      species: selected?.name || currentValues.species || "",
    });
  }

  async function saveSubspecies() {
    const species = findSpeciesById(state.activeTaxonomySpeciesId);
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
    await refresh();
    state.activeTaxonomySpeciesId = species.id;
    resetEditors();
    renderManager();
    rerenderStructuredFieldsPreservingValues({
      ...currentValues,
      species: currentValues.species || species.name,
      subspecies: name,
    });
  }

  async function deleteSpecies(speciesId) {
    const species = findSpeciesById(speciesId);
    if (!species || !window.confirm(`Delete species "${species.name}"?`)) {
      return;
    }

    await api(`/api/mosquito-taxonomy/species/${speciesId}`, { method: "DELETE" });
    showStatus("Species deleted");
    const currentValues = captureStructuredFieldValues(els.sourceTypeSelect.value || state.mode);
    await refresh();
    const deletingSelectedSpecies =
      String(currentValues.species || "").trim().toLowerCase() === String(species.name).trim().toLowerCase();
    rerenderStructuredFieldsPreservingValues({
      ...currentValues,
      species: deletingSelectedSpecies ? "" : currentValues.species || "",
      subspecies: deletingSelectedSpecies ? "" : currentValues.subspecies || "",
    });
    renderManager();
  }

  async function deleteSubspecies(subspeciesId) {
    const activeSpecies = findSpeciesById(state.activeTaxonomySpeciesId);
    const subspecies = activeSpecies?.subspecies?.find((item) => item.id === subspeciesId);
    if (!subspecies || !window.confirm(`Delete subspecies "${subspecies.name}"?`)) {
      return;
    }

    await api(`/api/mosquito-taxonomy/subspecies/${subspeciesId}`, { method: "DELETE" });
    showStatus("Subspecies deleted");
    const currentValues = captureStructuredFieldValues(els.sourceTypeSelect.value || state.mode);
    await refresh();
    renderManager();
    rerenderStructuredFieldsPreservingValues({
      ...currentValues,
      species: currentValues.species || activeSpecies?.name || "",
      subspecies:
        String(currentValues.subspecies || "").trim().toLowerCase() === String(subspecies.name).trim().toLowerCase()
          ? ""
          : currentValues.subspecies || "",
    });
  }

  return {
    findSpeciesById,
    findSpeciesByName,
    getSubspecies,
    renderSpeciesControl,
    renderSubspeciesControl,
    syncInputs,
    wireFieldActions,
    refresh,
    openModal,
    closeModal,
    saveSpecies,
    saveSubspecies,
  };
}
