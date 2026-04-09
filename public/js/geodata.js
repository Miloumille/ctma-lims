import { api } from "./api.js";
import { requireAuth, setActiveMode, showStatus, wireShell } from "./shell.js";
import { createDataTableController } from "./table-tools.js";
import { exportVisibleTableToCsv } from "./table-export.js";
import { getTeamColorSpec, getTeamColorStyle, renderTeamBadge } from "./team-colors.js";

const DEFAULT_CENTER = [12, 0];
const DEFAULT_ZOOM = 2;
const SINGLE_WAYPOINT_ZOOM = 11;
const FOCUS_WAYPOINT_ZOOM = 13;

const state = {
  user: null,
  mode: "PATIENT",
  waypoints: [],
  sources: [],
  teams: [],
  selectedWaypointId: null,
  selectedTeamFilterId: null,
  view: "WAYPOINTS",
  requestedWaypointId: null,
  requestedView: "WAYPOINTS",
  appliedRouteState: false,
  editingWaypointId: null,
  tableTools: null,
  map: null,
  markerLayer: null,
  markerById: new Map(),
  hasAutoFit: false,
};

const els = {
  panel: document.getElementById("geodata-panel"),
  unavailable: document.getElementById("geodata-unavailable"),
  map: document.getElementById("geodata-map"),
  mapEmpty: document.getElementById("geodata-map-empty"),
  query: document.getElementById("waypoints-query"),
  list: document.getElementById("waypoints-list"),
  tableHead: document.getElementById("geodata-table-head"),
  table: document.getElementById("geodata-table"),
  backButton: document.getElementById("waypoints-back-btn"),
  teamFilter: document.getElementById("waypoints-team-filter"),
  listContext: document.getElementById("geodata-list-context"),
  addButton: document.getElementById("add-waypoint-btn"),
  exportButton: document.getElementById("export-geodata-btn"),
  modal: document.getElementById("waypoint-modal"),
  modalTitle: document.getElementById("waypoint-modal-title"),
  modalClose: document.getElementById("waypoint-modal-close"),
  modalCancel: document.getElementById("waypoint-modal-cancel"),
  modalDelete: document.getElementById("waypoint-modal-delete"),
  modalSubmit: document.getElementById("waypoint-submit-btn"),
  form: document.getElementById("waypoint-form"),
  teamSelect: document.getElementById("waypoint-team-id"),
};

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function isMosquitoMode() {
  return state.mode === "MOSQ";
}

function isModalOpen() {
  return els.modal.classList.contains("show");
}

function hasLeaflet() {
  return typeof window !== "undefined" && typeof window.L !== "undefined";
}

function ensureMap() {
  if (state.map || !els.map) {
    return;
  }

  if (!hasLeaflet()) {
    showStatus("Interactive map library failed to load", true);
    return;
  }

  state.map = window.L.map(els.map, {
    zoomControl: true,
    worldCopyJump: true,
  });

  window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(state.map);

  state.markerLayer = window.L.layerGroup().addTo(state.map);
  state.map.setView(DEFAULT_CENTER, DEFAULT_ZOOM);

  state.map.on("click", (event) => {
    if (event.originalEvent) {
      event.originalEvent.stopPropagation();
    }

    if (!isMosquitoMode()) {
      return;
    }

    // Avoid accidental form opening while users are only panning/zooming the map.
    // Map clicks only prefill coordinates when the waypoint modal is already open.
    if (!isModalOpen()) {
      return;
    }

    const lat = Number(event.latlng.lat.toFixed(6));
    const lon = Number(event.latlng.lng.toFixed(6));

    els.form.elements.latitude.value = lat;
    els.form.elements.longitude.value = lon;
    showStatus("Coordinates updated from map click");
  });
}

function waypointTeamName(waypoint) {
  return waypoint.teamName || state.teams.find((team) => team.id === waypoint.teamId)?.name || "Unknown Team";
}

function activeWaypoint() {
  return state.waypoints.find((waypoint) => waypoint.id === state.selectedWaypointId) || null;
}

