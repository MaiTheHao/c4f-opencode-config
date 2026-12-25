import { resolveModel } from '../../../insights/catalog.js';
import { MODEL_COLUMNS } from '../columns.js';
import { renderStatus, renderTable } from '../table.js';

export function handleDetail(snapshot, { model } = {}) {
  const resolved = resolveModel(snapshot.models, model);
  if (resolved.error) return renderStatus('ERROR', resolved.error);
  if (resolved.matches.length === 0) return renderStatus('NOT_FOUND', `no runtime model matched ${JSON.stringify(model)}`);
  if (resolved.ambiguous) return renderStatus('AMBIGUOUS', 'model ID is ambiguous; use the exact provider/model selector');
  return renderTable(MODEL_COLUMNS, resolved.matches);
}
