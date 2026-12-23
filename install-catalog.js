'use strict';
/* Каталог моделей для установщика (2.31.8).
 *
 * Зачем отдельный модуль: одни и те же рекомендации нужны установщику
 * (текстовый список) и приёмке (JSON), а правила «какое железо — какие
 * модели» должны жить в одном месте, чтобы не разойтись.
 *
 * Проверенные имена и размеры взяты с ollama.com/library 18.12.2026:
 *   qwen3.8:27b 18-19GB · gpt-oss:20b 14GB · gemma4:12b 7.7-8.0GB ·
 *   qwen3.5:9b 6.6-7.6GB · qwen3.5:4b 3.3-4.0GB ·
 *   qwen2.5-coder:1.5b 986MB · qwen2.5-coder:0.5b 398MB.
 *
 * ollamadb.dev требует API-ключ (401 без него), поэтому живой поиск идёт
 * по ollama.com/library; курированный список работает и без сети. */

const CURATED_MODELS = [
  {
    id: 'qwen3.8:27b', family: 'qwen3.8', sizeGb: 19, sizeLabel: '18-19GB',
    contextWindow: 262144, contextLabel: '256K', minRamGb: 24,
    tags: ['reasoning', 'vision', 'tools'], note: 'флагман для GPU 24+ ГБ',
  },
  {
    id: 'gpt-oss:20b', family: 'gpt-oss', sizeGb: 14, sizeLabel: '14GB',
    contextWindow: 131072, contextLabel: '128K', minRamGb: 16,
    tags: ['reasoning', 'agentic', 'tools'], note: 'работает и на CPU при 16+ ГБ RAM',
  },
  {
    id: 'gemma4:12b', family: 'gemma4', sizeGb: 8, sizeLabel: '7.7-8.0GB',
    contextWindow: 262144, contextLabel: '256K', minRamGb: 12,
    tags: ['general', 'vision'], note: 'для GPU 12-16 ГБ',
  },
  {
    id: 'qwen3.5:9b', family: 'qwen3.5', sizeGb: 7.6, sizeLabel: '6.6-7.6GB',
    contextWindow: 262144, contextLabel: '256K', minRamGb: 8,
    tags: ['general', 'vision'], note: 'для GPU 12-16 ГБ',
  },
  {
    id: 'qwen3.5:4b', family: 'qwen3.5', sizeGb: 4, sizeLabel: '3.3-4.0GB',
    contextWindow: 262144, contextLabel: '256K', minRamGb: 4,
    tags: ['general', 'vision'], note: '',
  },
  {
    id: 'qwen2.5-coder:1.5b', family: 'qwen2.5-coder', sizeGb: 0.986, sizeLabel: '986MB',
    contextWindow: 32768, contextLabel: '32K', minRamGb: 1,
    tags: ['code'], note: 'лёгкая и быстрая',
  },
  {
    id: 'qwen2.5-coder:0.5b', family: 'qwen2.5-coder', sizeGb: 0.398, sizeLabel: '398MB',
    contextWindow: 32768, contextLabel: '32K', minRamGb: 0.5,
    tags: ['code'], note: 'для машин с RAM меньше 8 ГБ',
  },
];

function normalizeGpu(v) {
  const s = String(v || '').toLowerCase();
  if (s === 'nvidia' || s === 'cuda') return 'nvidia';
  if (s === 'amd' || s === 'rocm') return 'amd';
  if (s === 'gpu') return 'gpu';
  return 'none';
}

/* Лестница из директивы пилота: один порядок для установщика и тестов. */
function recommendModels(hw = {}) {
  const gpu = normalizeGpu(hw.gpu) !== 'none';
  const vram = Number(hw.vramGb) || 0;
  const ram = Number(hw.ramGb) || 0;
  if (gpu && vram >= 24) return ['qwen3.8:27b', 'gpt-oss:20b'];
  if (gpu && vram >= 12) return ['gemma4:12b', 'qwen3.5:9b'];
  if (ram >= 16) return ['gpt-oss:20b', 'qwen2.5-coder:1.5b'];
  if (ram >= 8) return ['qwen2.5-coder:1.5b'];
  return ['qwen2.5-coder:0.5b'];
}

function capacityGb(hw = {}) {
  const ram = Number(hw.ramGb) || 0;
  const vram = Number(hw.vramGb) || 0;
  const gpu = normalizeGpu(hw.gpu) !== 'none';
  return gpu && vram > 0 ? Math.max(ram, vram) : ram;
}

function withFit(m, hw) {
  const cap = capacityGb(hw);
  const known = typeof m.minRamGb === 'number' && cap > 0;
  const fits = known ? m.minRamGb <= cap : null;
  return {
    ...m,
    fits,
    warning: fits === false
      ? `может не влезть в ${cap} ГБ памяти — модель будет тормозить или не запустится`
      : null,
  };
}