function parseWaypointRouteState() {
  const params = new URLSearchParams(window.location.search);
  const waypointId = Number(params.get("waypointId"));
  const view = String(params.get("view") || "").trim().toLowerCase() === "content" ? "WAYPOINT_SOURCES" : "WAYPOINTS";
  return {
    waypointId: Number.isInteger(waypointId) && waypointId > 0 ? waypointId : null,
    view,
  };
}

function syncWaypointRouteState() {
  const url = new URL(window.location.href);
  if (state.view === "WAYPOINT_SOURCES" && Number.isInteger(state.selectedWaypointId) && state.selectedWaypointId > 0) {
    url.searchParams.set("waypointId", String(state.selectedWaypointId));
    url.searchParams.set("view", "content");
  } else {
    url.searchParams.delete("waypointId");
    url.searchParams.delete("view");
  }
  window.history.replaceState({}, "", `${url.pathname}${url.search}`);
}

function filteredWaypoints() {
  if (!Number.isInteger(state.selectedTeamFilterId)) {
    return state.waypoints;
  }
  return state.waypoints.filter((waypoint) => waypoint.teamId === state.selectedTeamFilterId);
}

function linkedSourcesForSelectedWaypoint() {
  if (!state.selectedWaypointId) {
    return [];
  }
  return state.sources.filter((source) => source.waypointId === state.selectedWaypointId);
}

function renderSourceTeamCell(source, fallbackWaypoint = null) {
  const teamIds = Array.isArray(source.teamIds) ? source.teamIds : [];
  const teamNames = Array.isArray(source.teamNames) ? source.teamNames : [];
  if (teamIds.length && teamNames.length) {
    return teamNames
      .map((name, index) => {
        const teamId = teamIds[index];
        return renderTeamBadge(teamId, name);
      })
      .join(" ");
  }

  if (fallbackWaypoint) {
    return renderTeamBadge(fallbackWaypoint.teamId, waypointTeamName(fallbackWaypoint));
  }

  return `<span class="muted">-</span>`;
}

function refreshTeamFilterOptions() {
  const options = [
    `<option value="">All teams</option>`,
    ...state.teams.map((team) => {
      const selected = state.selectedTeamFilterId === team.id ? "selected" : "";
      return `<option value="${team.id}" ${selected}>${escapeHtml(team.name)}</option>`;
    }),
  ];
  els.teamFilter.innerHTML = options.join("");
}

function renderListContext() {
  if (!els.listContext) {
    return;
  }

  if (state.view === "WAYPOINT_SOURCES") {
    const waypoint = activeWaypoint();
    const sourceCount = linkedSourcesForSelectedWaypoint().length;
    if (!waypoint) {
      els.listContext.textContent = "";
      return;
    }
    els.listContext.innerHTML = `
      <strong>${escapeHtml(waypoint.name)}</strong>
      <span>• ${escapeHtml(waypointTeamName(waypoint))}</span>
      <span>• ${sourceCount} linked source${sourceCount === 1 ? "" : "s"}</span>
    `;
    return;
  }

  const visibleCount = filteredWaypoints().length;
  const teamLabel =
    state.selectedTeamFilterId === null
      ? "All teams"
      : state.teams.find((team) => team.id === state.selectedTeamFilterId)?.name || "Selected team";
  els.listContext.innerHTML = `
    <strong>${escapeHtml(teamLabel)}</strong>
    <span>• ${visibleCount} waypoint${visibleCount === 1 ? "" : "s"}</span>
  `;
}

function renderListControls() {
  const inSourceView = state.view === "WAYPOINT_SOURCES";
  els.backButton?.classList.toggle("hidden", !inSourceView);
  els.addButton?.classList.toggle("hidden", inSourceView);
  if (els.teamFilter) {
    els.teamFilter.disabled = inSourceView;
  }
  if (els.query) {
    els.query.placeholder = inSourceView ? "Search linked sources" : "Search waypoints in all columns";
  }
  renderListContext();
}

