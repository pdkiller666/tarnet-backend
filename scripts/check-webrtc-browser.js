/* Живая проверка PWA: реальный браузер, реальный воркер, реальный P2P.
 *
 * ЗАЧЕМ ЭТОТ ФАЙЛ ЛЕЖИТ В РЕПОЗИТОРИИ, А НЕ В ЧАТЕ. Пункт 4 Этапа 10 держался
 * открытым ровно потому, что «DataChannel из настоящего браузера» никто не
 * прогонял: в контейнере гейта браузера нет (`No supported browser found`).
 * Скрипт в репозитории превращает прогон из рассказа в команду, которую можно
 * повторить, — иначе через месяц снова будет «по словам агента, работало».
 *
 * ЧТО ДОКАЗЫВАЕТСЯ — три признака сразу, и все наблюдаемые снаружи:
 *   1. в DOM есть `.swarm-trace-box` с заголовком «🖥 Локальный воркер»;
 *   2. в консоли НЕТ `[p2p] precondition failed` и НЕТ `P2P path failed`;
 *   3. в сети НЕТ `POST /inference` — ответ физически не мог прийти по HTTP.
 *
 * ПОЧЕМУ НЕ ПРОВЕРЯЕМ `dispatchedVia` В БРАУЗЕРЕ. Это поле живёт внутри
 * объекта `shaped` в `app.js` и в DOM не попадает; прочитать его значило бы
 * читать исходник и выдавать чтение за прогон. Отсутствие `/inference` в
 * сетевом логе — факт, а не догадка.
 *
 * ТРЕБОВАНИЯ (вне репозитория, поэтому не проверяются гейтом):
 *   - chrome-headless-shell с разрешёнными зависимостями;
 *   - puppeteer-core;
 *   - fontconfig: без шрифтов Skia падает (`SkFontMgr_FontConfigInterface`
 *     → `Not implemented`, процесс дампит кор) — это не ошибка продукта.
 *   Пример запуска — `docs/WEBRTC-BROWSER-TEST.md`.
 *
 * КОДЫ ВОЗВРАТА: 0 — P2P доказан, 2 — прогон состоялся, но P2P не доказан
 * (причина в `verdict.reason`), 1 — прогон не состоялся.
 */
/* `puppeteer-core` НЕ в зависимостях репозитория и НЕ обязан быть в гейте:
 * его присутствие зависит от машины, а `judge()` — чистая функция вердикта,
 * которую гейт вызывает всегда. Верхнеуровневый require делал модуль
 * неимпортируемым там, где браузера нет, и проверка 63.23 краснела бы на
 * любой машине без puppeteer — то есть гейт мерил бы наличие пакета, а не
 * правильность вердикта. Поэтому грузим лениво, в точке запуска. */
let puppeteer = null;

const CHROME = process.env.TARNET_CHROME
  || '/home/node/chs/chrome-headless-shell-linux64/chrome-headless-shell';
const URL = process.env.TARNET_URL || 'https://tarnet.online/app/';
const PROMPT = process.env.TARNET_PROMPT || 'Ответь одним словом: работает?';

/* Одна проверка = один признак. Вынесено в функцию, чтобы отчёт и вердикт
 * считались из одного источника: разошедшись, они дали бы «зелено» при
 * красном признаке. */
function judge({ trace, chatCalls, precondFail, p2pPathFail }) {
  const isP2pTrace = Boolean(trace)
    && /Локальный воркер|Воркер /.test(`${trace.head} ${trace.chain}`)
    && !/Внешний API|шаблон сервера/.test(trace.head);

  if (!trace) return { p2pProven: false, reason: 'ответ не появился (.swarm-trace-box не найден)' };
  if (!isP2pTrace) return { p2pProven: false, reason: `трасса не про локального воркера: ${trace.head}` };
  if (chatCalls.length) return { p2pProven: false, reason: `был HTTP-запрос тела чата: ${chatCalls.join(', ')}` };
  if (precondFail.length) return { p2pProven: false, reason: 'precondition failed' };
  if (p2pPathFail.length) return { p2pProven: false, reason: 'P2P path failed (откат на HTTP)' };
  return { p2pProven: true, reason: null };
}

module.exports = { judge };

if (require.main !== module) return;

