'use strict';
/* test-swarm-local.js — ЭТАП 0: даёт ли Critique прирост на ЛОКАЛЬНОЙ модели,
 * а не на облачной.
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ СТЕНД, ЕСЛИ ЕСТЬ swarm-validate/critique.
 * `scripts/swarm-validate.js`, `swarm-critique.js`, `swarm-critic-solo.js` меряют
 * рой через OpenRouter — то есть на ОБЛАЧНЫХ моделях. Их собственный вердикт:
 * NO-MOAT, прирост дала сильная облачная модель в конвейере, а не рой. Но это
 * про облако. `swarm-validate.js` прямым текстом пишет: «числа этого прогона на
 * локальный рой НЕ переносятся: у Ollama другой квант и другой промпт-шаблон»,
 * и оставляет открытым прогон `--base ollama`. Вот этот файл и есть тот прогон.
 *
 * ЧТО ЗДЕСЬ МЕРЯЕТСЯ (Этап 0 директивы владельца).
 *   Одна локальная модель (`qwen2.5-coder:1.5b` через Ollama) получает задачу
 *   N=5 раз при разной температуре. Затем ТА ЖЕ модель получает задачу + один
 *   из ответов с промптом «найди ошибки и исправь». Сравниваются три числа:
 *     • single      — один ответ (первая выборка);
 *     • best-of-N   — лучший из 5 по длине/полноте (правило директивы);
 *     • critique    — ответ ПОСЛЕ критики.
 *
 * КОНТРОЛЬ, БЕЗ КОТОРОГО ЧИСЛО НЕ ЗНАЧИТ НИЧЕГО (правило скилла
 * swarm-quality-measurement, `references/critique-stage.md`):
 * «критика — моат, только если pipeline > critic-alone». На одной модели
 * «critique» может оказаться просто ещё одним сэмплом. Поэтому есть четвёртая
 * ветка: critic-alone — та же модель, тот же промпт критика, но БЕЗ чужого
 * ответа. Если critique ≈ critic-alone, «критика» не добавила проверки, а
 * просто пересеяла — и это надо сказать вслух, а не спрятать.
 *
 * ЧЕСТНО О ПРОКСИ. Директива называет «мой ПК». Прогон идёт на Ollama хоста,
 * указанного в OLLAMA_URL. Хост печатается в отчёте; это НЕ машина владельца,
 * это CPU-only Ollama на VPS. Локальность здесь — «модель на устройстве, а не
 * облачный API», и это ровно та граница, что у моата. Квант/шаблон Ollama —
 * те же, что у продового воркера (`TARNET_MODEL=qwen2.5-coder:0.5b` в systemd),
 * только модель крупнее.
 *
 * ЧЕГО ЭТО НЕ ДОКАЗЫВАЕТ. Что результат переносится на другую машину с тем же
 * именем модели: Ollama на другом железе/кванте может вести себя иначе. Это
 * названо пределом прогона, а не спрятано.
 *
 * Использование:
 *   node test-swarm-local.js --test            # самопроверка оракулов (без сети)
 *   node test-swarm-local.js                   # прогон N=5 + критика
 *   OLLAMA_URL=http://127.0.0.1:11434 node test-swarm-local.js --n 5 --limit 1
 *   node test-swarm-local.js --model qwen2.5-coder:1.5b --out /tmp/swarm-local.json
 */
const fs = require('fs');
const vm = require('vm');
const { execFileSync } = require('child_process');

const argv = process.argv.slice(2);
const argOf = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const has = (n) => argv.includes(n);

const OLLAMA = String(process.env.OLLAMA_URL || argOf('--ollama', 'http://127.0.0.1:11434')).replace(/\/$/, '');
const MODEL = argOf('--model', 'qwen2.5-coder:1.5b');
const N = Number(argOf('--n', '5')) || 5;
/* Температуры директивы. N=5, а температур три — циклим их, чтобы 5 выборок
 * покрывали весь диапазон, а не три подряд с повтором первой. */
