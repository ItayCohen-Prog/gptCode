import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-install-smoke-'));
const packDir = path.join(temp, 'pack');
const prefix = path.join(temp, 'prefix');
fs.mkdirSync(packDir);

try {
  run('npm', ['pack', '--pack-destination', packDir, '--ignore-scripts']);
  const tarball = fs.readdirSync(packDir).find((name) => name.endsWith('.tgz'));
  if (!tarball) throw new Error('npm pack did not create a tarball');
  run('npm', ['install', '--global', '--prefix', prefix, path.join(packDir, tarball), '--ignore-scripts']);

  const executable = process.platform === 'win32'
    ? path.join(prefix, 'gptcode.cmd')
    : path.join(prefix, 'bin', 'gptcode');
  const help = run(executable, ['--help']);
  const version = run(executable, ['--version']);
  if (!help.includes('Claude Code interface, GPT model, Codex OAuth')) {
    throw new Error('installed gptcode --help output is incorrect');
  }
  if (!/^\d+\.\d+\.\d+/.test(version.trim())) throw new Error('installed gptcode --version output is incorrect');
  console.log(`Install smoke passed: ${executable} (${version.trim()})`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

function run(command, args) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed:\n${result.stderr || result.stdout}`);
  }
  return result.stdout;
}
