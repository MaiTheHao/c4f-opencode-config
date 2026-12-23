const col = (header, key, format = (value) => value, align = undefined) => ({
  header,
  align,
  get: (row) => format(row[key]),
});

const price = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;
const variants = (value) => Array.isArray(value) && value.length ? value.join(', ') : null;

export const MODEL_COLUMNS = [
  col('Model', 'id'),
  col('Provider', 'provider'),
  col('Class', 'classification'),
  col('Input', 'input', price, 'right'),
  col('Output', 'output', price, 'right'),
  col('Variants', 'variants', variants),
];

export const INVENTORY_COLUMNS = MODEL_COLUMNS;
export const DETAIL_COLUMNS = MODEL_COLUMNS;
