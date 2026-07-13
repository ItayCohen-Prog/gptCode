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
