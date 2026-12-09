/* settle-client.js — P2P-постоплата на стороне клиента (2.29.36).
 *
 * ЧТО ЭТО ЗАКРЫВАЕТ. До этой версии P2P-путь не существовал как ЗАВЕРШЁННЫЙ
 * сценарий: браузер умел открыть DataChannel (`webrtc-client.js`), собрать и
 * подписать право на задачу (`grant-sign.js`), отправить кадр `{type:'task'}`
 * и даже получить `{type:'result', text, receipt}`. Но последний шаг —
 * предъявить подписанный чек серверу и получить деньги — делал бы ЧЕЛОВЕК
 * руками, а серверного маршрута приёмки не было вовсе. Пункт 5 Этапа 10
 * («без POST /inference») стоял именно на этом: работа доходила до воркера,
 * а заработок оседал нигде.
 *
 * ГДЕ ЛОГИКА. Как у `grant-sign.js`/`client-sign.js`, вся сборка тела и
 * разбор ответа живут здесь, а не в `app.js`: `app.js` — 4200 строк с DOM,
 * которые нельзя выполнить в тесте `test-dpouw.js` без поднятия страницы, а
 * здесь строка подписи и поля чека обязаны совпасть с серверными БАЙТ В
 * БАЙТ. Логика в файле, который тест грузит `require`-ом, проверяется;
 * логика в `app.js` — только «выглядит правильно». Ровно тот класс дефекта,
 * который мы ловим весь проект.
 *
 * ЧТО ЗДЕСЬ НЕ ДЕЛАЕТСЯ. Не подписывается грант (это `grant-sign.js`), не
 * подписывается чек (его подписал ВОРКЕР своим ключом), не проверяется
 * подпись (её проверяет сервер — клиент, проверяющий сам себя, не проверяет
 * ничего). Модуль собирает тело приёмки из того, что уже подписано, шлёт его
 * и раскладывает ответ по веткам.
 *
 * ПОЧЕМУ ЯВНЫЙ ОТКАТ, А НЕ МОЛЧАЛИВЫЙ. Если канал не поднялся, задача не
 * ушла, ответ не пришёл по таймауту или сервер не записал плату — клиент
 * обязан ПРОДОЛЖИТЬ работать через HTTP-путь (`/inference`), но обязан и
 * сказать об этом. Молчаливый откат запрещён по той же причине, что в
 * `webrtc-client.js`: иначе «работает по WebRTC» станет утверждением без
 * доказательства. Здесь причина отката возвращается в поле `reason`, и
 * вызывающий может её показать.
 *
 * ГРАНИЦА ЧЕСТНОСТИ. Полученный текст ответа возвращается клиенту В ЛЮБОМ
 * случае, если он пришёл: ответ уже посчитан воркером, и выбрасывать его
 * из-за того, что платёж не записался, значило бы наказать пользователя за
 * дефект учёта. Что НЕ вернулось — так это чека леджера: он появляется
 * только по 2xx от `/p2p/settle`. Различать «ответ есть, платы нет» и
 * «всё сработало» — работа вызывающего, и для этого в ответе есть `settled`.
 */