function renderTableHead() {
  if (!els.tableHead) {
    return;
  }

  if (state.view === "WAYPOINT_SOURCES") {
    els.tableHead.innerHTML = `
      <tr>
        <th>Source</th>
        <th>Confidential ID</th>
        <th>Team</th>
      </tr>
    `;
    return;
  }

  els.tableHead.innerHTML = `
    <tr>
      <th>Name</th>
      <th>Team</th>
      <th>Status</th>
      <th data-nosort="1">Actions</th>
    </tr>
  `;
}

function openWaypointSources(waypointId, options = {}) {
  const waypoint = state.waypoints.find((item) => item.id === waypointId);
  if (!waypoint) {
    showStatus("Waypoint not found", true);
    return;
  }
  state.selectedWaypointId = waypointId;
  state.view = "WAYPOINT_SOURCES";
  syncWaypointRouteState();
  renderMap();
  renderWaypointTable();
  if (options.focusMap) {
    focusWaypointOnMap(waypointId);
  }
}

function returnToWaypointList(options = {}) {
  state.view = "WAYPOINTS";
  syncWaypointRouteState();
  renderMap();
  renderWaypointTable();
  if (options.focusMap && state.selectedWaypointId) {
    focusWaypointOnMap(state.selectedWaypointId);
  }
}

function popupHtml(waypoint) {
  return `
    <div>
      <strong>${escapeHtml(waypoint.name)}</strong><br />
      <span>${escapeHtml(waypoint.description || "No description")}</span><br />
      <span><strong>Team:</strong> ${escapeHtml(waypointTeamName(waypoint))}</span><br />
      <span><strong>Status:</strong> ${escapeHtml(waypoint.status)}</span>
    </div>
  `;
}

function focusWaypointOnMap(waypointId, zoom = FOCUS_WAYPOINT_ZOOM) {
  if (!state.map) {
    return;
  }

  const marker = state.markerById.get(waypointId);
  if (!marker) {
    return;
  }

  const latLng = marker.getLatLng();
  const nextZoom = Math.max(state.map.getZoom(), zoom);
  state.map.setView(latLng, nextZoom);
  marker.openPopup();
}

function centerMapOnDefaultWaypoint(waypoints) {
  if (!state.map || !Array.isArray(waypoints) || !waypoints.length) {
    return;
  }

  const preferredWaypoint =
    waypoints.find((waypoint) => waypoint.id === state.selectedWaypointId) || waypoints[0];
  const lat = Number(preferredWaypoint.latitude);
  const lon = Number(preferredWaypoint.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return;
  }

  state.map.setView([lat, lon], SINGLE_WAYPOINT_ZOOM);
  const marker = state.markerById.get(preferredWaypoint.id);
  if (marker) {
    marker.openPopup();
  }
}

function renderPanels() {
  const showGeo = isMosquitoMode();
  els.panel.classList.toggle("hidden", !showGeo);
  els.unavailable.classList.toggle("hidden", showGeo);

  if (showGeo) {
    ensureMap();
    if (state.map) {
      window.requestAnimationFrame(() => state.map?.invalidateSize());
    }
  }
}

function clearMapMarkers() {
  if (state.markerLayer) {
    state.markerLayer.clearLayers();
  }
  state.markerById.clear();
}

function renderMap() {
  renderPanels();

  ensureMap();
  if (!state.map || !state.markerLayer) {
    return;
  }

  clearMapMarkers();

  const waypoints = filteredWaypoints();
  if (!waypoints.length) {
    els.mapEmpty.classList.remove("hidden");
    if (!state.hasAutoFit) {
      state.map.setView(DEFAULT_CENTER, DEFAULT_ZOOM);
      state.hasAutoFit = true;
    }
    return;
  }

  els.mapEmpty.classList.add("hidden");

  for (const waypoint of waypoints) {
    const lat = Number(waypoint.latitude);
    const lon = Number(waypoint.longitude);

    const selected = waypoint.id === state.selectedWaypointId;
    const teamColor = getTeamColorSpec(waypoint.teamId);
    const marker = window.L.circleMarker([lat, lon], {
      radius: selected ? 9 : 7,
      color: teamColor.strong,
      fillColor: selected ? teamColor.strong : teamColor.bg,
      fillOpacity: 0.9,
      weight: 2,
    })
      .addTo(state.markerLayer)
      .bindPopup(popupHtml(waypoint));

    marker.on("click", () => {
      openWaypointSources(waypoint.id, { focusMap: false });
    });

    state.markerById.set(waypoint.id, marker);
  }

  if (!state.hasAutoFit) {
    centerMapOnDefaultWaypoint(waypoints);
    state.hasAutoFit = true;
  }
}

