#!/usr/bin/env node
'use strict';
/* Управление моделями: list/add/remove/use/stop-all/status/reload (2.31.8).
 *
 * Установщик (.bat и .command) пишет в `~/.tarnet/worker.json` массивом
 * `models: [{id, enabled, priority}]`. Этот скрипт даёт оператору те же
 * возможности без перезапуска воркера: запись идёт в тот же файл, воркер
 * при следующем пульсе (или по hot reload по mtime) подхватывает её.
 *
 * Формат модели: `id` (тег Ollama как есть), `enabled: true`,
 * `priority` — порядок выбора пользователем, 1 = основная.
 *
 * Запуск установщиком:
 *   node worker-config.js --set-models "gpt-oss:20b,qwen2.5-coder:1.5b"
 *   node worker-config.js --add-model qwen2.5-coder:1.5b
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

/* Та же форма, что INSTALL_MODEL_RE в server.js: имя тега Ollama.
 * Никаких кавычек/пробелов/переводов строк — значение уходит в запуск
 * `ollama pull` и в объявление воркера. */
const MODEL_RE = /^[A-Za-z0-9._:\/-]{1,120}$/;

/* Домашняя папка воркера. */
function workerConfigPath(home = os.homedir()) {
  return path.join(home, '.tarnet', 'worker.json');
}

/* Чистая функция: из строки "a,b" получить валидные уникальные id в порядке
 * приоритета. Дубликаты убираются: две записи одной модели с разным
 * priority бессмысленны и заставили бы воркера объявить её дважды. */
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

/* Чтение worker.json → объект (битый файл — это «пусто», а не падение). */
function readConfig(file = workerConfigPath()) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
  } catch (_e) { return {}; }
}

/* Атомарная запись worker.json: tmp + rename, сохраняя остальные поля.
 * Вызывается setModels (та же логика, что и у установщика). */
function writeConfig(next, file = workerConfigPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  try { fs.chmodSync(tmp, 0o600); } catch (_e) { /* Windows: chmod может быть недоступен */ }
  fs.renameSync(tmp, file);
  return next;
}

/* `models` — массив в форме из директивы пилота:
 *   [{ id, enabled, priority }]
 * mergeModels перестраивает массив по priority (1 = основная) и сохраняет
 * остальные поля worker.json. */
function mergeModels(existing, ids) {
  const prev = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const models = ids.map((id, i) => ({ id, enabled: true, priority: i + 1 }));
  return { ...prev, models };
}

/* setModels: заменить модели списком id. Остальные поля сохраняются. */
function setModels(ids, file = workerConfigPath()) {
  const clean = parseModelIds(Array.isArray(ids) ? ids.join(',') : ids);
  if (!clean.length) {
    throw new Error('нет ни одного валидного id модели');
  }
  return writeConfig(mergeModels(readConfig(file), clean), file);
}

/* addModel: добавить id в конец (новый priority = последний+1).
 * Если модель уже есть — переместить её в конец (приоритет переустановлен). */
function addModel(id, file = workerConfigPath()) {
  if (!MODEL_RE.test(id)) throw new Error(`неверный id модели: ${id}`);
  const cfg = readConfig(file);
  const models = Array.isArray(cfg.models) ? cfg.models.filter((m) => m && typeof m.id === 'string') : [];
  const without = models.filter((m) => m.id !== id);
  const moved = models.find((m) => m.id === id) || { id, enabled: true, priority: without.length + 1 };
  const nextModels = [...without, moved];
  const next = { ...cfg, models: nextModels };
  return writeConfig(next, file);
}

/* removeModel: удалить id из models (другие поля сохраняются). */
function removeModel(id, file = workerConfigPath()) {
  const cfg = readConfig(file);
  const next = { ...cfg, models: (Array.isArray(cfg.models) ? cfg.models : []).filter((m) => m && m.id !== id) };
  return writeConfig(next, file);
}

/* useModel: «использовать» модель — приоритет переустановить: модель
 * перемещается в конец (последний priority). */
function useModel(id, file = workerConfigPath()) {
  const cfg = readConfig(file);
  const models = (Array.isArray(cfg.models) ? cfg.models : []).map((m) => ({ ...m }));
  const idx = models.findIndex((m) => m.id === id);
  if (idx < 0) throw new Error(`нет такой модели: ${id}`);
  const [moved] = models.splice(idx, 1);
  moved.priority = models.length + 1;
  return writeConfig({ ...cfg, models }, file);
}

/* enabledConfiguredModels: включённые модели в порядке приоритета.
 * `enabled: false` — пауза, модель не объявляется. Сортировка устойчивая:
 * одинаковый priority сохраняет порядок записи. */
function enabledConfiguredModels(cfg) {
  const arr = cfg && Array.isArray(cfg.models) ? cfg.models : [];
  const withIdx = arr
    .map((m, i) => ({ m, i }))
    .filter(({ m }) => m && typeof m.id === 'string' && MODEL_RE.test(m.id)
      && m.enabled !== false && m.enabled !== 0);
  withIdx.sort((a, b) => {
    const pa = Number.isFinite(Number(a.m.priority)) ? Number(a.m.priority) : Number.MAX_SAFE_INTEGER;
    const pb = Number.isFinite(Number(b.m.priority)) ? Number(b.m.priority) : Number.MAX_SAFE_INTEGER;
    return pa - pb || a.i - b.i;
  });
  return withIdx.map(({ m }) => m.id);
}

