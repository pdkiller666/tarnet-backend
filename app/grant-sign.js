/* grant-sign.js — сборка и подпись `TaskGrant` на стороне клиента (2.29.28).
 *
 * ПОЧЕМУ ОТДЕЛЬНЫЙ ФАЙЛ, А НЕ ФУНКЦИЯ ВНУТРИ `app.js`.
 * `app.js` — 3900 строк, которые при загрузке трогают DOM: строку нельзя
 * выполнить в тесте, не поднимая страницу. А подпись гранта — единственное
 * место, где браузер и воркер обязаны сойтись байт в байт (JCS-строка +
 * Ed25519). Если это нельзя проверить тестом, единственной проверкой
 * остаётся «выглядит правильно» — ровно тот класс, который мы ловим весь
 * проект. Поэтому сборка и подпись живут здесь: файл не знает ни DOM, ни
 * IndexedDB, принимает ключ аргументом и грузится как в браузере, так и
 * обычным `require` в `test-dpouw.js`.
 *
 * ЧЕГО ЭТО НЕ ДЕЛАЕТ. Не читает IndexedDB и не хранит ключ: это дело
 * `app.js`, где живёт неизвлекаемый `CryptoKey`. Здесь — чистая функция
 * «данные → подписанный объект». Ключ приходит снаружи и снаружи остаётся.
 *
 * ЧЕГО ЭТО НЕ ПРОВЕРЯЕТ. Подпись. Проверяет воркер — у него ключ клиента
 * приезжает внутри гранта. Клиент, проверяющий сам себя, не проверяет
 * ничего; здесь только форма полей, чтобы не отправить заведомый мусор и
 * получить `E_SIG` без понятной причины.
 */
