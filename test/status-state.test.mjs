import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveStatusState } from '../src/status-state.mjs';

test('status immediately follows native model and effort input instead of a stale audit', () => {
  const result = resolveStatusState(
    { model: { id: 'fable' }, effort: { level: 'xhigh' } },
    {
      control: { model: 'gpt-5.6-sol', effort: 'high' },
      latest: {
        sent: 'gpt-5.6-sol@high',
        sentModel: 'gpt-5.6-sol',
        sentEffort: 'high',
        backendModel: 'gpt-5.6-sol',
        backendEffort: 'high',
      },
    },
    { fable: 'gpt-5.6-terra' },
  );
  assert.deepEqual(result, { model: 'gpt-5.6-terra', effort: 'xhigh' });
});

test('status falls back to the latest backend-confirmed main turn', () => {
  const result = resolveStatusState({}, {
    latest: { backendModel: 'gpt-5.6-terra', backendEffort: 'max' },
  });
  assert.deepEqual(result, { model: 'gpt-5.6-terra', effort: 'max' });
});

test('status canonicalizes Claude synthesized default-row model IDs and effective effort', () => {
  const result = resolveStatusState(
    { model: { id: 'claude-gpt-5.5' }, effort: { level: 'max' } },
    { control: { models: [{ model: 'gpt-5.5', supportedEfforts: ['low', 'medium', 'high', 'xhigh'] }] } },
    { 'claude-gpt-5.5': 'gpt-5.5' },
  );
  assert.deepEqual(result, { model: 'gpt-5.5', effort: 'xhigh' });
});

test('status reconciles Ultracode through xhigh capabilities without losing its workflow label', () => {
  const supported = resolveStatusState(
    { model: { id: 'gpt-5.5' }, effort: { level: 'ultracode' } },
    { control: { models: [{ model: 'gpt-5.5', supportedEfforts: ['low', 'medium', 'high', 'xhigh'] }] } },
  );
  assert.deepEqual(supported, { model: 'gpt-5.5', effort: 'ultracode' });

  const clamped = resolveStatusState(
    { model: { id: 'gpt-high-only' }, effort: { level: 'ultracode' } },
    { control: { models: [{ model: 'gpt-high-only', supportedEfforts: ['low', 'medium', 'high'] }] } },
  );
  assert.deepEqual(clamped, { model: 'gpt-high-only', effort: 'high' });
});