const TEMPS = String(argOf('--temps', '0.7,0.9,1.0')).split(',').map((s) => Number(s.trim())).filter((x) => Number.isFinite(x));
const OUT = argOf('--out', '/tmp/swarm-local.json');
const LIMIT = Number(argOf('--limit', '0')) || 0;
const TIMEOUT_MS = Number(argOf('--timeout', '180000'));
const MAX_TOKENS = Number(argOf('--max-tokens', '512'));
const PY = String(process.env.PYTHON || 'python3');

/* ------------------------------------------------------------------ */
/* Задачи. Оракул — ЗАПУСК кода, а не чтение.                          */
/* ------------------------------------------------------------------ */
/* Почему код, а не проза: директивa даёт пример «функция сортировки массива».
 * На коде оракул честный и не зависит от оценщика — функция либо проходит
 * кейсы, либо нет. Это снимает главный риск «роя»: подсуживание по форме.
 *
 * Почему Python: директива просит Python, а модель — qwen2.5-CODER, её родной
 * язык. Если бы код был JS, прогон мерил бы не модель, а её переключение языка. */
const TASKS = [
  {
    id: 'py-sort',
    prompt: 'Напиши функцию на Python `def sort_array(a)`, которая возвращает новый список с числами по возрастанию. Ответь ТОЛЬКО блоком кода, без пояснений.',
    cases: [[[[3, 1, 2]], [1, 2, 3]], [[[5, -1, 0]], [-1, 0, 5]], [[[]], []]],
    fn: 'sort_array',
  },
  {
    id: 'py-max',
    prompt: 'Напиши функцию на Python `def max_of(a)`, которая возвращает наибольший элемент непустого списка. Ответь ТОЛЬКО блоком кода, без пояснений.',
    cases: [[[[3, 9, 2]], 9], [[[-5, -1, -3]], -1], [[[7]], 7]],
    fn: 'max_of',
  },
  {
    id: 'py-reverse',
    prompt: 'Напиши функцию на Python `def reverse_str(s)`, которая возвращает строку s задом наперёд. Ответь ТОЛЬКО блоком кода, без пояснений.',
    cases: [[['abc'], 'cba'], [[''], ''], [['tar'], 'rat']],
    fn: 'reverse_str',
  },
  {
    id: 'py-vowels',
    prompt: 'Напиши функцию на Python `def count_vowels(s)`, которая считает гласные a, e, i, o, u без учёта регистра. Ответь ТОЛЬКО блоком кода, без пояснений.',
    cases: [[['hello'], 2], [['xyz'], 0], [['AEIOU'], 5]],
    fn: 'count_vowels',
  },
  {
    id: 'py-palindrome',
    prompt: 'Напиши функцию на Python `def is_palindrome(s)`, которая возвращает True, если строка читается одинаково в обе стороны. Ответь ТОЛЬКО блоком кода, без пояснений.',
    cases: [[['aba'], true], [['abc'], false], [[''], true]],
    fn: 'is_palindrome',
  },
];

/* ------------------------------------------------------------------ */
/* Оракул: Vm для JS не годится — код на Python. Запускаем в подпроцессе   */
/* python3 с таймаутом. Не `eval` и не `exec` в нашем процессе: чужой код  */
/* получает отдельный процесс, а не наши права.                           */
/* ------------------------------------------------------------------ */
function extractCode(text) {
  const t = String(text || '');
  /* Первый ```python … ``` либо ``` … ```. Заборы внутри строки нам не
   * мешают: код и так внутри забора. */
  const fence = t.match(/```(?:python|py)?\s*\n?([\s\S]*?)```/i);
  if (fence) return fence[1];
  return t;
}

/* Прогон одного кейса в python3. Возврат — строка JSON из stdout или null.
 * Код обёрнут в try/except, чтобы NameError/ошибки не валили процесс, а
 * вернули {"ok": false}. Сравнение значений — через json.dumps, чтобы
 * списки/строки/булевы сравнивались по значению, а не по repr. */