(function (root) {
  'use strict';

  /* Отдельная строка, как `FALLBACK_LOG` у транспорта: тест и человек ищут
   * именно её, и она не должна меняться вместе с формулировкой причины. */
  const FALLBACK_NOTE = '[settle] P2P postpaid unavailable, using HTTP /inference';

  const DEFAULT_TASK_TIMEOUT_MS = 120000;
  const SETTLE_HTTP_TIMEOUT_MS = 20000;

  function logWarn(msg) {
    try { if (typeof console !== 'undefined' && console.warn) console.warn(msg); } catch (_e) { /* нет консоли — не беда */ }
  }

  /** Тело `POST /p2p/settle` из уже подписанных частей.
   *
   * Набор полей зафиксирован сервером (`server.js`, `/p2p/settle`) и
   * воркером (`task-handler.js`, кадр `result`). Собрать его в одном месте,
   * а не в теле `runTask`, нужно по той же причине, что и `payloadOf` в
   * соседних модулях: если поле понадобится поправить, правится ОДНО место,
   * а не две ветки, разошедшиеся на первой правке.
   *
   * `response` — тот же текст, что вернул воркер: сервер сверит его sha256 с
   * `receipt.responseHash` и отвергнет подмену. Поэтому здесь он берётся из
   * кадра `result` без изменений — любой `.trim()` обнулил бы хеш.
   */
  function buildSettleBody(a) {
    const o = a || {};
    const body = {
      grant: o.grant,
      receipt: o.receipt,
      response: typeof o.text === 'string' ? o.text : '',
      tier: String(o.tier == null ? 'base' : o.tier),
    };
    /* Необязательные поля добавляются, только если заданы: `undefined`
     * исчезает из JSON, а `null` доехал бы как настоящее значение. Сервер
     * трактует отсутствие `adapterId` как `null` сам — подставлять его тут
     * незачем. */
    if (o.adapterId) body.adapterId = String(o.adapterId);
    if (o.paymentMethod) body.paymentMethod = String(o.paymentMethod);
    if (o.paymentMode) body.paymentMode = String(o.paymentMode);
    return body;
  }

  /** `fetch` с дедлайном: без него приёмка может висеть минутами и держать
   *  UI в «отправляю». Возвращает `{status, body}` ИЛИ `{error}` при
   *  недоступности — не бросает, потому что сетевой сбой приёмки это
   *  штатная ветка (ответ у клиента уже есть), а не исключение. */
  async function postSettle(body, opts) {
    const o = opts || {};
    const f = o.fetchImpl || root.fetch;
    if (typeof f !== 'function') return { error: 'NO_FETCH' };
    const base = o.apiBase || '';
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => { if (ctrl) ctrl.abort(); }, o.timeoutMs || SETTLE_HTTP_TIMEOUT_MS);
    try {
      const res = await f(base + '/p2p/settle', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl ? ctrl.signal : undefined,
      });
      let json = null;
      try { json = await res.json(); } catch (_e) { json = null; }
      return { status: res.status, body: json };
    } catch (e) {
      return { error: String(e && e.message ? e.message : e) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Ждать кадр-ответ воркера по каналу.
   *
   * Сопоставление ПО `taskId`, а не «первый пришедший кадр» — тот же довод,
   * что в `task-protocol.js`: канал может нести и мусор, и кадр от прошлой
   * задачи, и отдать чужой результат значило бы заплатить не за ту работу.
   *
   * Кадр считается ответом, если это `{type:'result'}` с нашим `taskId`,
   * либо подписанный отказ воркера `{type:'error'}` с нашим `taskId`.
   * Пинг-эхо и прочее игнорируется.
   *
   * @returns {Promise<{ok:true, frame:object}|{ok:false, error:string}>}
   */
  function awaitReply(channel, taskId, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (channel && typeof channel.removeEventListener === 'function') {
          channel.removeEventListener('message', onMessage);
        }
        resolve(v);
      };
      const onMessage = (ev) => {
        let payload = ev && ev.data;
        if (typeof payload === 'string') {
          try { payload = JSON.parse(payload); } catch (_e) { return; }
        }
        if (!payload || typeof payload !== 'object') return;
        const frameTaskId = (payload.receipt && payload.receipt.taskId)
          ? String(payload.receipt.taskId)
          : (payload.taskId != null ? String(payload.taskId) : null);
        if (frameTaskId !== String(taskId)) return;
        if (payload.type === 'result') return finish({ ok: true, frame: payload });
        if (payload.type === 'error') {
          return finish({ ok: false, error: payload.code || 'WORKER_ERROR', reason: payload.reason || null });
        }
      };
      const timer = setTimeout(() => finish({ ok: false, error: 'TASK_TIMEOUT' }), timeoutMs || DEFAULT_TASK_TIMEOUT_MS);
      if (channel && typeof channel.addEventListener === 'function') {
        channel.addEventListener('message', onMessage);
      } else {
        finish({ ok: false, error: 'NO_CHANNEL' });
      }
    });
  }

  /**
   * Полный P2P-сценарий: отправить задачу по каналу → дождаться чека →
   * предъявить серверу → вернуть ответ. При любом сбое — явный откат на
   * `opts.httpFallback`, причина в `reason`.
   *
   * @param {object} opts
   * @param {object|null} opts.session результат `TarNetWebRTC.connect()` (или null)
   * @param {object} opts.grant подписанный TaskGrant
   * @param {string} opts.prompt
   * @param {string} [opts.tier='base']
   * @param {string} [opts.adapterId] @param {string} [opts.paymentMethod] @param {string} [opts.paymentMode]
   * @param {number} [opts.timeoutMs] @param {string} [opts.apiBase]
   * @param {Function} [opts.fetchImpl] @param {Function} [opts.httpFallback]
   * @param {Function} [opts.onState]
   * @returns {Promise<object>}
   */
  async function runTask(opts) {
    const o = opts || {};
    const grant = o.grant;
    const taskId = grant && grant.taskId ? String(grant.taskId) : '';
    const emit = (extra) => { if (typeof o.onState === 'function') { try { o.onState(extra || {}); } catch (_e) { /* UI не ломает поток */ } } };

    /** Единая точка отката. `reason` — машинный код, `detail` — для лога. */
    const fallback = async (reason, detail) => {
      logWarn(`${FALLBACK_NOTE} (${reason})`);
      emit({ phase: 'fallback', reason });
      if (typeof o.httpFallback !== 'function') {
        return { ok: false, via: 'http', error: 'NO_HTTP_FALLBACK', reason, detail: detail || null };
      }
      try {
        const r = await o.httpFallback(reason);
        return { ok: true, via: 'http', reason, detail: detail || null, fallback: r };
      } catch (e) {
        return { ok: false, via: 'http', error: 'HTTP_FALLBACK_FAILED', reason, detail: String(e && e.message ? e.message : e) };
      }
    };

    if (!o.session || !grant || !taskId) {
      return fallback(!o.session ? 'NO_SESSION' : 'NO_GRANT', 'P2P-канал/грант недоступны');
    }
    const channel = o.session.channel;
    if (!channel || channel.readyState !== 'open') {
      return fallback('CHANNEL_NOT_OPEN', channel ? channel.readyState : 'нет канала');
    }

    /* Слушателя ставим ДО отправки: ответ может прийти раньше, чем вернётся
     * `sendTask` (канал локальный, задержки нет), и подписка после отправки
     * потеряла бы первый и единственный кадр. */
    const replyP = awaitReply(channel, taskId, o.timeoutMs);
    emit({ phase: 'task-sent', taskId });
    let sent;
    try {
      sent = o.session.sendTask({ grant, prompt: o.prompt });
    } catch (e) {
      return fallback('SEND_THREW', String(e && e.message ? e.message : e));
    }
    if (!sent || sent.ok !== true) {
      return fallback((sent && sent.error) || 'SEND_FAILED', sent && sent.detail);
    }

    const reply = await replyP;
    if (!reply.ok) return fallback(reply.error, reply.reason);

    const frame = reply.frame;
    const receipt = frame.receipt;
    const text = typeof frame.text === 'string' ? frame.text : '';
    if (!receipt || typeof receipt !== 'object') {
      return fallback('RECEIPT_MISSING', 'кадр result без чека');
    }
    emit({ phase: 'receipt', taskId });

    const settle = await postSettle(buildSettleBody({
      grant,
      receipt,
      text,
      tier: o.tier,
      adapterId: o.adapterId,
      paymentMethod: o.paymentMethod,
      paymentMode: o.paymentMode,
    }), { apiBase: o.apiBase, fetchImpl: o.fetchImpl });

    /* Разбор приёмки. Ответ клиенту ЕСТЬ в любом из этих исходов — важно
     * лишь, записалась ли плата. `settled:true` только на 2xx со чеком
     * леджера; 202 (работа копится до порога) — законный исход, но платы
     * ещё нет, и выдавать его за неё нельзя. */
    if (settle.error) {
      emit({ phase: 'settle-failed', reason: 'network', error: settle.error });
      return { ok: true, via: 'p2p', settled: false, text, receipt, settle: { networkError: settle.error } };
    }
    const status = settle.status;
    const sBody = settle.body || {};
    const settled = status >= 200 && status < 300;
    emit({ phase: 'settled', status, settled });
    return {
      ok: true,
      via: 'p2p',
      settled,
      status,
      text,
      receipt,
      receiptLedge: sBody.receipt || null,
      queued: Boolean(sBody.queued),
      duplicate: Boolean(sBody.duplicate),
      actionId: sBody.actionId || taskId,
      breakdown: sBody.breakdown || null,
      settle: { status, body: sBody },
    };
  }

  const api = {
    buildSettleBody,
    postSettle,
    awaitReply,
    runTask,
    FALLBACK_NOTE,
    CONST: { DEFAULT_TASK_TIMEOUT_MS, SETTLE_HTTP_TIMEOUT_MS },
  };

  if (typeof window !== 'undefined') window.TarNetSettle = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
