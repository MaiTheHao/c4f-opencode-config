export function configError(message, details = {}) {
  const error = new Error(message);
  error.name = 'SwarmAgentConfigError';
  error.details = details;
  return error;
}
