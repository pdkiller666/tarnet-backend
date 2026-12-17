/* client-sign.js — подпись клиента для POST /inference (2.29.30).
 *
 * ЧТО ЭТО ЗАКРЫВАЕТ. С 2.29.25 сервер требует `client_signature`, если в теле
 * назван `clientAddress`: названный адрес — это плательщик, и без подписи
 * любой владелец ключа воркера мог бы списать деньги с чужого кошелька.
 * PWA при этом называла адрес ВСЕГДА (`body.clientAddress = ADDR`) и подписи
 * не слала вовсе — то есть каждый запрос из браузера получал
 * `401 CLIENT_SIGNATURE_REQUIRED`. Гейт на сервере был прав, слепым был клиент.
 *
 * ПОЧЕМУ ОТДЕЛЬНЫЙ ФАЙЛ, А НЕ ФУНКЦИЯ ВНУТРИ `app.js`. Та же причина, что у
 * `grant-sign.js`: строка подписи обязана совпасть с серверной БАЙТ В БАЙТ
 * (`checkInferenceSignature` в `server.js`), а `app.js` — 3900 строк с DOM,
 * которые нельзя выполнить в тесте. Логика в `app.js` проверяется только
 * «выглядит правильно»; логика здесь проверяется тестом §67.
 *
 * КАНОНИЧЕСКАЯ СТРОКА (server.js, checkInferenceSignature):
 *     clientAddress:workerAddress:tier:sha256(prompt):nonce:timestamp
 * Порядок и разделитель фиксированы. tier — строкой (`base`, не `1`).
 * Пустой `workerAddress` — это облачный путь (Tier 6), и сервер подставляет
 * пустую строку сам; двоеточие при этом остаётся, а не пропадает.
 *
 * ЗАЧЕМ nonce И timestamp (2.29.30, replay-защита). Без них подпись
 * бессрочна: перехваченный запрос (или тот же запрос, отправленный второй
 * раз) проходит проверку повторно и списывает деньги ещё раз. `timestamp`
 * ограничивает окно ±5 минут, `nonce` делает каждый запрос одноразовым:
 * сервер гасит его атомарно и второй раз отвечает `nonce_reused`.
 * Оба поля входят в подпись, поэтому подменить их, не пересобирая подпись,
 * нельзя — иначе replay-защита обходилась бы правкой тела в пути.
 *
 * ЧЕГО ЭТО НЕ ДЕЛАЕТ. Не читает IndexedDB и не хранит ключ: ключ — это
 * неизвлекаемый `CryptoKey` в `app.js`, здесь он только аргумент.
 * Не проверяет подпись: проверяет сервер. Клиент, проверяющий сам себя,
 * не проверяет ничего.
 */
