function normalizeCellText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function toCsvValue(value) {
  const text = normalizeCellText(value).replaceAll('"', '""');
  return `"${text}"`;
}

function slugify(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "export";
}

function resolveIncludedColumnIndexes(table, excludeHeaders) {
  const headerRow = table?.tHead?.rows?.[0];
  if (!headerRow) {
    return [];
  }

  const excluded = new Set((excludeHeaders || []).map((label) => normalizeCellText(label).toLowerCase()));
  return Array.from(headerRow.cells)
    .map((cell, index) => ({ cell, index }))
    .filter(({ cell }) => {
      if (cell.dataset.nosort === "1") {
        return false;
      }
      const headerText = normalizeCellText(cell.textContent || "").toLowerCase();
      return !excluded.has(headerText);
    })
    .map(({ index }) => index);
}

function visibleExportRows(table) {
  const tbody = table?.tBodies?.[0];
  if (!tbody) {
    return [];
  }

  return Array.from(tbody.querySelectorAll("tr")).filter((row) => {
    if (row.classList.contains("hidden")) {
      return false;
    }
    if (row.dataset.tableStatic === "1") {
      return false;
    }
    if (row.querySelector("td.empty")) {
      return false;
    }
    return row.cells.length > 0;
  });
}

export function exportVisibleTableToCsv({ table, filename, excludeHeaders = [] }) {
  if (!table) {
    throw new Error("Table not found for export");
  }

  const headerRow = table.tHead?.rows?.[0];
  if (!headerRow) {
    throw new Error("No table header available for export");
  }

  const columnIndexes = resolveIncludedColumnIndexes(table, excludeHeaders);
  if (!columnIndexes.length) {
    throw new Error("No exportable columns available");
  }

  const rows = visibleExportRows(table);
  const headers = columnIndexes.map((index) => normalizeCellText(headerRow.cells[index]?.textContent || ""));
  const csvLines = [headers.map(toCsvValue).join(",")];

  for (const row of rows) {
    const values = columnIndexes.map((index) => normalizeCellText(row.cells[index]?.textContent || ""));
    csvLines.push(values.map(toCsvValue).join(","));
  }

  const blob = new Blob([csvLines.join("\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${slugify(filename)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
