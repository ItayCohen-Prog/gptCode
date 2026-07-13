#!/usr/bin/env node
// gptCode branded status line. Claude Code pipes a JSON blob on stdin and
// renders this script's stdout as the status row. We show on-brand text with
// the current model, reasoning level, and the real ChatGPT OAuth upstream — passed in via GPTCODE_STATUS_AUTH by the
// launcher, since Claude Code's own footer can only guess "API Usage Billing".
const ORANGE = '\x1b[38;5;208m';
const DIM = '\x1b[38;5;245m';
const CYAN = '\x1b[38;5;80m';
const GREEN = '\x1b[38;5;114m';
const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';

const EFFORT_LABELS = { low: 'Light', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Ultra', none: 'None' };

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}

// One bounded proxy lookup for the latest backend-confirmed turn plus any
// session override. Falls back silently to Claude's stdin state.
async function proxyState() {
  const base = process.env.ANTHROPIC_BASE_URL;
  if (!base) return null;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 350);
    const headers = { 'x-api-key': process.env.ANTHROPIC_AUTH_TOKEN || '' };
    const [controlRes, auditRes] = await Promise.all([
      fetch(`${base}/control`, { headers, signal: ctrl.signal }),
      fetch(`${base}/audit?n=1`, { headers, signal: ctrl.signal }),
    ]);
    clearTimeout(t);
    if (!controlRes.ok || !auditRes.ok) return null;
    const [control, audit] = await Promise.all([controlRes.json(), auditRes.json()]);
    return { control, latest: audit.entries?.at(-1) ?? null };
  } catch {
    return null;
  }
}

function shorten(dir) {
  if (!dir) return '';
  const home = process.env.USERPROFILE || process.env.HOME || '';
  let d = home && dir.startsWith(home) ? '~' + dir.slice(home.length) : dir;
  d = d.replace(/\\/g, '/');
  const parts = d.split('/').filter(Boolean);
  return parts.length > 2 ? '…/' + parts.slice(-2).join('/') : d;
}

const input = await readStdin();
const state = await proxyState();

const model =
  state?.latest?.backendModel ||
  state?.latest?.sent?.split('@')[0] ||
  state?.control?.modelOverride ||
  input.model?.id ||
  input.model?.display_name ||
  'gpt-5.6-sol';
const effortRaw =
  state?.latest?.backendEffort ||
  state?.latest?.sent?.split('@')[1] ||
  state?.control?.effortOverride ||
  input.effort?.level ||
  null;
const effortLabel = effortRaw ? EFFORT_LABELS[effortRaw] ?? effortRaw : 'Auto';
const auth = process.env.GPTCODE_STATUS_AUTH || 'ChatGPT';
const dir = shorten(input.workspace?.current_dir || input.cwd || '');

const sep = `${DIM} · ${RESET}`;
const parts = [
  `${ORANGE}${BOLD}⚡ gptCode${RESET}`,
  `${CYAN}${model}${RESET}`,
  `${GREEN}${effortLabel}${RESET}`,
  `${DIM}${auth}${RESET}`,
];
if (dir) parts.push(`${DIM}${dir}${RESET}`);
process.stdout.write(parts.join(sep));
