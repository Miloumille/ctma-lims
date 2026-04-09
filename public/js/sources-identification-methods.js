export function createMosquitoIdentificationMethodsController(deps) {
  const {
    state,
    els,
    api,
    showStatus,
    escapeHtml,
    canManageMethods,
    captureStructuredFieldValues,
    rerenderStructuredFieldsPreservingValues,
  } = deps;

  function renderControl(scope, field) {
    const id = `${scope}-${field.key}`;
    const options = state.identificationMethods
      .map((method) => `<option value="${escapeHtml(method.name)}">${escapeHtml(method.name)}</option>`)
      .join("");

    return `
      <label>
        ${escapeHtml(field.label)}${field.required ? " *" : ""}
        <div class="taxonomy-input-row">
          <select id="${id}" ${field.required ? "required" : ""}>
            <option value="">Select method...</option>
            ${options}
          </select>
          ${
            canManageMethods()
              ? `<button class="icon-inline-btn" type="button" data-open-identification-methods aria-label="Manage identification methods">🔧</button>
                 <button class="btn tiny" type="button" data-identification-method-create>+ Add</button>`
              : ""
          }
        </div>
      </label>
    `;
  }

  function renderManager() {
    if (!els.identificationMethodList) {
      return;
    }

    els.identificationMethodList.innerHTML = state.identificationMethods.length
      ? state.identificationMethods
          .map((method) => {
            const active = Number(method.id) === Number(state.editingIdentificationMethodId);
            return `
              <div class="taxonomy-list-row${active ? " is-active" : ""}">
                <div class="taxonomy-list-main is-static">
                  <strong>${escapeHtml(method.name)}</strong>
                </div>
                ${
                  canManageMethods()
                    ? `<div class="taxonomy-list-actions">
                        <button class="btn tiny" type="button" data-identification-method-edit="${method.id}">Edit</button>
                        <button class="btn tiny ghost" type="button" data-identification-method-delete="${method.id}">Delete</button>
                      </div>`
                    : ""
                }
              </div>
            `;
          })
          .join("")
      : `<p class="muted">No identification methods yet.</p>`;

    for (const button of els.identificationMethodList.querySelectorAll("[data-identification-method-edit]")) {
      button.addEventListener("click", () => {
        const method = state.identificationMethods.find((item) => Number(item.id) === Number(button.dataset.identificationMethodEdit));
        if (!method) {
          return;
        }
        state.editingIdentificationMethodId = method.id;
        els.identificationMethodInput.value = method.name;
        els.identificationMethodSubmit.textContent = "Save Method";
        renderManager();
      });
    }

    for (const button of els.identificationMethodList.querySelectorAll("[data-identification-method-delete]")) {
      button.addEventListener("click", async () => {
        const method = state.identificationMethods.find((item) => Number(item.id) === Number(button.dataset.identificationMethodDelete));
        if (!method || !window.confirm(`Delete identification method "${method.name}"?`)) {
          return;
        }
        await api(`/api/mosquito-identification-methods/${method.id}`, { method: "DELETE" });
        showStatus("Identification method deleted");
        const currentValues = captureStructuredFieldValues(els.sourceTypeSelect.value || state.mode);
        await refresh();
        rerenderStructuredFieldsPreservingValues({
          ...currentValues,
          identification_method:
            String(currentValues.identification_method || "").trim().toLowerCase() === String(method.name).trim().toLowerCase()
              ? ""
              : currentValues.identification_method || "",
        });
        resetEditor();
        renderManager();
      });
    }
  }

  function resetEditor() {
    state.editingIdentificationMethodId = null;
    if (els.identificationMethodInput) {
      els.identificationMethodInput.value = "";
    }
    if (els.identificationMethodSubmit) {
      els.identificationMethodSubmit.textContent = "Add Method";
    }
  }

  async function refresh() {
    const payload = await api("/api/mosquito-taxonomy", { method: "GET" });
    state.identificationMethods = Array.isArray(payload.identificationMethods) ? payload.identificationMethods : [];
  }

  function openModal(createIntent = false) {
    if (!canManageMethods()) {
      return;
    }
    resetEditor();
    renderManager();
    els.identificationMethodModal.classList.add("show");
    if (createIntent) {
      els.identificationMethodInput.focus();
    }
  }

  function closeModal() {
    els.identificationMethodModal.classList.remove("show");
    resetEditor();
  }

  async function saveMethod() {
    const name = String(els.identificationMethodInput.value || "").trim();
    if (!name) {
      showStatus("Identification method name is required", true);
      return;
    }

    if (state.editingIdentificationMethodId) {
      await api(`/api/mosquito-identification-methods/${state.editingIdentificationMethodId}`, {
        method: "PATCH",
        body: JSON.stringify({ name }),
      });
      showStatus("Identification method updated");
    } else {
      await api("/api/mosquito-identification-methods", {
        method: "POST",
        body: JSON.stringify({ name }),
      });
      showStatus("Identification method added");
    }

    const currentValues = captureStructuredFieldValues(els.sourceTypeSelect.value || state.mode);
    await refresh();
    resetEditor();
    renderManager();
    rerenderStructuredFieldsPreservingValues({
      ...currentValues,
      identification_method: name,
    });
  }

  function wireFieldActions(typeCode) {
    if (String(typeCode || "").toUpperCase() !== "MOSQ") {
      return;
    }

    for (const button of els.publicFields.querySelectorAll("[data-open-identification-methods]")) {
      button.addEventListener("click", () => openModal(false));
    }

    for (const button of els.publicFields.querySelectorAll("[data-identification-method-create]")) {
      button.addEventListener("click", () => openModal(true));
    }
  }

  return {
    renderControl,
    renderManager,
    refresh,
    openModal,
    closeModal,
    saveMethod,
    wireFieldActions,
  };
}
