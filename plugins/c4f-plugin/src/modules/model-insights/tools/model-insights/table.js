/**
 * Compact markdown table renderer: no padding around pipes and no `-`
 * placeholders for empty cells (keeps tool output small without losing meaning).
 */

export function cellText(value) {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) {
    const items = value.map(cellText).filter((item) => item !== '');
    return items.join(', ');
  }
  return String(value)
    .replaceAll('|', '/')
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ')
    .trim();
}

export function renderTable(columns, rows) {
  const lines = [
    `|${columns.map((column) => column.header).join('|')}|`,
    `|${columns.map((column) => column.align === 'right' ? '---:' : '---').join('|')}|`,
  ];
  for (const row of rows) {
    lines.push(`|${columns.map((column) => cellText(column.get(row))).join('|')}|`);
  }
  return lines.join('\n');
}

export function renderStatus(status, message) {
  return renderTable([
    { header: 'status', get: (row) => row.status },
    { header: 'message', get: (row) => row.message },
  ], [{ status, message }]);
}
