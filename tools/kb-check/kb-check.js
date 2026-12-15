#!/usr/bin/env node
// Проверка баз знаний QA (Obsidian): ссылки, секреты, фронтматтер, статусы, имена файлов, набор «00 Контекст».
// Только читает файлы, в сеть не ходит.
//
// Базы и набор «00 Контекст» задаются в kb-check.config.json рядом со скриптом
// (или путь в переменной KB_CHECK_CONFIG).
//
// Запуск:
//   node kb-check.js           — все базы из конфига
//   node kb-check.js <ключ>   — одна база (ключ из конфига)
//   добавить --all, чтобы показать все замечания (по умолчанию — до 15 на вид проверки)
//
// Код выхода: 0 — ошибок нет (предупреждения допустимы), 1 — есть ошибки.

const fs = require('fs');
const path = require('path');

const CONFIG_PATH = process.env.KB_CHECK_CONFIG || path.join(__dirname, 'kb-check.config.json');
if (!fs.existsSync(CONFIG_PATH)) { console.error('Нет конфига: ' + CONFIG_PATH + ' (см. kb-check.config.example.json)'); process.exit(2); }
const CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const BASES = CONFIG.bases;
const STALE_DAYS = CONFIG.staleDays || 60;
const CONTEXT_DIR = CONFIG.contextDir || '00 Контекст';
const TEMPLATES_DIR = CONFIG.templatesDir || 'Шаблоны';

// Папка → префикс ID и тип документа.
const FOLDERS = {
  '02 Требования': { prefix: 'REQ', type: 'требование' },
  '03 Вопросы': { prefix: 'Q', type: 'вопрос' },
  '04 Решения': { prefix: 'DEC', type: 'решение' },
  '05 Тест-кейсы': { prefix: 'TC', type: ['тест-кейс', 'тест-кейс-e2e'] },
};

const STATUSES = {
  'требование': ['черновик', 'на анализе', 'есть вопросы', 'согласовано', 'отклонено', 'устарело'],
  'вопрос': ['открыт', 'задан', 'отвечен', 'закрыт'],
  'тест-кейс': ['актуален', 'требует обновления', 'устарел'],
  'тест-кейс-e2e': ['актуален', 'требует обновления', 'устарел'],
};

// Секреты. Текст правил («grep -c eyJ = 0») не считается: ищем сам токен.
const SECRETS = [
  { re: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, what: 'JWT-токен' },
  { re: /\b(password|пароль|passwd|pwd)\s*[:=]\s*["']?[^\s"'`<>|]{4,}/i, what: 'пароль' },
  { re: /\b(api[_-]?key|secret|token|access[_-]?token)\s*[:=]\s*["']?(?=[A-Za-z0-9_\-]*\d)(?=[A-Za-z0-9_\-]*[A-Za-z])[A-Za-z0-9_\-]{20,}/i, what: 'ключ или токен' },
  { re: /\bBearer\s+[A-Za-z0-9_\-.]{20,}/, what: 'Bearer-токен' },
  { re: /\b(sk|pk|ghp|glpat)[-_][A-Za-z0-9_\-]{16,}/, what: 'ключ сервиса' },
  { re: /\bATATT[A-Za-z0-9_\-=]{20,}/, what: 'токен Atlassian' },
];

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const args = process.argv.slice(2);
const showAll = args.includes('--all');
const pick = args.filter(a => !a.startsWith('--'));
const bases = pick.length ? pick.map(k => BASES[k] || die('Неизвестная база: ' + k + ' (есть: ' + Object.keys(BASES).join(', ') + ')')) : Object.values(BASES);

function die(m) { console.error(m); process.exit(2); }

function walk(root) {
  const out = [];
  (function w(d) {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      if (f.name.startsWith('.') || f.name === 'node_modules') continue;
      const p = path.join(d, f.name);
      if (f.isDirectory()) w(p); else out.push(path.relative(root, p).replace(/\\/g, '/'));
    }
  })(root);
  return out;
}

function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_]+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return fm;
}

// Убрать код (```…``` и `…`), чтобы плейсхолдеры в коде не считались ссылками.
function stripCode(t) { return t.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, ''); }