function matchesQuery(m, q) {
  if (!q) return true;
  const needle = String(q).toLowerCase();
  const hay = [m.id, m.family, ...(m.tags || []), m.note || ''].join(' ').toLowerCase();
  return hay.includes(needle);
}

/* Курированный каталог + рекомендации впереди. q фильтрует по имени,
 * семейству и категории (code/reasoning/vision/tools). */
function buildCatalogList(hw = {}, q = '', liveModels = []) {
  const rec = recommendModels(hw);
  const byId = new Map();
  for (const m of CURATED_MODELS) byId.set(m.id, m);
  for (const name of liveModels) {
    if (!name || byId.has(name)) continue;
    byId.set(name, {
      id: name, family: String(name).split(':')[0], sizeGb: null, sizeLabel: 'размер не проверен',
      contextWindow: null, contextLabel: '?', minRamGb: null, tags: [], note: 'найдено в ollama.com/library',
    });
  }
  const all = [...byId.values()].map((m) => {
    const withRec = withFit(m, hw);
    return { ...withRec, recommended: rec.indexOf(m.id) >= 0 };
  });
  const filtered = all.filter((m) => matchesQuery(m, q));
  const order = (m) => {
    const i = rec.indexOf(m.id);
    return i >= 0 ? i : 100 + (CURATED_MODELS.findIndex((x) => x.id === m.id) >= 0
      ? CURATED_MODELS.findIndex((x) => x.id === m.id)
      : 200);
  };
  filtered.sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id));
  return { recommended: rec, models: filtered };
}

/* Текст для batch/sh: N|id|size|context|flag|rec.
 * Без JSON-парсера в установщике.
 * flag: OK — влезает, HEAVY — может не влезть, ? — размер неизвестен.
 * rec: `*` — рекомендованная для этого железа, пусто — остальные.
 * Строки идут в порядке списка: рекомендованные первыми, поэтому
 * «Enter = выбор по умолчанию» = строка 1. */
function renderModelListText(models) {
  return models.map((m, i) => {
    const flag = m.fits === false ? 'HEAVY' : (m.fits === null ? '?' : 'OK');
    const rec = m.recommended ? '*' : '';
    return `${i + 1}|${m.id}|${m.sizeLabel}|${m.contextLabel}|${flag}|${rec}`;
  }).join('\n') + '\n';
}

/* Разбор выдачи ollama.com/search?q=…: нужны только имена моделей. */
function parseOllamaSearchHtml(html) {
  const out = [];
  const seen = new Set();
  const re = /href="\/library\/([A-Za-z0-9._-]+)"/g;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push(m[1]);
    if (out.length >= 20) break;
  }
  return out;
}

const _searchCache = new Map();
async function searchOllamaLibrary(q, fetchImpl = global.fetch) {
  const key = String(q || '').trim().toLowerCase();
  if (!key || typeof fetchImpl !== 'function') return [];
  const hit = _searchCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.models;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2000);
  try {
    const r = await fetchImpl(`https://ollama.com/search?q=${encodeURIComponent(key)}`, { signal: ctrl.signal });
    if (!r.ok) return [];
    const models = parseOllamaSearchHtml(await r.text());
    _searchCache.set(key, { at: Date.now(), models });
    return models;
  } catch (_e) {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/* Полный ответ установщику: рекомендации, список и источник поиска. */
async function installCatalog({ ramGb, gpu, vramGb, q, live = true, fetchImpl } = {}) {
  const hw = { ramGb: Number(ramGb) || 0, gpu: normalizeGpu(gpu), vramGb: Number(vramGb) || 0 };
  const query = String(q || '').trim().slice(0, 40);
  let liveModels = [];
  if (query.length >= 2 && live !== false) liveModels = await searchOllamaLibrary(query, fetchImpl);
  const list = buildCatalogList(hw, query, liveModels);
  const models = list.models.map((m) => ({
    id: m.id, family: m.family, sizeGb: m.sizeGb, sizeLabel: m.sizeLabel,
    contextWindow: m.contextWindow, contextLabel: m.contextLabel, minRamGb: m.minRamGb,
    tags: m.tags, note: m.note, fits: m.fits, warning: m.warning,
    recommended: list.recommended.indexOf(m.id) >= 0,
  }));
  const recommendation = list.models.filter((m) => list.recommended.indexOf(m.id) >= 0);
  return {
    hardware: hw,
    recommended: recommendation,
    models,
    source: liveModels.length ? 'ollama.com/library' : 'curated+ollama.com/library',
    queried: query || null,
  };
}

module.exports = {
  CURATED_MODELS, normalizeGpu, recommendModels, capacityGb,
  buildCatalogList, renderModelListText, parseOllamaSearchHtml,
  searchOllamaLibrary, installCatalog,
};