(function (root) {
  'use strict';

  /* JCS берём у `window.TarNetJCS` в браузере и у `require('./jcs.js')` в
   * Node. Не третий канонизатор: это тот же файл, что подключён в
   * `index.html` и проверен на побайтовое совпадение с `../jcs.js` в §66. */
  function pickJcs() {
    if (typeof window !== 'undefined' && window.TarNetJCS && typeof window.TarNetJCS.stringify === 'function') {
      return window.TarNetJCS;
    }
    if (typeof require === 'function') {
      try { return require('./jcs.js'); } catch (_e) { /* ниже вернём null */ }
    }
    return null;
  }

  function bytesToB64(buf) {
    const b = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    /* `btoa` есть и в браузере, и в Node 16+. */
    return root.btoa ? root.btoa(s) : Buffer.from(b).toString('base64');
  }

  function toHex(bytes) {
    return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  /** `taskId` — 16 случайных байт, hex, `0x`. VRF в проекте нет, и `v1`
   *  фиксирует форму, а не механизм (спека §1). */
  function makeTaskId(cryptoObj) {
    const c = cryptoObj || root.crypto;
    const b = new Uint8Array(16);
    c.getRandomValues(b);
    return '0x' + toHex(b);
  }

  /** `nonce` — 8 байт, `0x` + 16 hex. Ровно вид `NONCE_RE` в
   *  `task-grant.js`. base64 здесь дал бы `E_SIG/bad_nonce`. */
  function makeGrantNonce(cryptoObj) {
    const c = cryptoObj || root.crypto;
    const b = new Uint8Array(8);
    c.getRandomValues(b);
    return '0x' + toHex(b);
  }

  /** Сырые 32 байта публичного ключа из SPKI-DER (последние 32 из 44). */
  function rawPubHexFromSpki(spkiDer) {
    const bytes = new Uint8Array(spkiDer);
    return toHex(bytes.slice(bytes.length - 32));
  }

  /**
   * Собрать грант БЕЗ подписи. Отдельно от подписи намеренно: набор полей
   * проверяется один раз и в одном месте, а `signGrant` только добавляет
   * `signature`. Иначе две копии набора полей разошлись бы на первой правке.
   *
   * Все поля обязательны. JCS выбрасывает `undefined`, поэтому пропущенное
   * поле не «останется пустым», а исчезнет из строки подписи — и подпись
   * сойдётся на объекте, отличном от отправленного.
   */
  function buildGrant(a) {
    const g = a || {};
    return {
      version: 1,
      taskId: String(g.taskId || ''),
      modelId: String(g.modelId || ''),
      modelHash: String(g.modelHash || ''),
      maxTokens: Number(g.maxTokens),
      clientAddress: String(g.clientAddress || '').toLowerCase(),
      clientPubkey: String(g.clientPubkey || '').toLowerCase(),
      /* Получатель (2.29.25): право выписано на конкретного воркера, иначе
       * его можно предъявить чужому узлу. Поле входит в подпись. */
      workerAddress: String(g.workerAddress || '').toLowerCase(),
      epoch: Number.isInteger(Number(g.epoch)) && Number(g.epoch) >= 0 ? Number(g.epoch) : 0,
      timestamp: Number(g.timestamp) || Date.now(),
      nonce: String(g.nonce || ''),
    };
  }

  /** Проверка формы ДО подписи. Возвращает `null`, если всё в порядке. */
  function validateGrant(g) {
    if (!g || typeof g !== 'object') return 'BAD_GRANT';
    if (!/^0x[0-9a-f]{32}$/i.test(g.taskId)) return 'BAD_TASK_ID';
    if (!g.modelId) return 'NO_MODEL';
    if (!/^sha256:[0-9a-f]{64}$/i.test(g.modelHash)) return 'BAD_MODEL_HASH';
    if (!Number.isInteger(g.maxTokens) || g.maxTokens <= 0) return 'BAD_MAX_TOKENS';
    if (!/^0x[0-9a-f]{40}$/i.test(g.clientAddress)) return 'BAD_CLIENT_ADDRESS';
    if (!/^[0-9a-f]{64}$/i.test(g.clientPubkey)) return 'BAD_CLIENT_PUBKEY';
    if (!/^0x[0-9a-f]{40}$/i.test(g.workerAddress)) return 'BAD_WORKER';
    if (!/^0x[0-9a-f]{16}$/i.test(g.nonce)) return 'BAD_NONCE';
    if (!Number.isFinite(g.timestamp)) return 'BAD_TIMESTAMP';
    return null;
  }

  /** JCS-строка минус `signature` — то, что реально подписывается. */
  function payloadOf(grant, jcs) {
    const j = jcs || pickJcs();
    if (!j) throw new Error('NO_JCS');
    const { signature: _drop, ...rest } = grant;
    return j.stringify(rest);
  }

  /**
   * Подписать готовый грант ключом Ed25519.
   *
   * @param {object} grant объект без `signature`
   * @param {CryptoKey} privateKey неизвлекаемый ключ из IndexedDB (или любой
   *        Ed25519 `CryptoKey` в тесте)
   * @param {object} [opts] `{ cryptoObj, jcs, subtle }` — подмена для теста
   * @returns {Promise<object>} грант с полем `signature` (base64)
   */
  async function signGrantObject(grant, privateKey, opts) {
    const o = opts || {};
    const jcs = o.jcs || pickJcs();
    if (!jcs) throw new Error('NO_JCS');
    const subtle = o.subtle || (root.crypto && root.crypto.subtle);
    if (!subtle) throw new Error('NO_WEBCRYPTO');
    const payload = payloadOf(grant, jcs);
    const sig = await subtle.sign(
      { name: 'Ed25519' }, privateKey, new TextEncoder().encode(payload),
    );
    const out = Object.assign({}, grant);
    out.signature = bytesToB64(sig);
    return out;
  }

  /**
   * Полный путь клиента: собрать → проверить форму → подписать.
   *
   * @param {object} args поля гранта + `privateKey`
   * @param {object} [opts] подмена для теста
   * @returns {Promise<{ok:true, grant:object}|{ok:false, error:string}>}
   */
  async function signGrant(args, opts) {
    const a = Object.assign({}, args || {});
    if (!a.privateKey) return { ok: false, error: 'NO_KEY' };
    /* `taskId` и `nonce` генерируются ЗДЕСЬ, а не у вызывающего.
     * До этой правки их подставляла обёртка в `app.js`, и тест поймал
     * `BAD_TASK_ID` на собственном же модуле: логика генерации лежала в
     * двух местах, и модуль в одиночку был неработоспособен. Одно правило
     * — одно место: клиент не обязан помнить про формат идентификаторов. */
    if (!a.taskId) a.taskId = makeTaskId(opts && opts.cryptoObj);
    if (!a.nonce) a.nonce = makeGrantNonce(opts && opts.cryptoObj);
    const grant = buildGrant(a);
    const bad = validateGrant(grant);
    if (bad) return { ok: false, error: bad };
    try {
      const signed = await signGrantObject(grant, a.privateKey, opts);
      return { ok: true, grant: signed };
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) };
    }
  }

  const api = {
    buildGrant,
    validateGrant,
    payloadOf,
    signGrant,
    signGrantObject,
    makeTaskId,
    makeGrantNonce,
    rawPubHexFromSpki,
  };

  if (typeof window !== 'undefined') window.TarNetGrantSign = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
