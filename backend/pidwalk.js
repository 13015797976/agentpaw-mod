'use strict';

// Resolve the terminal that owns a hook invocation (original implementation).
//
// Claude Code runs the hook as a child of the `claude` CLI, which is a child of
// the shell, which is a child of the terminal app. We walk parent PIDs up from
// the hook's parent until we hit a known terminal process (or a system root),
// and report that PID + the chain so the app can later focus that window.
//
// Windows walks Win32_Process parents via PowerShell, with an on-disk cache
// because PreToolUse hooks are hot and PowerShell startup is not free. Used only
// to power "💬 去回复" focus — purely a convenience signal.
//
// IMPORTANT (why this file looks the way it does): the host enforces its own
// hook timeout (WorkBuddy: 5s in ~/.workbuddy/settings.json). This walk runs on
// SessionStart / UserPromptSubmit / PreToolUse, i.e. on EVERY tool call. It must
// therefore fail FAST and never retry in a tight loop:
//   * one PowerShell process + ONE process-table snapshot (not one WMI query per
//     level, which cost seconds on a machine with hundreds of processes);
//   * a short exec timeout that leaves room for the Electron-as-Node boot;
//   * failure is cached too. Previously a failed walk was never cached, so every
//     hot hook paid the full timeout again — 4s+ per tool call against a 5s host
//     budget, which surfaced as "Hook timed out after 5000ms" and blocked
//     WorkBuddy entirely.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { statePath } = require('./paths');

const TERMINALS = new Set([
  'windowsterminal', 'wt', 'cmd', 'powershell', 'pwsh', 'mintty', 'conemu64', 'conemu',
  // editors with integrated terminals
  'code', 'cursor', 'code-insiders',
]);
const SYSTEM_ROOTS = new Set(['explorer', 'wininit', 'winlogon', 'services']);
const EDITORS = { code: 'code', cursor: 'cursor', 'code-insiders': 'code' };

const HEADLESS_RE = /\s(-p|--print)(\s|$)/;

// ---- Windows ----------------------------------------------------------------
//
// One PowerShell invocation reads the whole process table once and prints
// `pid|name|commandline` per level of the parent chain. That costs ~0.5–1.5s of
// PowerShell startup plus a single WMI snapshot, which is too much for a
// PreToolUse hook that fires on every tool call — so we cache the resolved chain
// in ~/.agentpaw/pidwalk-cache.json keyed by the Claude Code session id (stable
// for the life of a session; the hook's own ppid is a transient wrapper).

const WIN_CACHE = statePath('pidwalk-cache.json');
const WIN_CACHE_TTL = 6 * 60 * 60 * 1000;
// Negative entries expire faster: a slow/blocked PowerShell may recover, but we
// must not pay for it on every single tool call in the meantime.
const WIN_FAIL_TTL = 10 * 60 * 1000;
// Hard cap for the whole PowerShell call. Leaves ~3s of the host's 5s budget for
// Electron-as-Node startup + stdin read + the HTTP POST.
const WALK_TIMEOUT_MS = 1800;
const MAX_DEPTH_CAP = 8;

const EMPTY_RESULT = Object.freeze({ sourcePid: null, pidChain: [], editor: null, headless: false });

function readCacheFile() {
  try { return JSON.parse(fs.readFileSync(WIN_CACHE, 'utf8')) || {}; } catch { return {}; }
}

function winCacheRead(key) {
  const hit = readCacheFile()[String(key)];
  if (!hit) return null;
  const age = Date.now() - (hit.at || 0);
  if (age > (hit.failed ? WIN_FAIL_TTL : WIN_CACHE_TTL)) return null;
  // A previous walk that timed out / came back empty. Return the empty shape so
  // hot hooks bail out instantly instead of re-running PowerShell.
  if (hit.failed) return { ...EMPTY_RESULT };
  try {
    if (hit.result && hit.result.sourcePid) process.kill(hit.result.sourcePid, 0); // stale if the terminal died
  } catch (err) {
    // EPERM = 进程还活着、只是没权限探测（管理员终端很常见）。不能当成「终端
    // 已消失」，否则热钩子每次都会重跑 1-2s 的 PowerShell 全链遍历。
    if (err && err.code === 'EPERM') return hit.result || null;
    return null; // ESRCH — terminal is gone — a fresh walk is worth paying for
  }
  return hit.result || null;
}

