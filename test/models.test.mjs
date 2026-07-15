import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compatibilityId,
  reconcileConfigWithCatalog,
  resolveModelCatalog,
} from '../src/models.mjs';

const config = {
  models: {
    discovery: true,
    picker: [
      {
        id: 'claude-gptcode-opus-4-7-sol',
        displayName: 'Configured Sol',
        model: 'gpt-5.6-sol',
        effort: 'high',
      },
      {
        id: 'claude-gptcode-gpt-custom',
        displayName: 'Custom fallback',
        model: 'gpt-custom',
        effort: 'low',
      },
    ],
  },
};

test('catalog follows visible Codex order, filters hidden/non-GPT models, and retains configured fallbacks', () => {
  const catalog = resolveModelCatalog(config, [
    {
      slug: 'gpt-5.6-sol',
      display_name: 'Upstream Sol',
      description: 'Frontier',
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }],
      context_window: 272000,
      visibility: 'list',
    },
    { slug: 'codex-auto-review', display_name: 'Hidden non-GPT', visibility: 'hide' },
    { slug: 'gpt-hidden', display_name: 'Hidden GPT', visibility: 'hide' },
    { slug: 'gpt-5.3-codex-spark', display_name: 'GPT-5.3-Codex-Spark', context_window: 128000, visibility: 'list' },
    {
      slug: 'gpt-5.6-luna',
      display_name: 'GPT-5.6-Luna',
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'max' }],
      context_window: 128000,
      visibility: 'list',
    },
  ]);

  assert.deepEqual(catalog.map((entry) => entry.model), ['gpt-5.6-sol', 'gpt-5.6-luna']);
  assert.equal(catalog.some((entry) => entry.model === 'gpt-5.3-codex-spark'), false);
  assert.equal(catalog[0].id, 'claude-gptcode-gpt-5.6-sol');
  assert.deepEqual(catalog[0].aliases, ['claude-gptcode-opus-4-7-sol']);
  assert.equal(catalog[0].displayName, 'Configured Sol');
  assert.equal(catalog[0].description, 'Frontier');
  assert.equal(catalog[0].effort, 'high');
  assert.deepEqual(catalog[0].supportedEfforts, ['low', 'high']);
  assert.equal(catalog[0].contextWindow, 272000);
  assert.equal(catalog[1].displayName, 'GPT-5.6-Luna');
  assert.equal(catalog[1].contextWindow, 128000);
});

test('discovery can be disabled without losing configured fallbacks', () => {
  const catalog = resolveModelCatalog({ models: { ...config.models, discovery: false } }, [
    { slug: 'gpt-new', visibility: 'list' },
  ]);
  assert.deepEqual(catalog.map((entry) => entry.model), ['gpt-5.6-sol', 'gpt-custom']);
});

test('compatibility IDs preserve readable GPT version punctuation', () => {
  assert.equal(compatibilityId('GPT-5.6 Luna'), 'claude-gptcode-gpt-5.6-luna');
});

test('catalog reconciliation remaps unavailable families and clamps their configured efforts', () => {
  const reconciled = reconcileConfigWithCatalog(structuredClone({
    models: {
      default: { model: 'gpt-removed', effort: 'max' },
      families: {
        opus: { model: 'gpt-removed', effort: 'max' },
        sonnet: { model: 'gpt-terra', effort: 'medium' },
        haiku: { model: 'gpt-removed-fast', effort: 'low' },
      },
    },
    subagent: { model: 'gpt-removed', effort: 'high', force: false },
  }), [
    { model: 'gpt-sol', supportedEfforts: ['low', 'high'] },
    { model: 'gpt-terra', supportedEfforts: ['low', 'medium', 'high'] },
  ]);

  assert.deepEqual(reconciled.models.default, { model: 'gpt-sol', effort: 'high' });
  assert.deepEqual(reconciled.models.families.opus, { model: 'gpt-sol', effort: 'high' });
  assert.deepEqual(reconciled.models.families.sonnet, { model: 'gpt-terra', effort: 'medium' });
  assert.deepEqual(reconciled.models.families.haiku, { model: 'gpt-terra', effort: 'low' });
});

test('forced subagents must use a currently available model and supported effort', () => {
  const base = {
    models: {
      default: { model: 'gpt-sol', effort: 'high' },
      families: { opus: { model: 'gpt-sol', effort: 'high' } },
    },
  };
  const catalog = [{ model: 'gpt-sol', supportedEfforts: ['low', 'medium', 'high'] }];

  assert.throws(
    () => reconcileConfigWithCatalog({
      ...structuredClone(base),
      subagent: { model: 'gpt-removed', effort: 'high', force: true },
    }, catalog),
    /Forced subagent model "gpt-removed" is not available/,
  );
  assert.throws(
    () => reconcileConfigWithCatalog({
      ...structuredClone(base),
      subagent: { model: 'gpt-sol', effort: 'max', force: true },
    }, catalog),
    /Forced subagent effort "max" is not available for gpt-sol/,
  );
  assert.doesNotThrow(() => reconcileConfigWithCatalog({
    ...structuredClone(base),
    subagent: { model: 'gpt-sol', effort: 'high', force: true },
  }, catalog));
});