(async () => {
  try {
    puppeteer = require('puppeteer-core');
  } catch (e) {
    console.error('FATAL: puppeteer-core не установлен.');
    console.error('  npm i -D puppeteer-core   (или NODE_PATH=<каталог>/node_modules)');
    console.error('  Причина: ' + String(e && e.message ? e.message : e));
    process.exit(1);
  }
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
      '--disable-gpu', '--use-fake-ui-for-media-stream',
    ],
  });

  const logs = [];
  const errors = [];
  /* Сетевой лог фильтруем по телу чата: `/health`, `/models` и статика к
   * транспорту отношения не имеют, иначе вывод утонет. */
  const httpCalls = [];

  const attachHooks = (p) => {
    p.on('console', (m) => logs.push(`${m.type()}: ${m.text()}`));
    p.on('pageerror', (e) => errors.push(String(e && e.message ? e.message : e)));
    p.on('requestfailed', (r) => errors.push(`REQFAIL ${r.url()} ${r.failure() && r.failure().errorText}`));
    p.on('request', (r) => {
      const u = r.url();
      if (/\/inference|\/p2p\/signal|worker\/status/.test(u)) {
        httpCalls.push(`${r.method()} ${u.replace(/^https?:\/\/[^/]+/, '')}`);
      }
    });
  };

  /* PWA регистрирует service worker и может пересоздать страницу под ним:
   * тогда вкладка отваливается на `detached frame`. Новая вкладка на попытку. */
  let page = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= 5 && !page; attempt++) {
    let candidate = null;
    try {
      candidate = await browser.newPage();
      await candidate.setViewport({ width: 1280, height: 900 });
      attachHooks(candidate);
      await candidate.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await candidate.waitForSelector('#prompt', { timeout: 30000 });
      page = candidate;
    } catch (e) {
      lastErr = e;
      const msg = String(e && e.message ? e.message : e);
      try { if (candidate) await candidate.close(); } catch {}
      if (!/detached|Navigating frame|Connection closed/i.test(msg) || attempt === 5) throw e;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  if (!page) throw lastErr;

  /* app.js подтягивает `/health` и навешивает обработчики асинхронно. */
  await new Promise((r) => setTimeout(r, 4000));

  const health = await page.evaluate(async () => {
    const r = await fetch('/health', { cache: 'no-store' });
    return r.json();
  });

  /* Модель выбираем явно: «авто» может уехать на модель, которой у воркера
   * нет, и прогон упадёт не по той причине. */
  const workerModel = process.env.TARNET_MODEL || 'qwen2.5-coder:0.5b';
  const modelSet = await page.evaluate((m) => {
    const sel = document.getElementById('model');
    if (!sel) return { ok: false, reason: 'нет #model' };
    const opt = [...sel.options].find((o) => o.value === m || o.value.includes(m));
    if (!opt) return { ok: false, reason: `нет опции ${m}`, options: [...sel.options].map((o) => o.value) };
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: opt.value };
  }, workerModel);

  const callsBefore = httpCalls.length;

  await page.type('#prompt', PROMPT);
  await page.click('#sendBtn');

  /* Ждём блок трассы, а не подсказку внизу: подсказка «сеть активна»
   * появляется и без единого запроса, и принять её за ответ — проверить
   * пустоту (так и вышло в первом прогоне 10.12.2026). */
  let trace = null;
  try {
    await page.waitForSelector('.swarm-trace-box', { timeout: 150000 });
    await new Promise((r) => setTimeout(r, 1500));
    trace = await page.evaluate(() => {
      const box = document.querySelector('.swarm-trace-box');
      if (!box) return null;
      const head = box.querySelector('summary') ? box.querySelector('summary').innerText.trim() : '';
      const chain = box.querySelector('.trace-chain') ? box.querySelector('.trace-chain').innerText.trim() : '';
      const bubbles = [...document.querySelectorAll('.bubble')];
      const lastBubble = bubbles.length ? bubbles[bubbles.length - 1].innerText.trim() : '';
      return { head, chain, lastBubble: lastBubble.slice(0, 400) };
    });
  } catch (e) { trace = null; }

  const hint = await page.evaluate(() => {
    const h = document.getElementById('chatHint');
    return h ? h.textContent.trim() : '';
  });

  await browser.close();

  const chatCalls = httpCalls.slice(callsBefore).filter((c) => /\/inference/.test(c));
  const precondFail = logs.filter((l) => /precondition failed/i.test(l));
  const p2pPathFail = logs.filter((l) => /P2P path failed/i.test(l));
  const verdict = judge({ trace, chatCalls, precondFail, p2pPathFail });

  console.log(JSON.stringify({
    url: URL,
    health: {
      buildVersion: health.buildVersion,
      active_p2p_workers: health.active_p2p_workers,
      ws_channels: health.ws_channels,
      llm_mode: health.llm_mode,
    },
    modelSet,
    trace,
    hint,
    network: { inferenceCalls: chatCalls, allChatRelated: httpCalls.slice(callsBefore) },
    console: { preconditionFailed: precondFail, p2pPathFailed: p2pPathFail },
    jsErrors: errors,
    verdict,
  }, null, 2));

  process.exit(verdict.p2pProven ? 0 : 2);
})().catch((e) => { console.error('FATAL:', e && e.stack ? e.stack : e); process.exit(1); });
