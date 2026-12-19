#!/usr/bin/env node
'use strict';
/* Запись выбранных моделей в worker.json (2.31.7).
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ ФАЙЛ, А НЕ JSON В КОМАНДНОЙ СТРОКЕ УСТАНОВЩИКА.
 * Установщик (.bat и .command) обязан записать в `~/.tarnet/worker.json`
 * массив `models: [{id, enabled, priority}]`. Собирать JSON в .bat —
 * это экранирование кавычек через cmd, где ломается всё, что содержит
 * `&`, `|`, `(`; плюс в .bat нет средств слить запись с уже существующим
 * файлом (там уже может быть address и другие поля). Node у установщика
 * УЖЕ есть и проверен на шаге 1/4, поэтому скрипт на нём — самый дешёвый
 * способ сделать запись атомарной и не потерять чужие поля.
 *
 * Формат модели: `id` (тег Ollama как есть), `enabled: true`,
 * `priority` — порядок выбора пользователем, 1 = основная.
 *
 * Запуск установщиком:
 *   node worker-config.js --set-models "gpt-oss:20b,qwen2.5-coder:1.5b"
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

/* Та же форма, что INSTALL_MODEL_RE в server.js: имя тега Ollama.
 * Никаких кавычек/пробелов/переводов строк — значение уходит в запуск
 * `ollama pull` и в объявление воркера. */
const MODEL_RE = /^[A-Za-z0-9._:\/-]{1,120}$/;

function workerConfigPath(home = os.homedir()) {
  return path.join(home, '.tarnet', 'worker.json');
}

/* Чистая функция: из строки "a,b" получить валидные уникальные id в порядке
 * приоритета. Дубликаты убираются: две записи одной модели с разным
 * priority бессмысленны и заставили бы воркера объявлять её дважды. */
function parseModelIds(raw) {
  const out = [];
  const seen = new Set();
  for (const part of String(raw || '').split(',')) {
    const id = part.trim();
    if (!id || !MODEL_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/* `models` — массив в форме из директивы пилота:
 *   [{ id, enabled, priority }]
 * Остальные поля worker.json (address, createdAt и всё, что добавит
 * человек или следующая версия) сохраняются как были. */
function mergeModels(existing, ids) {
  const prev = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const models = ids.map((id, i) => ({ id, enabled: true, priority: i + 1 }));
  return { ...prev, models };
}

function setModels(ids, file = workerConfigPath()) {
  let prev = {};
  try {
    prev = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_e) {
    prev = {};
  }
  const clean = parseModelIds(Array.isArray(ids) ? ids.join(',') : ids);
  const next = mergeModels(prev, clean);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  /* Атомарно: установщик может оборваться на середине записи, и битый
   * worker.json стоил бы воркеру нового адреса (потеря истории). */
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  try { fs.chmodSync(tmp, 0o600); } catch (_e) { /* Windows: chmod может быть недоступен */ }
  fs.renameSync(tmp, file);
  return next;
}

function main(argv = process.argv.slice(2)) {
  const i = argv.indexOf('--set-models');
  if (i === -1 || !argv[i + 1]) {
    console.error('usage: worker-config.js --set-models id1,id2,...');
    return 2;
  }
  const ids = parseModelIds(argv[i + 1]);
  if (!ids.length) {
    console.error('worker-config: нет ни одного валидного id модели');
    return 2;
  }
  const file = workerConfigPath();
  const next = setModels(ids, file);
  console.log(`worker.json: models=${next.models.map((m) => `${m.id}(${m.priority})`).join(',')} -> ${file}`);
  return 0;
}

module.exports = { MODEL_RE, workerConfigPath, parseModelIds, mergeModels, setModels };

if (require.main === module) {
  try {
    process.exit(main());
  } catch (e) {
    console.error(`worker-config: ${e.message}`);
    process.exit(1);
  }
}
