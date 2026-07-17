import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';

test('default system preamble is identity-only and leaves Workflow policy to Claude Code', () => {
  const expected = 'You are a GPT model running inside the gptCode adaptation of Claude Code. ' +
    "Follow the harness instructions and tool contracts exactly. References to 'Claude' in the harness " +
    'describe your runtime role, not your identity.';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-default-preamble-'));
  const file = path.join(dir, 'missing-config.json');
  const previous = process.env.GPTCODE_CONFIG;
  process.env.GPTCODE_CONFIG = file;
  try {
    const preamble = loadConfig().systemPreamble;
    const example = JSON.parse(fs.readFileSync(
      new URL('../gptcode.config.example.json', import.meta.url),
      'utf8',
    ));
    assert.equal(preamble, expected);
    assert.equal(example.systemPreamble, expected);
  } finally {
    if (previous === undefined) delete process.env.GPTCODE_CONFIG;
    else process.env.GPTCODE_CONFIG = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('native picker config accepts one or more distinct valid GPT fallbacks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-config-'));
  const file = path.join(dir, 'config.json');
  const previous = process.env.GPTCODE_CONFIG;
  process.env.GPTCODE_CONFIG = file;
  const valid = [
    { id: 'claude-one', displayName: 'One', model: 'gpt-one', effort: 'high' },
    { id: 'claude-two', displayName: 'Two', model: 'gpt-two', effort: 'medium' },
  ];
  try {
    fs.writeFileSync(file, JSON.stringify({ models: { picker: valid } }));
    assert.equal(loadConfig().models.picker.length, 2);

    fs.writeFileSync(file, JSON.stringify({ models: { picker: valid.slice(0, 1) } }));
    assert.equal(loadConfig().models.picker.length, 1);

    fs.writeFileSync(file, JSON.stringify({ models: { picker: [] } }));
    assert.throws(() => loadConfig(), /at least one/);

    fs.writeFileSync(file, JSON.stringify({ models: { picker: [valid[0], { ...valid[1], model: 'gpt-one' }] } }));
    assert.throws(() => loadConfig(), /Duplicate models.picker model/);

    fs.writeFileSync(file, JSON.stringify({ models: { picker: [valid[0], { ...valid[1], effort: 'impossible' }] } }));
    assert.throws(() => loadConfig(), /Invalid models.picker entry/);
  } finally {
    if (previous === undefined) delete process.env.GPTCODE_CONFIG;
    else process.env.GPTCODE_CONFIG = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('subagent policy is strictly validated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-subagent-config-'));
  const file = path.join(dir, 'config.json');
  const previous = process.env.GPTCODE_CONFIG;
  process.env.GPTCODE_CONFIG = file;
  try {
    fs.writeFileSync(file, JSON.stringify({ subagent: { force: 'false' } }));
    assert.throws(() => loadConfig(), /subagent.force/);
    fs.writeFileSync(file, JSON.stringify({ subagent: { effort: 'impossible' } }));
    assert.throws(() => loadConfig(), /subagent.effort/);
    fs.writeFileSync(file, JSON.stringify({ subagent: { model: '' } }));
    assert.throws(() => loadConfig(), /subagent.model/);
    fs.writeFileSync(file, JSON.stringify({ subagent: { force: false } }));
    assert.equal(loadConfig().subagent.force, false);
  } finally {
    if (previous === undefined) delete process.env.GPTCODE_CONFIG;
    else process.env.GPTCODE_CONFIG = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('default, family, and discovery routing fields are strictly validated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-routing-config-'));
  const file = path.join(dir, 'config.json');
  const previous = process.env.GPTCODE_CONFIG;
  process.env.GPTCODE_CONFIG = file;
  try {
    fs.writeFileSync(file, JSON.stringify({ models: { discovery: 'yes' } }));
    assert.throws(() => loadConfig(), /models.discovery/);
    fs.writeFileSync(file, JSON.stringify({ models: { default: { model: 'gpt-x', effort: 'loww' } } }));
    assert.throws(() => loadConfig(), /models.default/);
    fs.writeFileSync(file, JSON.stringify({ models: { families: { haiku: { model: 'gpt-x', effort: 'loww' } } } }));
    assert.throws(() => loadConfig(), /models.families.haiku/);
  } finally {
    if (previous === undefined) delete process.env.GPTCODE_CONFIG;
    else process.env.GPTCODE_CONFIG = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