function renderWaypointTable() {
  renderListControls();
  renderTableHead();

  if (state.view === "WAYPOINT_SOURCES") {
    const waypoint = activeWaypoint();
    const sources = linkedSourcesForSelectedWaypoint();
    if (!waypoint) {
      state.view = "WAYPOINTS";
      renderWaypointTable();
      return;
    }
    if (!sources.length) {
      els.list.innerHTML = `<tr><td colspan="4" class="empty">No sources linked to this waypoint.</td></tr>`;
      state.tableTools?.refresh();
      return;
    }
    els.list.innerHTML = sources
      .map((source) => {
        return `
        <tr class="team-accent-row" style="${getTeamColorStyle(waypoint.teamId)}">
          <td><strong>${escapeHtml(source.title)}</strong><br /><span class="muted">${escapeHtml(source.description || "-")}</span></td>
          <td>${escapeHtml(source.confidentialId)}</td>
          <td>${renderSourceTeamCell(source, waypoint)}</td>
        </tr>
      `;
      })
      .join("");
    state.tableTools?.refresh();
    return;
  }

  const waypoints = filteredWaypoints();
  if (!waypoints.length) {
    els.list.innerHTML = `<tr><td colspan="4" class="empty">No waypoints for this team filter.</td></tr>`;
    state.tableTools?.refresh();
    return;
  }

  els.list.innerHTML = waypoints
    .map((waypoint) => {
      const selected = waypoint.id === state.selectedWaypointId;
      const rowClass = `${selected ? "row-selected " : ""}team-accent-row`;
      return `
      <tr class="${rowClass}" style="${getTeamColorStyle(waypoint.teamId)}" data-waypoint-row="${waypoint.id}">
        <td><strong>${escapeHtml(waypoint.name)}</strong><br /><span class="muted">${escapeHtml(waypoint.description || "-")}</span></td>
        <td>${renderTeamBadge(waypoint.teamId, waypointTeamName(waypoint))}</td>
        <td>${escapeHtml(waypoint.status)}</td>
        <td>
          <button class="btn tiny" type="button" data-edit-waypoint="${waypoint.id}">Edit</button>
        </td>
      </tr>
    `;
    })
    .join("");

  state.tableTools?.refresh();
}

function refreshTeamOptions(selectedTeamId = null) {
  els.teamSelect.innerHTML = state.teams
    .map((team) => {
      const selected = selectedTeamId === team.id ? "selected" : "";
      return `<option value="${team.id}" ${selected}>#${team.id} ${escapeHtml(team.name)}</option>`;
    })
    .join("");
}

function openCreateModal(prefill = null) {
  if (!state.teams.length) {
    showStatus("No accessible teams available for waypoint creation", true);
    return;
  }

  state.editingWaypointId = null;
  els.modalTitle.textContent = "Add Waypoint";
  els.modalSubmit.textContent = "Create Waypoint";
  els.modalDelete?.classList.add("hidden");
  els.form.reset();
  refreshTeamOptions(state.selectedTeamFilterId || state.teams[0]?.id || null);

  if (prefill && Number.isFinite(prefill.latitude) && Number.isFinite(prefill.longitude)) {
    els.form.elements.latitude.value = prefill.latitude;
    els.form.elements.longitude.value = prefill.longitude;
  }

  els.modal.classList.add("show");
}