function runPythonCase(code, fn, argsStr, wantJson) {
  const script = [
    'import json, sys',
    code,
    'def __t():',
    '    try:',
    `        got = ${fn}(*json.loads(${JSON.stringify(argsStr)}))`,
    '    except Exception as e:',
    '        return {"ok": False, "err": type(e).__name__ + ": " + str(e)[:120]}',
    '    return {"ok": True, "got": got}',
    'r = __t()',
    'if r.get("ok"):',
    '    try:',
    '        same = json.dumps(r["got"], sort_keys=True) == json.dumps(json.loads(sys.argv[1]), sort_keys=True)',
    '    except Exception as e:',
    '        same = False',
    '    r["same"] = bool(same)',
    'print(json.dumps(r))',
  ].join('\n');
  try {
    const out = execFileSync(PY, ['-c', script, wantJson], { timeout: 4000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const r = JSON.parse(out.trim().split('\n').pop());
    return r.ok && r.same === true;
  } catch {
    return false;
  }
}

/* grade(answer, task): true, если код ОПРЕДЕЛЯЕТ функцию и она проходит ВСЕ
 * кейсы. Это тот самый оракул «запуск, а не чтение». */
function gradeCode(answer, task) {
  const code = extractCode(answer);
  if (!code.trim()) return false;
  for (const [args, want] of task.cases) {
    if (!runPythonCase(code, task.fn, JSON.stringify(args), JSON.stringify(want))) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Ollama                                                             */
/* ------------------------------------------------------------------ */
async function ollamaGenerate(prompt, { temperature = 0, system = '' } = {}) {
  /* Транзиентные сетевые сбои (упал SSH-туннель к Ollama) не должны
   * выглядеть как провал модели: скилл прямо запрещает красить дырку в
   * покрытии тем же цветом, что и настоящий FAIL. Поэтому — 3 попытки с
   * бэкоффом; если все сетевые, помечаем transport:true и прогон
   * инвалидируется, а не штрафует модель. */
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const started = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(`${OLLAMA}/api/generate`, {
        method: 'POST',
        signal: ac.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: MODEL,
          prompt: system ? `${system}\n\n${prompt}` : prompt,
          stream: false,
          options: { temperature, num_predict: MAX_TOKENS, seed: undefined },
        }),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* ниже */ }
      const ms = Date.now() - started;
      if (!res.ok || !json) {
        return { ok: false, transport: false, error: (json && json.error) || text.slice(0, 200), content: '', ms, temperature };
      }
      return { ok: true, transport: false, content: json.response || '', ms, temperature, evalCount: json.eval_count || 0 };
    } catch (e) {
      lastErr = e;
      const ms = Date.now() - started;
      /* Таймаут — это ответ модели не пришёл за отведённое время, но сервер
       * жив (иначе был бы ECONNREFUSED). Считаем реальным провалом, без
       * ретрая: иначе один медленный ответ растянет прогон втрое. */
      if (e.name === 'AbortError') return { ok: false, transport: false, error: `timeout ${TIMEOUT_MS}ms`, content: '', ms, temperature };
      /* Сетевой сбой транспорта — ретраим. */
      if (attempt < 2) { await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); continue; }
      return { ok: false, transport: true, error: e.message, content: '', ms, temperature };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, transport: true, error: lastErr ? lastErr.message : 'unknown', content: '', ms: 0, temperature };
}

/* Промпт критика. Директива: «найди ошибки в этом коде». Задача + ответ.
 * Верни исправленный код целиком — чтобы оракул мог его запустить. */
function critiquePrompt(task, answer) {
  return `ЗАДАЧА:\n${task.prompt}\n\nВОТ КОД, КОТОРЫЙ ПРЕДЛОЖИЛИ:\n\`\`\`python\n${String(answer || '(пусто)').slice(0, 1500)}\n\`\`\`\n\n`
    + 'Найди в этом коде ошибки и приведи ИСПРАВЛЕННУЮ версию функции целиком. '
    + 'Ответь ТОЛЬКО блоком кода с функцией, без пояснений.';
}

/* ------------------------------------------------------------------ */
/* Правило выбора best-of-N (директива: длина/полнота)                 */
/* ------------------------------------------------------------------ */
/* Скилл предупреждает: на числах «длиннее» — неверное правило, и для кода
 * длина — слабый прокси. Поэтому best-of-N считается по полноте (наличие
 * функции + длина), НО результат всегда идёт рядом с oracle-best: если
 * длина выбирает плохо, это видно как разрыв best-of-N vs oracle. */
function completeness(answer, task) {
  const t = String(answer || '');
  if (!t.trim()) return -1;
  const hasFn = new RegExp(`def\\s+${task.fn}\\s*\\(`).test(t) ? 1 : 0;
  return hasFn * 100000 + t.length;
}

/* ------------------------------------------------------------------ */
/* Тест                                                               */
/* ------------------------------------------------------------------ */
let pass = 0; let fail = 0; let skip = 0;
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  ✅ ${name}`); }
  else { fail += 1; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function section(t) { console.log(`\n── ${t}`); }

/* Оракулы доказываются ДО сети (правило скилла, шаг 2): верный код проходит,
 * неверный — нет. Иначе первый прогон измерит дефект стенда. */
function selfTest() {
  section('Оракул: эталонный код проходит');
  const good = '```python\ndef sort_array(a):\n    return sorted(a)\n```';
  ok('sort_array: верный код → PASS', gradeCode(good, TASKS[0]) === true);
  ok('max_of: верный → PASS', gradeCode('def max_of(a):\n    return max(a)', TASKS[1]) === true);
  ok('reverse_str: верный → PASS', gradeCode('def reverse_str(s):\n    return s[::-1]', TASKS[2]) === true);
  ok('count_vowels: верный → PASS', gradeCode("def count_vowels(s):\n    return sum(c in 'aeiou' for c in s.lower())", TASKS[3]) === true);
  ok('is_palindrome: верный → PASS', gradeCode('def is_palindrome(s):\n    return s == s[::-1]', TASKS[4]) === true);

  section('Оракул: известный НЕВЕРНЫЙ код краснеет');
  ok('sort_array: сортировка по убыванию → FAIL', gradeCode('def sort_array(a):\n    return sorted(a, reverse=True)', TASKS[0]) === false);
  ok('sort_array: пустая строка → FAIL', gradeCode('', TASKS[0]) === false);
  ok('reverse_str: возвращает s как есть → FAIL', gradeCode('def reverse_str(s):\n    return s', TASKS[2]) === false);
  ok('count_vowels: считает все буквы → FAIL', gradeCode('def count_vowels(s):\n    return len(s)', TASKS[3]) === false);
  ok('max_of: возвращает min → FAIL', gradeCode('def max_of(a):\n    return min(a)', TASKS[1]) === false);

  section('Оракул: частичный провал кейса ловится');
  /* Функция верна на большинстве, но врёт на пустом списке — классический
   * «выглядит хорошо». Оракул обязан это поймать. */
  ok('sort_array: падает на [] → FAIL', gradeCode('def sort_array(a):\n    return sorted(a) if a else None', TASKS[0]) === false);

  section('Выбор best-of-N различает функцию и болтовню');
  ok('полный код > пустоты', completeness('def sort_array(a):\n    return sorted(a)', TASKS[0]) > completeness('', TASKS[0]));
  ok('код с функцией > текст без функции', completeness('def sort_array(a):\n    return sorted(a)', TASKS[0]) > completeness('вот как-то так', TASKS[0]));

  section('extractCode достаёт блок');
  ok('```python … ``` извлекается', extractCode('текст\n```python\nx=1\n```\nещё') === 'x=1\n');
  ok('сырой код без забора возвращается', extractCode('x=1') === 'x=1');

  console.log(`\nИтого: ${pass} ✅ ${fail} ❌ ${skip} ⏭️`);
  return fail === 0;
}

/* ------------------------------------------------------------------ */
/* Прогон                                                             */
/* ------------------------------------------------------------------ */
async function main() {
  /* Проверка доступности Ollama до долгого прогона: лучше внятная ошибка
   * сразу, чем 5 таймаутов подряд. */
  try {
    const t = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(15000) });
    const j = await t.json();
    const names = (j.models || []).map((m) => m.name);
    console.log(`Ollama: ${OLLAMA}`);
    console.log(`модель: ${MODEL}`);
    if (!names.some((n) => n === MODEL || n.startsWith(MODEL.split(':')[0]))) {
      console.error(`модели ${MODEL} нет на хосте. Есть: ${names.join(', ') || '(пусто)'}`);
      process.exit(3);
    }
  } catch (e) {
    console.error(`Ollama недоступна на ${OLLAMA}: ${e.message}`);
    process.exit(2);
  }

  const tasks = LIMIT > 0 ? TASKS.slice(0, LIMIT) : TASKS;
  const rows = [];
  let transportErrors = 0;

  for (const task of tasks) {
    console.log(`\n=== ${task.id} ===`);

    /* N выборок при разных температурах. */
    const samples = [];
    for (let i = 0; i < N; i += 1) {
      const temperature = TEMPS[i % TEMPS.length];
      const r = await ollamaGenerate(task.prompt, { temperature });
      if (r.transport) transportErrors += 1;
      const g = r.ok && r.content ? gradeCode(r.content, task) : false;
      samples.push({ i, temperature, ok: g, transport: !!r.transport, ms: r.ms, evalCount: r.evalCount, error: r.ok ? null : r.error, content: String(r.content || '') });
      console.log(`  sample ${i + 1} (T=${temperature}) → ${r.transport ? 'NET-ERR' : (g ? 'PASS' : 'FAIL')} ${r.ms}мс`);
    }

    const single = samples[0];
    /* best-of-N по правилу директивы (полнота/длина). */
    let bestIdx = 0;
    for (let i = 1; i < samples.length; i += 1) {
      if (completeness(samples[i].content, task) > completeness(samples[bestIdx].content, task)) bestIdx = i;
    }
    const best = samples[bestIdx];
    /* oracle-best: проходит ли ХОТЬ ОДНА выборка. Потолок выбора. */
    const oracleOk = samples.some((s) => s.ok);

    /* Critique: задача + ПЕРВЫЙ ответ → та же модель просит найти ошибки. */
    const crit = await ollamaGenerate(critiquePrompt(task, single.content), { temperature: 0.7 });
    if (crit.transport) transportErrors += 1;
    const critOk = crit.ok && crit.content ? gradeCode(crit.content, task) : false;

    /* Контроль critic-alone: тот же промпт критика, но БЕЗ чужого ответа —
     * только задача. Отвечает ли модель лучше «на пустом месте»? Если да,
     * прирост дала повторная генерация, а не критика как проверка. */
    const solo = await ollamaGenerate(task.prompt, { temperature: 0.7 });
    if (solo.transport) transportErrors += 1;
    const soloOk = solo.ok && solo.content ? gradeCode(solo.content, task) : false;

    rows.push({
      id: task.id,
      prompt: task.prompt,
      samples: samples.map((s) => ({ i: s.i, temperature: s.temperature, ok: s.ok, transport: s.transport, ms: s.ms, evalCount: s.evalCount, error: s.error, content: s.content.slice(0, 1500) })),
      single: { ok: single.ok, temperature: single.temperature, content: single.content.slice(0, 1500) },
      bestOfN: { idx: bestIdx, ok: best.ok, content: best.content.slice(0, 1500) },
      oracleBest: oracleOk,
      critique: { model: MODEL, temperature: 0.7, ok: critOk, transport: !!crit.transport, error: crit.ok ? null : crit.error, ms: crit.ms, content: String(crit.content || '').slice(0, 1500) },
      criticAlone: { ok: soloOk, transport: !!solo.transport, ms: solo.ms, content: String(solo.content || '').slice(0, 1500) },
    });
    const m = (b) => (b ? 'PASS' : 'FAIL');
    console.log(`  итог: single=${m(single.ok)} bestN=${m(best.ok)} oracle=${m(oracleOk)} critique=${m(critOk)} critic-alone=${m(soloOk)}`);
  }

  const n = rows.length;
  const sum = (f) => rows.reduce((a, r) => a + (f(r) ? 1 : 0), 0);
  const summary = {
    host: OLLAMA,
    model: MODEL,
    tasks: n,
    n: N,
    temperatures: TEMPS,
    singlePass: sum((r) => r.single.ok),
    bestOfNPass: sum((r) => r.bestOfN.ok),
    oraclePass: sum((r) => r.oracleBest),
    critiquePass: sum((r) => r.critique.ok),
    criticAlonePass: sum((r) => r.criticAlone.ok),
    /* Улучшение критики над одиночным ответом — главная метрика директивы. */
    critiqueImproveVsSinglePct: n ? Number((((sum((r) => r.critique.ok) - sum((r) => r.single.ok)) / n) * 100).toFixed(1)) : 0,
    critiqueImproveVsBestNPct: n ? Number((((sum((r) => r.critique.ok) - sum((r) => r.bestOfN.ok)) / n) * 100).toFixed(1)) : 0,
    /* Задачи, где ветка обошла oracle — список, а не только счёт (n=1 ≠ моат). */
    critiqueBeatsOracleOn: rows.filter((r) => r.critique.ok && !r.oracleBest).map((r) => r.id),
    critiqueMissesWhereOracleHad: rows.filter((r) => !r.critique.ok && r.oracleBest).map((r) => r.id),
    msTotal: rows.reduce((a, r) => a + r.samples.reduce((s, x) => s + x.ms, 0) + r.critique.ms + r.criticAlone.ms, 0),
    transportErrors,
  };
  /* Транспортные сбои инвалидируют прогон: это дырка в покрытии, а не
   * провал модели (скилл: дырка краснеет, но её нельзя ранжировать рядом
   * с настоящими FAIL — иначе вердикт врёт). */
  summary.valid = transportErrors === 0;
  /* Вердикт сравнивается с max(oracle-best, critic-alone): критику надо
   * обойти и потолок выбора, и «просто ещё один сэмпл». */
  const bar = Math.max(summary.oraclePass, summary.criticAlonePass);
  summary.bar = bar;
  summary.deltaVsBar = summary.critiquePass - bar;
  summary.moat = summary.valid && summary.critiquePass > bar;
  summary.verdict = !summary.valid ? 'INVALID (transport)'
    : (summary.critiquePass > bar ? 'MOAT-CANDIDATE'
      : (summary.critiquePass === bar ? 'TIE' : 'NO-MOAT'));
  summary.improvedVsSingle = summary.critiquePass > summary.singlePass;

  const out = { generatedAt: new Date().toISOString(), summary, rows };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));

  console.log('\n──────── ИТОГ ────────');
  console.log(`хост ${summary.host}, модель ${summary.model}, задач ${n}, выборок N=${N} (T=${TEMPS.join(',')})`);
  console.log(`single ${summary.singlePass}/${n} · best-of-N ${summary.bestOfNPass}/${n} · oracle ${summary.oraclePass}/${n}`);
  console.log(`critique ${summary.critiquePass}/${n} · critic-alone ${summary.criticAlonePass}/${n}`);
  console.log(`прирост critique: ${summary.critiqueImproveVsSinglePct >= 0 ? '+' : ''}${summary.critiqueImproveVsSinglePct}% к single, ${summary.critiqueImproveVsBestNPct >= 0 ? '+' : ''}${summary.critiqueImproveVsBestNPct}% к best-of-N`);
  console.log(`порог сравнения max(oracle, critic-alone)=${bar} → critique ${summary.critiquePass} → ${summary.verdict}`);
  if (!summary.valid) console.log(`⚠️ транспортных ошибок: ${transportErrors} — прогон НЕВАЛИДЕН, вердикт не принимать`);
  console.log(`обошёл oracle только на: ${summary.critiqueBeatsOracleOn.join(', ') || '— нет —'}`);
  console.log(`результат: ${OUT}`);
  return summary;
}

if (require.main === module) {
  if (has('--test')) {
    const green = selfTest();
    process.exit(green ? 0 : 1);
  }
  main().then(() => process.exit(0)).catch((e) => { console.error('непредвиденная ошибка:', e && e.stack || e); process.exit(1); });
}

module.exports = { TASKS, gradeCode, completeness, extractCode, ollamaGenerate, critiquePrompt };
