function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function tryParseNumber(value) {
  const compact = String(value || "").replace(/[^0-9.+-]/g, "");
  if (!compact) {
    return null;
  }
  const num = Number(compact);
  return Number.isFinite(num) ? num : null;
}

function tryParseDate(value) {
  const timestamp = Date.parse(String(value || "").trim());
  return Number.isNaN(timestamp) ? null : timestamp;
}

function compareCellValues(a, b) {
  const aNum = tryParseNumber(a);
  const bNum = tryParseNumber(b);
  if (aNum !== null && bNum !== null) {
    return aNum - bNum;
  }

  const aDate = tryParseDate(a);
  const bDate = tryParseDate(b);
  if (aDate !== null && bDate !== null) {
    return aDate - bDate;
  }

  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

function clearHighlights(container) {
  const parentsToNormalize = new Set();
  for (const mark of container.querySelectorAll("mark.table-hit")) {
    const parent = mark.parentNode;
    const textNode = document.createTextNode(mark.textContent || "");
    mark.replaceWith(textNode);
    if (parent && parent.nodeType === Node.ELEMENT_NODE) {
      parentsToNormalize.add(parent);
    }
  }

  for (const parent of parentsToNormalize) {
    parent.normalize();
  }
}

function highlightQuery(container, query) {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle) {
    return;
  }

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
  const textNodes = [];
  let current = walker.nextNode();
  while (current) {
    if (current.parentElement && current.parentElement.tagName !== "MARK") {
      textNodes.push(current);
    }
    current = walker.nextNode();
  }

  for (const textNode of textNodes) {
    const raw = textNode.nodeValue || "";
    const lower = raw.toLowerCase();
    if (!lower.includes(needle)) {
      continue;
    }

    const fragment = document.createDocumentFragment();
    let offset = 0;
    let idx = lower.indexOf(needle, offset);

    while (idx !== -1) {
      if (idx > offset) {
        fragment.appendChild(document.createTextNode(raw.slice(offset, idx)));
      }

      const mark = document.createElement("mark");
      mark.className = "table-hit";
      mark.textContent = raw.slice(idx, idx + needle.length);
      fragment.appendChild(mark);

      offset = idx + needle.length;
      idx = lower.indexOf(needle, offset);
    }

    if (offset < raw.length) {
      fragment.appendChild(document.createTextNode(raw.slice(offset)));
    }

    textNode.replaceWith(fragment);
  }
}

function visibleDataRows(tbody) {
  return Array.from(tbody.querySelectorAll("tr")).filter(
    (row) => !row.querySelector("td.empty") && row.dataset.tableStatic !== "1"
  );
}

export function createDataTableController({ table, searchInput = null }) {
  const state = {
    sortIndex: null,
    sortDirection: "asc",
    thead: null,
  };

  if (!table) {
    return {
      refresh() {},
      destroy() {},
    };
  }

  const tbody = table.tBodies[0];
  if (!tbody) {
    return {
      refresh() {},
      destroy() {},
    };
  }

  function updateHeaderStyles() {
    const headers = state.thead ? Array.from(state.thead.querySelectorAll("th")) : [];
    headers.forEach((th, index) => {
      const noSort = th.dataset.nosort === "1";
      th.classList.toggle("sortable", !noSort);
      th.dataset.sort = state.sortIndex === index ? state.sortDirection : "none";
    });
  }

  function sortRows() {
    if (state.sortIndex === null) {
      return;
    }

    const rows = visibleDataRows(tbody);
    if (!rows.length) {
      return;
    }

    const direction = state.sortDirection === "asc" ? 1 : -1;
    rows.sort((rowA, rowB) => {
      const cellA = normalizeText(rowA.cells[state.sortIndex]?.textContent || "");
      const cellB = normalizeText(rowB.cells[state.sortIndex]?.textContent || "");
      return compareCellValues(cellA, cellB) * direction;
    });

    rows.forEach((row) => tbody.appendChild(row));
  }

  function applySearch() {
    const query = searchInput ? String(searchInput.value || "").trim().toLowerCase() : "";
    const rows = visibleDataRows(tbody);

    for (const row of rows) {
      clearHighlights(row);
      if (!query) {
        row.classList.remove("hidden");
        continue;
      }

      const rowText = normalizeText(row.textContent || "").toLowerCase();
      const isMatch = rowText.includes(query);
      row.classList.toggle("hidden", !isMatch);
      if (isMatch) {
        highlightQuery(row, query);
      }
    }
  }

  function onHeaderClick(event) {
    const th = event.target.closest("th");
    if (!th || !state.thead || !state.thead.contains(th)) {
      return;
    }
    if (th.dataset.nosort === "1") {
      return;
    }

    const headers = Array.from(state.thead.querySelectorAll("th"));
    const index = headers.indexOf(th);
    if (index < 0) {
      return;
    }

    if (state.sortIndex === index) {
      state.sortDirection = state.sortDirection === "asc" ? "desc" : "asc";
    } else {
      state.sortIndex = index;
      state.sortDirection = "asc";
    }

    sortRows();
    applySearch();
    updateHeaderStyles();
  }

  function bindHead() {
    const nextThead = table.tHead;
    if (!nextThead) {
      return;
    }

    if (state.thead && state.thead !== nextThead) {
      state.thead.removeEventListener("click", onHeaderClick);
    }

    if (state.thead !== nextThead) {
      state.thead = nextThead;
      state.thead.addEventListener("click", onHeaderClick);
    }

    updateHeaderStyles();
  }

  function refresh() {
    bindHead();
    sortRows();
    applySearch();
    updateHeaderStyles();
  }

  if (searchInput) {
    searchInput.addEventListener("input", refresh);
  }

  return {
    refresh,
    destroy() {
      if (state.thead) {
        state.thead.removeEventListener("click", onHeaderClick);
      }
      if (searchInput) {
        searchInput.removeEventListener("input", refresh);
      }
    },
  };
}
