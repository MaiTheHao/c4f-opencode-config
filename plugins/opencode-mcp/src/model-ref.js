// Pure leaf module for model reference parsing/formatting.
// Zero local imports: safe to depend on from anywhere without import cycles.

export function parseModel(ref) {
  if (ref === null || ref === undefined) return null;
  if (typeof ref !== 'string') {
    throw new Error(`model must be provider/model#variant (got ${typeof ref})`);
  }
  const spec = ref;
  if (!spec || !spec.includes('/')) {
    throw new Error(`model must be provider/model#variant (got ${JSON.stringify(ref)})`);
  }
  const hashIndex = spec.indexOf('#');
  const head = hashIndex >= 0 ? spec.slice(0, hashIndex) : spec;
  const variant = hashIndex >= 0 ? spec.slice(hashIndex + 1) : '';
  const slashIndex = head.indexOf('/');
  const providerID = slashIndex >= 0 ? head.slice(0, slashIndex) : '';
  const id = slashIndex >= 0 ? head.slice(slashIndex + 1) : '';
  if (!providerID || !id) {
    throw new Error(`model must be provider/model#variant (got ${JSON.stringify(ref)})`);
  }
  const out = { providerID, id };
  if (variant) out.variant = variant;
  return out;
}

export function formatModel(ref) {
  if (!ref) return '-';
  const providerID = ref.providerID;
  const id = ref.id;
  let base = `${providerID}/${id}`;
  if (ref.variant) base += `#${ref.variant}`;
  return base;
}
