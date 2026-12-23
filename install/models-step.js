#!/usr/bin/env node
'use strict';
/* models-step.js — шаг выбора модели в установщике (2.31.8).
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ СКРИПТ, А НЕ КУСОК .bat / .sh.
 * Шаг делает четыре разные вещи: считает железо (RAM, ядра, GPU/VRAM),
 * спрашивает каталог у сервера, показывает список и спрашивает выбор,
 * скачивает выбранные модели и пишет `worker.json`. В cmd это экранирование
 * кавычек и слияние с существующим JSON; в sh — свой диалект. Node у
 * установщика УЖЕ есть (шаг 1/4), поэтому оба установщика зовут один и тот
 * же файл: одно поведение на Windows и macOS/Linux, один список моделей.
 *
 * ТЕКСТ ТОЛЬКО АНГЛИЙСКИЙ (ASCII). Windows CMD читает консоль в OEM/CP866,
 * кириллица из UTF-8 превращается в кракозябры — та же причина, по которой
 * install.bat.tpl обязан быть чистым ASCII. Русский текст здесь — такой же
 * баг, как в .bat.
 *
 * Правила «какое железо — какие модели» НЕ дублируются: локальная копия
 * `install-catalog.js` скачивается рядом, модуль — тот же, что у сервера.
 * Если сервер недоступен, каталог строится локально из курированного
 * списка (сеть не нужна); поиск по каталогу ollama.com работает только
 * через серверный `/install/catalog?q=…`.
 *
 * Запуск (установщик):
 *   node models-step.js --api https://tarnet.online --ollama /path/ollama \
 *        --default gpt-oss:20b --emit-dir <dir>
 *
 * Для тестов без живья:
 *   --ram-gb N --gpu nvidia --vram-gb N --yes --no-pull --home DIR
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const readline = require('readline');

function arg(name, def = null) {
  const i = process.argv.indexOf(name);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return (v === undefined || v.startsWith('--')) ? true : v;
}

function hasFlag(name) { return process.argv.includes(name); }

function localCatalog() {
  /* В установленной папке `install-catalog.js` лежит рядом (установщик его
   * скачивает), в репозитории — на уровень выше, в корне backend-api. */
  for (const p of [path.join(__dirname, 'install-catalog.js'), path.join(__dirname, '..', 'install-catalog.js')]) {
    try { return require(p); } catch (_e) { /* нет рядом — пробуем следующий */ }
  }
  return null;
}

/* ---------- 1. Железо ---------- */

function parseVramMbFromCsv(stdout) {
  let max = 0;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = line.match(/(\d+)/);
    if (m) {
      const mb = Number(m[1]);
      if (Number.isFinite(mb) && mb > max) max = mb;
    }
  }
  return max;
}

function parseRocmVramBytes(stdout) {
  let max = 0;
  const re = /VRAM Total Memory[^:]*:\s*(\d+)/gi;
  let m;
  while ((m = re.exec(String(stdout || ''))) !== null) {
    const b = Number(m[1]);
    if (Number.isFinite(b) && b > max) max = b;
  }
  return max;
}

function run(cmd, args) {
  try {
    return spawnSync(cmd, args, { encoding: 'utf8', timeout: 6000, windowsHide: true });
  } catch (_e) { return { error: _e, status: null }; }
}

/* GPU: nvidia-smi отвечает (драйвер жив) → gpu=nvidia и VRAM из его же
 * вывода. Нет nvidia — пробуем rocm-smi (AMD). Нет ни одного — none.
 * «Бинарь есть, карта не работает» даёт error/пустой вывод — не считаем. */
