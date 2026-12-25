const col = (header, key, format = (value) => value, align = undefined) => ({
  header,
  align,
  get: (row) => format(row[key]),
});

const price = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;
const variants = (value) => Array.isArray(value) && value.length ? value.join(', ') : '';

function selectorOf(row) {
  const provider = typeof row?.providerID === 'string' && row.providerID.length > 0
    ? row.providerID
    : (typeof row?.provider === 'string' && row.provider !== '-' ? row.provider : '');
  const id = typeof row?.id === 'string' ? row.id : '';
  if (!provider) return id;
  return `${provider}/${id}`;
}

export const MODEL_COLUMNS = [
  { header: 'Selector', align: undefined, get: selectorOf },
  col('Class', 'classification'),
  col('Input', 'input', price, 'right'),
  col('Output', 'output', price, 'right'),
  col('Variants', 'variants', variants),
];

export const INVENTORY_COLUMNS = MODEL_COLUMNS;
export const DETAIL_COLUMNS = MODEL_COLUMNS;
