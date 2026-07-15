const VALID_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
const EXCLUDED_MODELS = new Set(['gpt-5.3-codex-spark']);

export function resolveModelCatalog(config, upstreamModels = []) {
  const configured = new Map((config.models?.picker || []).map((entry) => [entry.model, entry]));
  const discovered = config.models?.discovery === false
    ? []
    : upstreamModels.filter((entry) => {
      const model = entry?.slug || entry?.id || '';
      return entry?.visibility !== 'hide' && /^gpt-/i.test(model) && !EXCLUDED_MODELS.has(model);
    });
  const catalog = [];
  const seen = new Set();
  const hasLiveDiscovery = discovered.length > 0;

  for (const upstream of discovered) {
    const model = upstream.slug || upstream.id;
    const override = configured.get(model);
    const supportedEfforts = (upstream.supported_reasoning_levels || [])
      .map((entry) => entry?.effort)
      .filter((effort) => VALID_EFFORTS.has(effort));
    const id = compatibilityId(model);
    catalog.push({
      // Gateway discovery only accepts Anthropic-style IDs. Keep the real GPT
      // slug visible inside that compatibility prefix instead of inventing a
      // Claude family/version name.
      id,
      aliases: [...new Set([...(override?.aliases || []), override?.id].filter((alias) => alias && alias !== id))],
      displayName: override?.displayName || upstream.display_name || model,
      description: override?.description || upstream.description || 'GPT model available through Codex OAuth',
      model,
      effort: validEffort(override?.effort) || validEffort(upstream.default_reasoning_level) || 'medium',
      supportedEfforts,
      contextWindow: positiveInteger(upstream.context_window) || positiveInteger(override?.contextWindow) || 200_000,
    });
    seen.add(model);
  }

  for (const entry of hasLiveDiscovery ? [] : (config.models?.picker || [])) {
    if (seen.has(entry.model)) continue;
    catalog.push({
      ...entry,
      aliases: entry.aliases || [],
      description: entry.description || 'GPT model configured in gptCode',
      supportedEfforts: entry.supportedEfforts || [],
      contextWindow: positiveInteger(entry.contextWindow) || 200_000,
    });
    seen.add(entry.model);
  }
  return catalog;
}

export function compatibilityId(model) {
  return `claude-gptcode-${String(model).toLowerCase().replace(/[^a-z0-9.-]+/g, '-')}`;
}

export function reconcileConfigWithCatalog(config, catalog) {
  if (!catalog.length) throw new Error('Codex OAuth returned no usable GPT models');
  const byModel = new Map(catalog.map((entry) => [entry.model, entry]));
  const fallbacks = {
    opus: catalog[0],
    sonnet: catalog[1] ?? catalog[0],
    haiku: catalog[2] ?? catalog.at(-1) ?? catalog[0],
  };

  const configuredDefault = byModel.get(config.models.default.model) ?? catalog[0];
  config.models.default = {
    model: configuredDefault.model,
    effort: closestSupportedEffort(config.models.default.effort, configuredDefault.supportedEfforts),
  };

  for (const [family, target] of Object.entries(config.models.families || {})) {
    const entry = byModel.get(target.model) ?? fallbacks[family] ?? catalog[0];
    config.models.families[family] = {
      model: entry.model,
      effort: closestSupportedEffort(target.effort, entry.supportedEfforts),
    };
  }

  if (config.subagent?.force) {
    const target = byModel.get(config.subagent.model);
    if (!target) {
      throw new Error(`Forced subagent model "${config.subagent.model}" is not available in the current Codex OAuth model catalog`);
    }
    if (target.supportedEfforts?.length && !target.supportedEfforts.includes(config.subagent.effort)) {
      throw new Error(
        `Forced subagent effort "${config.subagent.effort}" is not available for ${target.model}; ` +
          `choose ${target.supportedEfforts.join(', ')}`,
      );
    }
  }
  return config;
}

export function closestSupportedEffort(requested, supported = []) {
  if (!supported.length || supported.includes(requested)) return requested;
  const order = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  const requestedIndex = order.indexOf(requested);
  const ranked = supported
    .map((effort) => ({ effort, index: order.indexOf(effort) }))
    .filter((entry) => entry.index >= 0)
    .sort((a, b) => b.index - a.index);
  return ranked.find((entry) => entry.index <= requestedIndex)?.effort
    ?? ranked.at(-1)?.effort
    ?? requested;
}

function validEffort(value) {
  return VALID_EFFORTS.has(value) ? value : null;
}

function positiveInteger(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}
