import { filterCatalog } from '../../../insights/catalog.js';
import { MODEL_COLUMNS } from '../columns.js';
import { renderTable } from '../table.js';

export function handleInventory(snapshot, { scope = 'all', limit = 100 } = {}) {
  const rows = filterCatalog(snapshot.models, { scope }).slice(0, limit);
  return renderTable(MODEL_COLUMNS, rows);
}
