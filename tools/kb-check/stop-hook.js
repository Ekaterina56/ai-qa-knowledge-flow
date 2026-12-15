#!/usr/bin/env node
// Хук Claude Code (событие Stop): если за этот ответ агента менялись .md-файлы
// в базах знаний, запускает kb-check по изменённой базе. При ошибках возвращает
// их агенту (decision: block), чтобы он исправил. Только читает, ничего не правит.
//
// Как определяется «менялись за этот ответ»: время изменения файла позже,
// чем последнее сообщение пользователя в транскрипте. Так ловятся правки через
// Edit/Write, через Bash и правки субагентов.
//
// Защита от зацикливания: если агент уже продолжал работу по этому хуку
// (stop_hook_active = true), второй раз не блокирует, а только показывает сообщение.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const CONFIG_PATH = process.env.KB_CHECK_CONFIG || path.join(__dirname, 'kb-check.config.json');
let BASES = [];
try {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  BASES = Object.entries(cfg.bases).map(([key, b]) => ({ key, name: b.name, root: b.root }));
} catch { process.exit(0); } // нет конфига — хук молчит, работу агента не ломает
const SKIP_DIRS = new Set(['.git', '.obsidian', '.trash', 'node_modules']);
const KB_CHECK = process.env.KB_CHECK_SCRIPT || path.join(__dirname, 'kb-check.js'); // переменная — только для теста хука

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

// Время последнего настоящего сообщения пользователя (не результата инструмента).
function lastPromptTime(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const lines = fs.readFileSync(transcriptPath, 'utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== 'user' || e.isSidechain || e.isMeta || !e.message) continue;
    const c = e.message.content;
    const isToolResult = Array.isArray(c) && c.some(p => p && p.type === 'tool_result');
    if (isToolResult) continue;
    const t = Date.parse(e.timestamp);
    if (!isNaN(t)) return t;
  }
  return null;
}

function changedSince(root, since) {
  const found = [];
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(path.join(dir, ent.name));
      } else if (ent.name.endsWith('.md')) {
        const p = path.join(dir, ent.name);
        try { if (fs.statSync(p).mtimeMs > since) found.push(p); } catch {}
      }
    }
  };
  walk(root);
  return found;
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj));
  process.exit(0);
}

const input = (() => { try { return JSON.parse(readStdin() || '{}'); } catch { return {}; } })();
const since = lastPromptTime(input.transcript_path);
if (since === null) process.exit(0);

const reports = [];
let failed = false;
for (const b of BASES) {
  if (!fs.existsSync(b.root)) continue;
  const changed = changedSince(b.root, since);
  if (!changed.length) continue;
  const r = spawnSync(process.execPath, [KB_CHECK, b.key], { encoding: 'utf8', timeout: 50000 });
  const text = ((r.stdout || '') + (r.stderr || '')).trim();
  if (r.status !== 0) {
    failed = true;
    reports.push(`### ${b.name}: изменено файлов ${changed.length}\n${text.slice(0, 6000)}`);
  }
}

if (!failed) process.exit(0);

const body = reports.join('\n\n');
if (input.stop_hook_active) {
  out({ systemMessage: 'kb-check: в базе остались ошибки после правок агента. Запустите проверку вручную: node ' + path.join(__dirname, 'kb-check.js') + ' --all' });
}
out({
  decision: 'block',
  reason: 'Автопроверка kb-check: после правок в базе знаний найдены ошибки. ' +
    'Исправь те, что появились из-за правок в этом ответе (битые ссылки, фронтматтер, ID, статусы, секреты). ' +
    'Чужие старые ошибки не трогай — перечисли их пользователю. Затем коротко сообщи, что исправлено.\n\n' + body,
});
