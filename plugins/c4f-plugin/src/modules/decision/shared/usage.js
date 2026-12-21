export function normalizeUsage(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const numeric = (...values) => {
    for (const value of values) {
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
    return 0;
  };
  const inputTokens = numeric(
    source.inputTokens,
    source.input_tokens,
    source.input,
    source.prompt_tokens,
    source.promptTokenCount,
  );
  const outputTokens = numeric(
    source.outputTokens,
    source.output_tokens,
    source.output,
    source.completion_tokens,
    source.candidatesTokenCount,
  );
  const totalTokens = numeric(
    source.totalTokens,
    source.total_tokens,
    source.total,
    source.totalTokenCount,
  ) || inputTokens + outputTokens;
  return { inputTokens, outputTokens, totalTokens };
}
