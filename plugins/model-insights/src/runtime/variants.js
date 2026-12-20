import _ from 'lodash';

/**
 * Read variant IDs from the OpenCode runtime model record.
 * Supports the runtime's string and { id } forms, preserving order.
 */
export function extractVariantIDs(variants) {
  if (!Array.isArray(variants)) return [];

  return _.uniq(
    variants
      .map((variant) => {
        if (typeof variant === 'string') return variant.trim();
        if (_.isPlainObject(variant) && typeof variant.id === 'string') return variant.id.trim();
        return '';
      })
      .filter(Boolean),
  );
}