function detectHardware(overrides = {}) {
  const cpus = (os.cpus() || []).length;
  let ramGb = Math.round((os.totalmem() || 0) / (1024 ** 3));
  let gpu = 'none';
  let vramGb = 0;

  const nv = run('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits']);
  if (!nv.error && nv.status === 0 && String(nv.stdout || '').trim()) {
    gpu = 'nvidia';
    const mb = parseVramMbFromCsv(nv.stdout);
    if (mb > 0) vramGb = Math.max(1, Math.round(mb / 1024));
  } else {
    const nvL = run('nvidia-smi', ['-L']);
    if (!nvL.error && nvL.status === 0 && /GPU\s+\d+/i.test(String(nvL.stdout || ''))) {
      gpu = 'nvidia';
    } else {
      const ro = run('rocm-smi', ['--showmeminfo', 'vram']);
      if (!ro.error && ro.status === 0 && String(ro.stdout || '').trim()) {
        const bytes = parseRocmVramBytes(ro.stdout);
        if (bytes > 0 || /GPU/i.test(String(ro.stdout))) {
          gpu = 'amd';
          if (bytes > 0) vramGb = Math.max(1, Math.round(bytes / (1024 ** 3)));
        }
      }
    }
  }

  if (overrides.ramGb) ramGb = Number(overrides.ramGb);
  if (overrides.gpu) gpu = String(overrides.gpu);
  if (overrides.vramGb !== undefined && overrides.vramGb !== null) vramGb = Number(overrides.vramGb);
  return { ramGb, cpuCores: cpus, gpu, vramGb };
}

/* ---------- 2. Каталог ---------- */

function localCatalogList(hw, q = '') {
  const ic = localCatalog();
  if (!ic) return { recommended: [], models: [] };
  const list = ic.buildCatalogList({ ...hw, gpu: hw.gpu }, q, []);
  return {
    recommended: list.recommended,
    models: list.models.map((m) => ({
      id: m.id, family: m.family, sizeGb: m.sizeGb, sizeLabel: m.sizeLabel,
      contextLabel: m.contextLabel, tags: m.tags, note: m.note,
      fits: m.fits, warning: m.warning, recommended: m.recommended,
    })),
  };
}

