import { filterCatalog } from '../../../insights/catalog.js';
import { MODEL_COLUMNS } from '../columns.js';
import { renderTable } from '../table.js';

export const DEFAULT_LIMIT = 20;

export function handleInventory(snapshot, { scope = 'all', limit = DEFAULT_LIMIT } = {}) {
  const filtered = filterCatalog(snapshot.models, { scope });
  const rows = filtered.slice(0, limit);
  const table = renderTable(MODEL_COLUMNS, rows);
  if (filtered.length > rows.length) {
    return `${table}\n\n_NOTE: showing ${rows.length} of ${filtered.length} model(s); narrow with scope/model or raise limit._`;
  }
  return table;
}