(function (root) {
  'use strict';

  /** base64 из ArrayBuffer. `btoa` есть и в браузере, и в Node 16+. */
  function bytesToB64(buf) {
    const b = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return typeof root.btoa === 'function' ? root.btoa(s) : Buffer.from(b).toString('base64');
  }

  function toHex(bytes) {
    return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Каноническая строка подписи. Вынесена отдельно от подписи намеренно:
   * набор частей проверяется один раз и в одном месте, а `sign` только
   * подписывает готовую строку. Две копии строки разошлись бы на первой
   * правке, и расхождение проявилось бы как 400 без понятной причины.
   *
   * @param {object} a { clientAddress, workerAddress, tier, promptHash, nonce, timestamp }
   * @returns {string} `addr:worker:tier:hash:nonce:ts`
   */
  function payloadOf(a) {
    const g = a || {};
    /* `tier` приводим к строке, а не к числу: сервер сравнивает `String(tier)`
     * в `clientSignPayload`, и `1` против `'1'` — уже другая строка. */
    const tier = String(g.tier == null ? 'base' : g.tier);
    /* Пустой workerAddress — законный облачный путь. `String(null)` дал бы
     * `'null'` в строке подписи, то есть гарантированное несовпадение. */
    const worker = String(g.workerAddress == null ? '' : g.workerAddress);
    /* nonce — защита от повторного использования, timestamp — от старого
     * запроса. Оба в подписи, иначе их можно подменить на лету. */
    const nonce = String(g.nonce == null ? '' : g.nonce);
    const ts = String(g.timestamp == null ? '' : g.timestamp);
    return [String(g.clientAddress || ''), worker, tier, String(g.promptHash || ''), nonce, ts].join(':');
  }

  /** Случайный nonce. `randomUUID` есть в браузере и Node 19+; fallback на
   * getRandomValues, и только в самом крайнем случае — Math.random (последний
   * годится лишь как совместимость: на проде используется crypto). */
  function newNonce(cryptoObj) {
    const c = cryptoObj || root.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    if (c && typeof c.getRandomValues === 'function') {
      const b = new Uint8Array(16);
      c.getRandomValues(b);
      return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    }
    return 'n' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  /** Нормализация промпта перед хешем — БАЙТ В БАЙТ как на сервере
   * (`normalizePromptForHash` в server.js, 2.29.30).
   *
   * ЧТО И ПОЧЕМУ. Только перевод строки: `\r\n` (Windows) и `\r` (старый
   * Mac) → `\n`. Браузер из textarea и HTTP-слой нормализуют по-разному, и
   * эти два перевода — единственная замена, которая обязана совпасть.
   *
   * ЧЕГО ЗДЕСЬ НЕТ: `trim()`. Обрезка пробелов меняет длину текста, и если
   * клиент хеширует до неё, а сервер после — подпись расходится на каждом
   * промпте с ведущим/хвостовым пробелом, то есть на каждом вставленном из
   * буфера. `trim` делается ДО формирования `body.prompt`, но не между
   * подписью и проверкой. */
  function normalizePrompt(prompt) {
    return String(prompt == null ? '' : prompt).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }

  /** sha256(prompt) в hex — ровно то, что сервер считает у себя. */
  async function promptHashOf(prompt, subtle) {
    const s = subtle || (root.crypto && root.crypto.subtle);
    if (!s) throw new Error('NO_WEBCRYPTO');
    const digest = await s.digest('SHA-256', new TextEncoder().encode(normalizePrompt(prompt)));
    return toHex(digest);
  }

  /**
   * Подписать запрос `/inference`.
   *
   * @param {object} args { clientAddress, prompt, tier, workerAddress, privateKey, nonce, timestamp }
   * @param {object} [opts] { subtle } — подмена для теста
   * @returns {Promise<{ok:true, payload:string, signature:string, nonce:string, timestamp:number}>|{ok:false, error:string}>}
   */
  async function sign(args, opts) {
    const a = args || {};
    const o = opts || {};
    if (!a.privateKey) return { ok: false, error: 'NO_KEY' };
    if (!a.clientAddress) return { ok: false, error: 'NO_CLIENT_ADDRESS' };
    const subtle = o.subtle || (root.crypto && root.crypto.subtle);
    if (!subtle) return { ok: false, error: 'NO_WEBCRYPTO' };
    try {
      const promptHash = a.promptHash || await promptHashOf(a.prompt, subtle);
      /* nonce и timestamp создаются ЗДЕСЬ, если не переданы: sign() — один
       * запрос, значит одна подпись и один nonce. Вызывающий может передать
       * свои (тест), но по умолчанию гарантия одноразовости не на нём. */
      const nonce = a.nonce || newNonce(o.cryptoObj);
      const timestamp = a.timestamp != null ? Number(a.timestamp) : Date.now();
      const payload = payloadOf({
        clientAddress: a.clientAddress,
        workerAddress: a.workerAddress,
        tier: a.tier,
        promptHash,
        nonce,
        timestamp,
      });
      const sig = await subtle.sign(
        { name: 'Ed25519' }, a.privateKey, new TextEncoder().encode(payload),
      );
      /* promptHash возвращается наравне с payload (2.31.1): вызывающему он
       * нужен для диагностики — показать, ЧТО подписано, а не только чем.
       * На проверку не влияет: сервер считает хеш сам и сверяет строку. */
      return { ok: true, payload, signature: bytesToB64(sig), nonce, timestamp, promptHash };
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) };
    }
  }

  /** Живой воркер для подписи по выбранной модели. `null` — брать нечего.
   *
   * Приоритет — воркер с загруженной выбранной моделью: подписать задачу под
   * узел, где модели нет, значит получить `503 model_unavailable` уже после
   * того, как подпись сошлась. Если совпадений нет — первый живой: подпись
   * сойдётся, а причину отсутствия модели сервер назовёт сам.
   */
  function pickWorker(list, modelId) {
    const arr = Array.isArray(list) ? list : [];
    if (!arr.length) return null;
    /* Нормализация та же, что на воркере и сервере: `qwen2.5-coder-7b` из
     * каталога и `qwen2.5-coder:7b` от Ollama — одна модель. Сравнение по
     * сырой строке не находило совпадения, и подпись уходила под первого
     * живого — то есть под узел, где выбранной модели нет. */
    const norm = (s) => String(s || '').toLowerCase().replace(/[:\-_.]/g, '');
    const want = norm(modelId);
    const match = want
      ? arr.find((w) => {
        if (!w) return false;
        if (norm(w.model || w.currentModel) === want) return true;
        /* Список установленных — более точный факт, чем одно поле model:
         * воркер с несколькими моделями называет в `model` ту, которой
         * отвечает по умолчанию, а выбранная клиентом может быть второй. */
        return Array.isArray(w.installedModels) && w.installedModels.some((m) => norm(m) === want);
      })
      : null;
    const chosen = match || arr[0];
    const addr = chosen && (chosen.workerAddress || chosen.address);
    return /^0x[0-9a-f]{40}$/i.test(String(addr || '')) ? String(addr) : null;
  }

  const api = { payloadOf, promptHashOf, sign, pickWorker, bytesToB64, newNonce, normalizePrompt };

  if (typeof window !== 'undefined') window.TarNetClientSign = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