/* Callback для hot-reload (устанавливается worker-demo.js). */
let hotReloadCb = null;
function setHotReloadCallback(cb) { hotReloadCb = cb; }

function triggerHotReload() {
  if (hotReloadCb) {
    try { hotReloadCb(); } catch (_e) { /* не критично */ }
  }
}

function usage() {
  console.log(`
tarnet-models v2.31.8 — управление моделями после установки (worker.json)

Команды:
  --list                  показать модели из worker.json
  --set-models id1,id2    заменить модели списком id (очистка + добавление)
  --add-model <id>        добавить модель (в конец; если есть — переместить в конец)
  --remove-model <id>     удалить модель из списка
  --use-model <id>        «использовать» модель: переместить в конец (основная)
  --stop-all              остановить все запущенные ollama модели на ПК
  --status                показать статус моделей и Ollama
  --reload                перечитать worker.json и переобъявить модели (hot reload)

id моделей — теги Ollama в формате: ^[A-Za-z0-9._:\\/-]{1,120}$
  (например "gpt-oss:20b" или "qwen2.5-coder:1.5b")

Пример:
  node worker-config.js --set-models "gpt-oss:20b,qwen2.5-coder:1.5b"
  node worker-config.js --add-model llama2:13b
  node worker-config.js --use-model qwen2.5-coder:1.5b
`);
}

function main(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  if (!cmd || cmd === '--help' || cmd === '-h') {
    usage();
    return cmd ? 0 : 1;
  }
  const file = workerConfigPath();
  try {
    switch (cmd) {
      case '--list': {
        let cfg = {};
        try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_e) {}
        const models = cfg.models || [];
        if (!models.length) {
          console.log('worker.json: models not set or empty');
          return 0;
        }
        models.forEach((m) => {
          console.log(`  ${m.id} (enabled=${m.enabled !== false}, priority=${m.priority})`);
        });
        return 0;
      }
      case '--set-models': {
        if (!argv[1]) { console.error('usage: worker-config.js --set-models id1,id2,...'); return 2; }
        const next = setModels(parseModelIds(argv[1]), file);
        console.log(`worker.json: models=${next.models.map((m) => `${m.id}(${m.priority})`).join(',')} -> ${file}`);
        triggerHotReload();
        return 0;
      }
      case '--add-model': {
        if (!argv[1]) { console.error('usage: worker-config.js --add-model <model_id>'); return 2; }
        const next = addModel(argv[1], file);
        console.log(`worker.json: added ${argv[1]} -> ${file}`);
        console.log(`models: ${next.models.map((m) => `${m.id}(${m.priority})`).join(', ')}`);
        triggerHotReload();
        return 0;
      }
      case '--remove-model': {
        if (!argv[1]) { console.error('usage: worker-config.js --remove-model <model_id>'); return 2; }
        const next = removeModel(argv[1], file);
        console.log(`worker.json: removed ${argv[1]} -> ${file}`);
        console.log(`remaining: ${next.models.map((m) => `${m.id}(${m.priority})`).join(', ')}`);
        triggerHotReload();
        return 0;
      }
      case '--use-model': {
        if (!argv[1]) { console.error('usage: worker-config.js --use-model <model_id>'); return 2; }
        const next = useModel(argv[1], file);
        console.log(`worker.json: used ${argv[1]} (priority=${next.models.length}) -> ${file}`);
        triggerHotReload();
        return 0;
      }
      case '--stop-all': {
        try {
          const { execSync } = require('child_process');
          execSync('ollama stop', { stdio: 'pipe' });
          console.log('all ollama models stopped');
        } catch (e) {
          // ollama may not be installed or no models running - that's ok
          console.log('ollama stop: no running models or ollama not available (ok)');
        }
        triggerHotReload();
        return 0;
      }
      case '--status': {
        const cfg = readConfig(file);
        const models = cfg.models || [];
        console.log('worker.json:');
        models.forEach((m) => {
          console.log(`  ${m.id} (enabled=${m.enabled !== false}, priority=${m.priority})`);
        });
        if (!models.length) console.log('  (none)');
        console.log(`\nEnabled configured models: ${enabledConfiguredModels(cfg).join(', ') || '(none)'}`);
        try {
          const { execSync } = require('child_process');
          console.log('\nOllama models:');
          console.log(execSync('ollama list', { encoding: 'utf8', stdio: 'pipe' }));
        } catch (e) {
          console.log('\nOllama not available or not running');
        }
        const maxLoaded = process.env.OLLAMA_MAX_LOADED_MODELS;
        console.log(`\nOLLAMA_MAX_LOADED_MODELS: ${maxLoaded || '(not set)'}`);
        return 0;
      }
      case '--reload': {
        triggerHotReload();
        console.log('hot reload triggered (callback will re-read worker.json and re-announce models)');
        return 0;
      }
      default:
        usage();
        return 1;
    }
  } catch (e) {
    console.error(`worker-config: ${e.message}`);
    return 2;
  }
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  MODEL_RE,
  workerConfigPath,
  parseModelIds,
  mergeModels,
  setModels,
  addModel,
  removeModel,
  useModel,
  enabledConfiguredModels,
  readConfig,
  setHotReloadCallback,
  triggerHotReload,
  main,
};