function openEditModal(waypointId) {
  const waypoint = state.waypoints.find((item) => item.id === waypointId);
  if (!waypoint) {
    showStatus("Waypoint not found", true);
    return;
  }

  state.editingWaypointId = waypoint.id;
  els.modalTitle.textContent = `Edit Waypoint #${waypoint.id}`;
  els.modalSubmit.textContent = "Save Changes";
  els.modalDelete?.classList.remove("hidden");
  els.form.reset();

  refreshTeamOptions(waypoint.teamId);
  els.form.elements.name.value = waypoint.name || "";
  els.form.elements.description.value = waypoint.description || "";
  els.form.elements.latitude.value = waypoint.latitude;
  els.form.elements.longitude.value = waypoint.longitude;
  els.form.elements.status.value = waypoint.status || "ACTIVE";

  els.modal.classList.add("show");
}

function closeModal() {
  els.modal.classList.remove("show");
  els.form.reset();
  state.editingWaypointId = null;
  els.modalTitle.textContent = "Add Waypoint";
  els.modalSubmit.textContent = "Save Waypoint";
  els.modalDelete?.classList.add("hidden");
}

function selectWaypoint(waypointId, options = {}) {
  state.selectedWaypointId = waypointId;
  syncWaypointRouteState();
  renderMap();
  renderWaypointTable();
  if (options.focusMap) {
    focusWaypointOnMap(waypointId);
  }
}

async function loadAccessibleTeams() {
  const payload = await api("/api/teams", { method: "GET" });
  state.teams = payload.teams || [];
}

async function refreshData() {
  if (!isMosquitoMode()) {
    state.waypoints = [];
    state.sources = [];
    state.selectedWaypointId = null;
    state.view = "WAYPOINTS";
    syncWaypointRouteState();
    state.hasAutoFit = false;
    renderPanels();
    renderMap();
    renderWaypointTable();
    return;
  }

  const [waypointPayload, sourcePayload] = await Promise.all([
    api(`/api/waypoints?sourceTypeCode=${encodeURIComponent(state.mode)}`, { method: "GET" }),
    api("/api/sources", { method: "GET" }),
    loadAccessibleTeams(),
  ]);

  state.waypoints = waypointPayload.waypoints || [];
  state.sources = (sourcePayload.sources || []).filter((source) => source.sourceTypeCode === state.mode);
  if (
    state.selectedTeamFilterId !== null &&
    !state.teams.some((team) => team.id === state.selectedTeamFilterId)
  ) {
    state.selectedTeamFilterId = null;
  }
  const visibleWaypoints = filteredWaypoints();
  if (state.selectedWaypointId && !visibleWaypoints.some((waypoint) => waypoint.id === state.selectedWaypointId)) {
    state.selectedWaypointId = null;
    state.view = "WAYPOINTS";
  }
  if (!state.selectedWaypointId && visibleWaypoints[0]) {
    state.selectedWaypointId = visibleWaypoints[0].id;
  }

  if (!state.appliedRouteState) {
    state.appliedRouteState = true;
    if (state.requestedWaypointId) {
      const requestedWaypoint = state.waypoints.find((waypoint) => waypoint.id === state.requestedWaypointId) || null;
      if (!requestedWaypoint) {
        state.requestedWaypointId = null;
        state.requestedView = "WAYPOINTS";
        syncWaypointRouteState();
        showStatus("Requested waypoint is not accessible", true);
      } else {
        state.selectedTeamFilterId = requestedWaypoint.teamId;
        state.selectedWaypointId = requestedWaypoint.id;
        state.view = state.requestedView === "WAYPOINT_SOURCES" ? "WAYPOINT_SOURCES" : "WAYPOINTS";
      }
    }
  }

  refreshTeamFilterOptions();
  syncWaypointRouteState();
  renderMap();
  renderWaypointTable();
}