function headings(text) {
  return new Set(text.split(/\r?\n/).filter(l => /^#+ /.test(l)).map(l => l.replace(/^#+ /, '').trim()));
}

let totalErrors = 0;

for (const base of bases) {
  if (!fs.existsSync(base.root)) { console.log(`\n### ${base.name}: папка ${base.root} не найдена`); totalErrors++; continue; }
  const files = walk(base.root);
  const md = files.filter(f => f.endsWith('.md'));
  const byFull = new Map(), byBase = new Map();
  for (const f of files) {
    const noExt = f.replace(/\.md$/, '');
    byFull.set(noExt, f);
    const b = path.posix.basename(noExt);
    if (!byBase.has(b)) byBase.set(b, f);
  }
  const texts = new Map(md.map(f => [f, fs.readFileSync(path.join(base.root, f), 'utf8')]));
  const headCache = new Map();
  const heads = f => { if (!headCache.has(f)) headCache.set(f, headings(texts.get(f) || '')); return headCache.get(f); };

  const issues = []; // {level, kind, file, msg}
  const add = (level, kind, file, msg) => issues.push({ level, kind, file, msg });

  const isTemplate = f => f.startsWith(TEMPLATES_DIR + '/');
  const ids = new Map();

  for (const f of md) {
    const t = texts.get(f);
    const fm = frontmatter(t);

    // 1. Ссылки [[…]] и [[…#…]]
    if (!isTemplate(f)) {
      const body = stripCode(t);
      for (const m of body.matchAll(/\[\[([^\]|#\n]+)(?:#([^\]|\n]+))?(?:\|[^\]\n]*)?\]\]/g)) {
        const target = m[1].trim().replace(/\\$/, '');
        if (!target) continue; // [[#Заголовок]] внутри файла
        const hit = byFull.get(target) || byBase.get(target) || byFull.get(target.replace(/\.md$/, '')) || byBase.get(target.replace(/\.md$/, ''));
        if (!hit) { add('ошибка', 'Битая ссылка', f, `[[${target}]] — файла нет`); continue; }
        if (m[2] && hit.endsWith('.md')) {
          const h = m[2].trim().replace(/\\$/, '');
          if (!heads(hit).has(h)) add('предупреждение', 'Нет заголовка', f, `[[${target}#${h}]] — заголовка нет`);
        }
      }
      // Ссылки внутри фронтматтера (task, requirements)
    }

    // 2. Секреты (и в шаблонах тоже)
    t.split(/\r?\n/).forEach((line, i) => {
      for (const s of SECRETS) if (s.re.test(line)) add('ошибка', 'Похоже на секрет', f, `строка ${i + 1}: ${s.what}`);
    });

    if (isTemplate(f)) continue;

    // 3. Фронтматтер, ID, статусы, даты
    const folder = f.split('/')[0];
    const rule = FOLDERS[folder];
    if (rule && f.split('/').length === 2) {
      if (!fm) { add('ошибка', 'Нет фронтматтера', f, ''); continue; }
      const types = [].concat(rule.type);
      if (!types.includes(fm.type)) add('предупреждение', 'Тип документа', f, `type: «${fm.type || ''}», ожидалось ${types.join(' или ')}`);
      const name = path.posix.basename(f, '.md');
      const idMatch = name.match(new RegExp(`^(${rule.prefix}-\\d{4})\\b`));
      if (!idMatch) add('предупреждение', 'Имя файла', f, `имя не начинается с ${rule.prefix}-NNNN`);
      else {
        if (fm.id && fm.id !== idMatch[1]) add('ошибка', 'ID не совпадает', f, `id: ${fm.id}, в имени ${idMatch[1]}`);
        if (ids.has(idMatch[1])) add('ошибка', 'Повтор ID', f, `${idMatch[1]} уже есть: ${ids.get(idMatch[1])}`);
        else ids.set(idMatch[1], f);
      }
      const allowed = STATUSES[fm.type];
      if (allowed && fm.status !== undefined && !allowed.includes(fm.status)) add('предупреждение', 'Статус', f, `status: «${fm.status}», допустимо: ${allowed.join(', ')}`);
      if (fm.type === 'требование' && fm.status === 'согласовано' && !fm.confirmed_by) add('ошибка', 'Согласовано без человека', f, 'status: согласовано, но confirmed_by пуст');
      if (/ai agent|claude|агент/i.test(fm.confirmed_by || '')) add('ошибка', 'Согласовано агентом', f, `confirmed_by: ${fm.confirmed_by}`);
      if (fm.type === 'вопрос' && fm.status === 'отвечен' && !fm.answered_by) add('предупреждение', 'Ответ без автора', f, 'status: отвечен, answered_by пуст');
    }
    if (fm) {
      for (const k of ['created', 'updated']) {
        if (fm[k] && !DATE.test(fm[k]) && !/^\d{4}-\d{2}-\d{2}\b/.test(fm[k])) add('предупреждение', 'Формат даты', f, `${k}: «${fm[k]}» (нужно ГГГГ-ММ-ДД)`);
      }
      if (/\{\{(date|title)\}\}/.test(t)) add('ошибка', 'Не заполнен шаблон', f, 'остался {{date}} или {{title}}');
      if (fm.created && fm.updated && DATE.test(fm.created) && DATE.test(fm.updated) && fm.updated < fm.created) add('предупреждение', 'Даты', f, `updated ${fm.updated} раньше created ${fm.created}`);
    }
    if (!/^(CLAUDE|README)\.md$/.test(f) && /<!--(?!\s*\/?\s*[A-Z:_ ]+\s*-->)[\s\S]*?-->/.test(t.replace(/`[^`\n]*`/g,''))) add('предупреждение', 'Комментарий шаблона', f, 'остался HTML-комментарий <!-- … -->');
  }

  // 4. Набор «00 Контекст»
  for (const c of base.context) {
    const f = `${CONTEXT_DIR}/${c}.md`;
    if (!texts.has(f)) { add('ошибка', 'Набор ' + CONTEXT_DIR, f, 'файла нет'); continue; }
    const fm = frontmatter(texts.get(f)) || {};
    if (!fm.updated) add('предупреждение', 'Набор ' + CONTEXT_DIR, f, 'нет поля updated');
    else {
      const days = Math.round((Date.now() - new Date(fm.updated)) / 864e5);
      if (days > STALE_DAYS) add('предупреждение', 'Набор ' + CONTEXT_DIR, f, `updated ${fm.updated} — больше ${STALE_DAYS} дней назад, стоит сверить`);
    }
  }

  // Вывод
  const errors = issues.filter(i => i.level === 'ошибка').length;
  const warns = issues.length - errors;
  totalErrors += errors;
  console.log(`\n### ${base.name} (${base.root}) — файлов .md: ${md.length}; ошибок: ${errors}; предупреждений: ${warns}`);
  const kinds = [...new Set(issues.map(i => i.level + '|' + i.kind))].sort();
  for (const k of kinds) {
    const [level, kind] = k.split('|');
    const list = issues.filter(i => i.level === level && i.kind === kind);
    console.log(`\n[${level}] ${kind}: ${list.length}`);
    for (const i of (showAll ? list : list.slice(0, 15))) console.log(`  - ${i.file}${i.msg ? ' — ' + i.msg : ''}`);
    if (!showAll && list.length > 15) console.log(`  … и ещё ${list.length - 15} (запуск с --all покажет все)`);
  }
  if (!issues.length) console.log('Замечаний нет.');
}

console.log(`\nИтого ошибок: ${totalErrors}. ${totalErrors ? 'Ошибки стоит поправить до синхронизации.' : 'Можно синхронизировать.'}`);
process.exit(totalErrors ? 1 : 0);
