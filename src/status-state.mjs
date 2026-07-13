export function resolveStatusState(input = {}, state = null, aliases = {}) {
  const currentId = input.model?.id;
  const currentModel = aliases[currentId] || currentId || input.model?.display_name || null;
  const currentEffort = input.effort?.level || null;
  const effectiveCurrentEffort = closestSupportedEffort(currentModel, currentEffort, state?.control?.models);
  return {
    model:
      currentModel ||
      state?.latest?.backendModel ||
      state?.latest?.sentModel ||
      state?.latest?.sent?.split('@')[0] ||
      state?.control?.model ||
      'gpt-5.6-sol',
    effort:
      effectiveCurrentEffort ||
      state?.latest?.backendEffort ||
      state?.latest?.sentEffort ||
      state?.latest?.sent?.split('@')[1] ||
      state?.control?.effort ||
      null,
  };
}

function closestSupportedEffort(model, requested, models = []) {
  if (!model || !requested) return requested;
  const supported = models.find((entry) => entry.model === model)?.supportedEfforts;
  const canonicalRequested = requested === 'ultracode' ? 'xhigh' : requested;
  if (!supported?.length || supported.includes(canonicalRequested)) return requested;
  const order = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  const requestedIndex = order.indexOf(canonicalRequested);
  return supported
    .map((effort) => ({ effort, index: order.indexOf(effort) }))
    .filter((entry) => entry.index >= 0 && entry.index <= requestedIndex)
    .sort((a, b) => b.index - a.index)[0]?.effort
    ?? supported[0];
}