function wireEvents() {
  els.addButton.addEventListener("click", () => openCreateModal());
  els.exportButton?.addEventListener("click", () => {
    try {
      exportVisibleTableToCsv({
        table: els.table,
        filename: state.view === "WAYPOINT_SOURCES" ? `waypoint-content-${state.selectedWaypointId || "sources"}` : "waypoints",
        excludeHeaders: state.view === "WAYPOINT_SOURCES" ? ["Confidential ID"] : [],
      });
      showStatus(state.view === "WAYPOINT_SOURCES" ? "Waypoint content exported" : "Waypoints exported");
    } catch (error) {
      showStatus(error.message, true);
    }
  });
  els.modalClose.addEventListener("click", closeModal);
  els.modalCancel.addEventListener("click", closeModal);
  els.modal.addEventListener("click", (event) => {
    if (event.target === els.modal) {
      closeModal();
    }
  });

  els.list.addEventListener("click", async (event) => {
    const editButton = event.target.closest("[data-edit-waypoint]");
    if (editButton) {
      openEditModal(Number(editButton.dataset.editWaypoint));
      return;
    }

    const row = event.target.closest("[data-waypoint-row]");
    if (row) {
      openWaypointSources(Number(row.dataset.waypointRow), { focusMap: true });
    }
  });

  els.backButton?.addEventListener("click", () => {
    returnToWaypointList({ focusMap: true });
  });

  els.teamFilter?.addEventListener("change", () => {
    const nextValue = Number(els.teamFilter.value);
    state.selectedTeamFilterId = Number.isInteger(nextValue) && nextValue > 0 ? nextValue : null;
    state.hasAutoFit = false;
    const visibleWaypoints = filteredWaypoints();
    if (!visibleWaypoints.some((waypoint) => waypoint.id === state.selectedWaypointId)) {
      state.selectedWaypointId = visibleWaypoints[0]?.id || null;
      state.view = "WAYPOINTS";
    }
    syncWaypointRouteState();
    renderMap();
    renderWaypointTable();
  });

  els.modalDelete?.addEventListener("click", async () => {
    if (!state.editingWaypointId) {
      return;
    }
    const waypointId = Number(state.editingWaypointId);
    const confirmed = window.confirm("Delete this waypoint?");
    if (!confirmed) {
      return;
    }

    try {
      await api(`/api/waypoints/${waypointId}`, { method: "DELETE" });
      showStatus("Waypoint deleted");
      closeModal();
      await refreshData();
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.form.addEventListener("submit", async (event) => {
    event.preventDefault();

    try {
      const formData = new FormData(els.form);
      const payload = {
        sourceTypeCode: state.mode,
        name: String(formData.get("name") || "").trim(),
        description: String(formData.get("description") || "").trim() || null,
        latitude: Number(formData.get("latitude")),
        longitude: Number(formData.get("longitude")),
        teamId: Number(formData.get("teamId")),
        status: formData.get("status"),
      };
      let touchedWaypointId = null;

      if (state.editingWaypointId) {
        const updated = await api(`/api/waypoints/${state.editingWaypointId}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        touchedWaypointId = updated?.waypoint?.id || state.editingWaypointId;
        showStatus("Waypoint updated");
      } else {
        const created = await api("/api/waypoints", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        touchedWaypointId = created?.waypoint?.id || null;
        showStatus("Waypoint created");
      }

      closeModal();
      state.hasAutoFit = false;
      await refreshData();
      if (touchedWaypointId) {
        selectWaypoint(touchedWaypointId, { focusMap: true });
      }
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

  const routeState = parseWaypointRouteState();
  state.requestedWaypointId = routeState.waypointId;
  state.requestedView = routeState.view;
  if (state.requestedWaypointId) {
    state.mode = "MOSQ";
    setActiveMode("MOSQ");
  }

  state.tableTools = createDataTableController({
    table: els.table,
    searchInput: els.query,
  });

  ensureMap();
  if (els.map) {
    els.map.addEventListener("click", (event) => event.stopPropagation());
    els.map.addEventListener("mousedown", (event) => event.stopPropagation());
  }
  wireEvents();

  try {
    await wireShell({
      activeKey: "geodata",
      user: state.user,
      pageTitle: "GeoData",
      onModeChange: async (mode) => {
        state.mode = mode;
        state.hasAutoFit = false;
        try {
          await refreshData();
        } catch (error) {
          showStatus(error.message, true);
        }
      },
    });
  } catch (error) {
    showStatus(error.message, true);
  }
}

init();
