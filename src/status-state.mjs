export function resolveStatusState(input = {}, state = null, aliases = {}) {
  const currentId = input.model?.id;
  const currentModel = aliases[currentId] || currentId || input.model?.display_name || null;
  const currentEffort = input.effort?.level || null;
  return {
    model:
      currentModel ||
      state?.latest?.backendModel ||
      state?.latest?.sentModel ||
      state?.latest?.sent?.split('@')[0] ||
      state?.control?.model ||
      'gpt-5.6-sol',
    effort:
      currentEffort ||
      state?.latest?.backendEffort ||
      state?.latest?.sentEffort ||
      state?.latest?.sent?.split('@')[1] ||
      state?.control?.effort ||
      null,
  };
}
