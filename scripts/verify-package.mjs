import { spawnSync } from 'node:child_process';

const result = spawnSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
});

if (result.status !== 0) {
  process.stderr.write(result.stderr || result.stdout);
  process.exit(result.status || 1);
}

let report;
try {
  report = JSON.parse(result.stdout)[0];
} catch (error) {
  console.error(`Could not parse npm pack report: ${error.message}`);
  process.exit(1);
}

const files = new Set(report.files.map((file) => file.path.replace(/\\/g, '/')));
const required = [
  'README.md',
  'LICENSE',
  'CHANGELOG.md',
  'SECURITY.md',
  'package.json',
  'bin/gptcode.js',
  'src/server.mjs',
  'src/auth.mjs',
  'claude-plugin/.claude-plugin/plugin.json',
  'claude-plugin/scripts/control.mjs',
  'gptcode.config.example.json',
];
const missing = required.filter((file) => !files.has(file));
const forbidden = [...files].filter((file) =>
  file.startsWith('test/') ||
  file.startsWith('scripts/') ||
  file === 'gptcode.config.json' ||
  file === '.env' ||
  file.endsWith('.log')
);

if (missing.length || forbidden.length) {
  if (missing.length) console.error(`Missing package files: ${missing.join(', ')}`);
  if (forbidden.length) console.error(`Forbidden package files: ${forbidden.join(', ')}`);
  process.exit(1);
}

console.log(`Package verified: ${report.filename}, ${report.entryCount} files, ${report.size} bytes`);