async function fetchCatalog({ api, hw, q = '', timeoutMs = 6000 }) {
  const base = String(api || '').replace(/\/+$/, '');
  if (!base) return localCatalogList(hw, q);
  const qs = `ramGb=${encodeURIComponent(hw.ramGb)}&gpu=${encodeURIComponent(hw.gpu)}&vramGb=${encodeURIComponent(hw.vramGb)}`
    + (q ? `&q=${encodeURIComponent(q)}` : '');
  try {
    const r = await fetch(`${base}/install/catalog?${qs}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return localCatalogList(hw, q);
    const j = await r.json();
    if (!j || !Array.isArray(j.models)) return localCatalogList(hw, q);
    return j;
  } catch (_e) {
    return localCatalogList(hw, q);
  }
}

/* ---------- 3. Список и выбор ---------- */

function modelLine(m, i) {
  const mark = m.recommended ? '*' : ' ';
  const fit = m.fits === false ? ' [HEAVY]' : (m.fits === null ? ' [?]' : '');
  const tags = (m.tags || []).join('/');
  /* Подпись предупреждения — по-английски и ASCII: текст печатает CMD в
   * OEM/CP866, кириллица из каталога (серверного) превратилась бы в
   * кракозябры. Предупреждение всё равно должно быть, а не исчезать. */
  const warn = m.fits === false ? '  -- may not fit in available memory; may be slow or fail to start' : '';
  return `  [${i + 1}] ${mark} ${m.id}  ${m.sizeLabel || ''}  ${m.contextLabel || ''}  ${tags}${fit}${warn}`;
}

function renderCatalogText(catalog, hw) {
  const lines = [];
  lines.push(`Hardware: RAM ${hw.ramGb} GB, CPU ${hw.cpuCores} cores, GPU ${hw.gpu}${hw.vramGb ? ' ' + hw.vramGb + ' GB' : ''}`);
  if (Array.isArray(catalog.recommended) && catalog.recommended.length) {
    lines.push('Recommended: ( ' + catalog.recommended.join(', ') + ' )');
  }
  lines.push('Models (* = recommended for this PC, [HEAVY] = may not fit, [?] = size unknown):');
  catalog.models.forEach((m, i) => lines.push(modelLine(m, i)));
  return lines.join('\n');
}

/* Разбор ответа человека: номера через запятую и/или id моделей.
 * Пустой ответ → рекомендация №1. Мусор игнорируется; если после разбора
 * ничего не осталось — снова рекомендация №1 (молча падать нельзя, но и
 * ставить «ничего» тоже: установка должна продолжиться). */
function parseSelection(raw, models, recommended = []) {
  const list = Array.isArray(models) ? models : [];
  const rec = Array.isArray(recommended) ? recommended : [];
  const defaultPick = () => {
    const first = rec.find((id) => list.some((m) => m.id === id));
    if (first) return [first];
    return list.length ? [list[0].id] : [];
  };
  const text = String(raw || '').trim();
  if (!text) return defaultPick();
  const out = [];
  const seen = new Set();
  for (const partRaw of text.split(/[,\s]+/)) {
    const part = partRaw.trim();
    if (!part) continue;
    let id = null;
    if (/^\d+$/.test(part)) {
      const n = Number(part);
      if (n >= 1 && n <= list.length) id = list[n - 1].id;
    } else {
      const hit = list.find((m) => m.id === part);
      if (hit) id = hit.id;
    }
    if (id && !seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out.length ? out : defaultPick();
}

function familiesOf(ids) {
  const out = [];
  const seen = new Set();
  for (const id of ids) {
    const fam = String(id || '').split(':')[0].trim();
    if (!fam || seen.has(fam)) continue;
    seen.add(fam);
    out.push(fam);
  }
  return out;
}

/* ---------- 4. Ollama ---------- */

function ollamaList(ollama) {
  const r = run(ollama, ['list']);
  if (r.error || r.status !== 0) return [];
  return parseOllamaList(r.stdout);
}

function parseOllamaList(stdout) {
  const out = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || /^NAME\s+/i.test(t)) continue;
    const name = t.split(/\s+/)[0];
    if (name && /^[A-Za-z0-9._:\/-]+$/.test(name)) out.push(name);
  }
  return out;
}

function isInstalled(id, installed) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[:\-_.]/g, '').replace(/latest$/, '');
  const want = norm(id);
  return installed.some((n) => norm(n) === want);
}

function pullModel(ollama, id) {
  process.stdout.write(`\nPulling ${id} ...\n`);
  const r = spawnSync(ollama, ['pull', id], { stdio: 'inherit', windowsHide: true });
  return !r.error && r.status === 0;
}

/* ---------- 5. Запись worker.json ---------- */

function writeModels(ids, wcPath) {
  const wc = require(wcPath);
  return wc.setModels(ids);
}

function emitSelection(dir, primary, families) {
  if (!dir) return null;
  fs.mkdirSync(dir, { recursive: true });
  const modelFile = path.join(dir, 'selected-model.txt');
  const famFile = path.join(dir, 'selected-families.txt');
  fs.writeFileSync(modelFile, `${primary}\n`);
  fs.writeFileSync(famFile, `${families.join(',')}\n`);
  return { modelFile, famFile };
}

async function ask(rl, question) {
  if (!rl) return '';
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try { rl.question(question, (a) => finish(String(a || ''))); } catch (_e) { finish(''); }
  });
}

async function main() {
  const api = arg('--api', '');
  const ollama = arg('--ollama', 'ollama');
  const defModel = arg('--default', '');
  const emitDir = arg('--emit-dir', '');
  const yes = hasFlag('--yes');
  const noPull = hasFlag('--no-pull');
  const interactive = !yes && process.stdin.isTTY;

  const hw = detectHardware({
    ramGb: arg('--ram-gb', null),
    gpu: arg('--gpu', null),
    vramGb: arg('--vram-gb', null),
  });

  console.log('');
  console.log('============================================');
  console.log('  Step 3/4: choose model(s)');
  console.log('============================================');
  console.log(`Hardware: RAM ${hw.ramGb} GB, CPU ${hw.cpuCores} cores, GPU ${hw.gpu}${hw.vramGb ? ' ' + hw.vramGb + ' GB' : ''}`);

  let catalog = await fetchCatalog({ api, hw, q: '' });
  let rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
  try {
    if (interactive) {
      const qRaw = await ask(rl, 'Search catalog by name/tag (Enter = show all): ');
      const q = String(qRaw || '').trim();
      if (q) catalog = await fetchCatalog({ api, hw, q });
    }

    if (!catalog.models || !catalog.models.length) {
      console.error('Catalog is empty -- cannot select a model.');
      return 1;
    }
    if (catalog.source) console.log(`Catalog source: ${catalog.source}`);
    console.log(renderCatalogText(catalog, hw));

    let raw = '';
    if (interactive) {
      raw = await ask(rl, '\nSelect models by numbers or ids, comma separated [Enter = recommended #1]: ');
    }
    const chosen = parseSelection(raw, catalog.models, catalog.recommended);

    /* Если пользователь не трогал выбор и передана модель по умолчанию,
     * она главнее: это тот же путь, что был у установщика до 2.31.8. */
    if (!String(raw || '').trim() && defModel) {
      if (catalog.models.some((m) => m.id === defModel)) {
        chosen.length = 0;
        chosen.push(defModel);
      }
    }
    if (!chosen.length && defModel) chosen.push(defModel);

    console.log(`\nSelected: ${chosen.join(', ')}`);

    /* Уже установленные не качаем повторно. */
    let installed = ollamaList(ollama);
    for (const id of chosen) {
      if (isInstalled(id, installed)) continue;
      if (noPull) continue;
      pullModel(ollama, id);
      installed = ollamaList(ollama);
    }
    if (!noPull) installed = ollamaList(ollama);

    /* В worker.json пишем ТОЛЬКО реально установленные: объявлять модель,
     * которой нет в `ollama list`, нельзя — задача уедет на ПК и упадёт. */
    const present = noPull ? chosen.slice() : chosen.filter((id) => isInstalled(id, installed));
    const missing = chosen.filter((id) => !present.includes(id));
    if (missing.length) console.log(`WARNING: not installed, not declared: ${missing.join(', ')}`);
    if (!present.length) {
      console.error('No selected model is installed in Ollama.');
      return 1;
    }

    const wcPath = path.join(__dirname, 'worker-config.js');
    const written = writeModels(present, wcPath);
    const primary = (written.models[0] && written.models[0].id) || present[0];
    const families = familiesOf(written.models.map((m) => m.id));

    const wcFile = readWorkerConfigPath(wcPath);
    console.log(`worker.json: ${written.models.map((m) => `${m.id}(p${m.priority})`).join(', ')}`);
    if (wcFile) console.log(`Saved: ${wcFile}`);

    const emitted = emitSelection(emitDir, primary, families);
    if (emitted) console.log(`Primary model: ${primary}`);
    return 0;
  } finally {
    if (rl) rl.close();
  }
}

function readWorkerConfigPath(wcPath) {
  try { return require(wcPath).workerConfigPath(); } catch (_e) { return null; }
}

module.exports = {
  detectHardware, parseVramMbFromCsv, parseRocmVramBytes, parseOllamaList,
  parseSelection, familiesOf, isInstalled, renderCatalogText, localCatalogList,
  fetchCatalog, modelLine, main,
};

if (require.main === module) {
  main().then((rc) => process.exit(rc || 0)).catch((e) => {
    console.error(`models-step: ${e && e.message ? e.message : e}`);
    process.exit(1);
  });
}