function winCacheWrite(key, result, failed) {
  try {
    const all = readCacheFile();
    const now = Date.now();
    for (const k of Object.keys(all)) {
      const e = all[k] || {};
      const ttl = e.failed ? WIN_FAIL_TTL : WIN_CACHE_TTL;
      if (now - (e.at || 0) > ttl) delete all[k];
    }
    all[String(key)] = { at: now, failed: !!failed, result: result || null };
    fs.mkdirSync(path.dirname(WIN_CACHE), { recursive: true });
    const tmp = `${WIN_CACHE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all), 'utf8');
    fs.renameSync(tmp, WIN_CACHE);
  } catch {}
}

function winWalkChain(startPid, maxDepth) {
  const depth = Math.max(1, Math.min(Number(maxDepth) || MAX_DEPTH_CAP, MAX_DEPTH_CAP));
  // $PID is reserved in PowerShell; use $cur. CommandLine goes last because it
  // may itself contain '|'. The whole table is snapshotted once, then the chain
  // is walked in PowerShell memory — no per-level WMI round-trip.
  const script = [
    '$ProgressPreference = "SilentlyContinue"',
    '$all = @{}',
    'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine -ErrorAction SilentlyContinue | ForEach-Object { $all[[int]$_.ProcessId] = $_ }',
    '$cur = ' + Number(startPid),
    `for ($i = 0; $i -lt ${depth}; $i++) {`,
    '  $p = $all[$cur]',
    '  if (-not $p) { break }',
    '  Write-Output ("{0}|{1}|{2}" -f $p.ProcessId, $p.Name, $p.CommandLine)',
    '  $pp = [int]$p.ParentProcessId',
    '  if ($pp -le 0 -or $pp -eq $cur) { break }',
    '  $cur = $pp',
    '}',
  ].join('\n');
  const out = execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', timeout: WALK_TIMEOUT_MS, windowsHide: true });
  return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
    const [pid, name, ...rest] = line.split('|');
    return { pid: parseInt(pid, 10), name: String(name || ''), cmd: rest.join('|') };
  }).filter((e) => Number.isFinite(e.pid));
}

function winBase(name) {
  return String(name).toLowerCase().replace(/\.exe$/, '');
}

function resolveWin(startPid, maxDepth, cacheKey) {
  if (!startPid) return { ...EMPTY_RESULT };
  // The hook's ppid is a transient PowerShell wrapper (different every event),
  // so the cache is keyed by the Claude Code session id instead.
  if (cacheKey) {
    const cached = winCacheRead(cacheKey);
    if (cached) return cached;
  }

  let levels = null;
  try { levels = winWalkChain(startPid, maxDepth); } catch { levels = null; }
  if (!levels || !levels.length) {
    // Remember the failure so the next 10 minutes of hot hooks stay cheap.
    if (cacheKey) winCacheWrite(cacheKey, null, true);
    return { ...EMPTY_RESULT, pidChain: [startPid] };
  }

  const chain = [];
  let terminalPid = null;
  let lastGood = null;
  let editor = null;
  let headless = false;
  const HOOK_SHELLS = new Set(['powershell', 'pwsh', 'cmd']);
  for (let i = 0; i < levels.length; i++) {
    const { pid, name, cmd } = levels[i];
    const base = winBase(name);
    // System roots (explorer & co.) own real windows — keep them out of the
    // chain entirely or focus would raise a random Explorer window.
    if (SYSTEM_ROOTS.has(base)) break;
    chain.push(pid);
    if (!editor && EDITORS[base]) editor = EDITORS[base];
    if (!headless && (base === 'claude' || base === 'node') &&
        (base === 'claude' || /claude-code|@anthropic-ai/.test(cmd)) && HEADLESS_RE.test(' ' + cmd)) headless = true;
    // Level 0 is our own transient hook shell wrapper (hookinstall runs the
    // hook via powershell) — never treat it as the user's terminal.
    if (TERMINALS.has(base) && !(i === 0 && HOOK_SHELLS.has(base))) terminalPid = pid; // keep walking: WindowsTerminal sits above cmd/pwsh
    lastGood = pid;
  }
  const result = {
    sourcePid: terminalPid || lastGood || null, pidChain: chain, editor, headless,
  };
  if (cacheKey) winCacheWrite(cacheKey, result, false);
  return result;
}

// Returns focus fields. `cacheKey` is a stable per-session id so hot hooks skip
// PowerShell while the same session is active.
function resolve(startPid = process.ppid, maxDepth = 10, cacheKey = null) {
  return resolveWin(startPid, maxDepth, cacheKey);
}

module.exports = { resolve };
