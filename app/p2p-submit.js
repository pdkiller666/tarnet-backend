/* p2p-submit.js — склейка P2P-пути на стороне PWA (2.30.0).
 *
 * ЧТО ЭТО ЗАКРЫВАЕТ. К 2.29.36 все три части P2P-пути существовали и были
 * проверены по отдельности: `webrtc-client.js` открывал DataChannel,
 * `grant-sign.js` подписывал право на задачу, `settle-client.js` предъявлял
 * чек серверу и получал платёж. Не хватало ровно одной вещи — их ПОРЯДКА.
 * `app.js` эти модули не вызывал вовсе: кнопка отправки шла в `POST /inference`
 * и оставалась там. То есть «транспорт работает» было правдой о библиотеке и
 * неправдой о продукте: человек не мог воспользоваться ни одним из трёх.
 *
 * ПОЧЕМУ ОТДЕЛЬНЫЙ ФАЙЛ, А НЕ ФУНКЦИЯ В `app.js`. Причина та же, что у
 * `grant-sign.js` и `settle-client.js`: `app.js` трогает DOM при загрузке, его
 * строку нельзя выполнить в `test-dpouw.js` без поднятия страницы. А порядок
 * здесь — не косметика: перепутать «сначала грант, потом модели» значит
 * собрать грант с неверным `modelHash` и получить отказ воркера `E_MODEL` уже
 * после открытия канала. Такой дефект обязан ловиться тестом, а не глазами.
 *
 * ПОЧЕМУ ПОРЯДОК ИМЕННО ТАКОЙ (канал → модели → грант).
 * `modelHash` — это дайджест модели, и живёт он ТОЛЬКО на воркере: в
 * `/worker/status` приходят имена (`installedModels`), а в записи воркера в
 * DHT — семейства. Дайджест отдаётся кадром `{type:'models'}` по открытому
 * каналу (`task-handler.js`). Значит грант физически нельзя собрать до
 * канала, и «сначала подписать, потом открыть» — не стиль, а гарантированный
 * `E_MODEL/hash_unknown`. Порядок в этом файле — следствие контракта, а не
 * вкусовщина.
 *
 * ЧЕГО ЭТО НЕ ДЕЛАЕТ. Не рисует интерфейс и не решает, показывать ли откат:
 * возвращает машиночитаемый исход, а `app.js` решает. Не подписывает чек —
 * его подписал воркер. Не проверяет деньги — это делает `/p2p/settle`.
 */
(function (root) {
  'use strict';

  /* Предел промпта совпадает с воркерным (`task-handler.js`,
   * `MAX_PROMPT_BYTES`) и клиентским (`webrtc-client.js`). Третье число здесь
   * было бы третьим источником правды: разошлось бы на первой правке. */
  const MAX_PROMPT_BYTES = 32 * 1024;

  /* Потолок генерации, который мы просим у воркера.
   *
   * ЗАЧЕМ ВООБЩЕ ЗАДАВАТЬ. `maxTokens` гранта — не пожелание, а жёсткий
   * потолок: `settle` отвергает чек, где токенов больше, чем разрешал грант
   * (`receipt_tokens_above_grant`). Взять «сколько получится» нельзя — границы
   * нет, и корректного числа не существует. 512 — сознательный компромисс:
   * хватает на обычный ответ и не заставляет модель писать минуту. */
  const DEFAULT_MAX_TOKENS = 512;

  /* Сколько ждать кадр `models` по каналу. Это первый обмен по открытому
   * DataChannel: если он не пришёл, канал открыт формально, но данные по нему
   * не ходят, и продолжать бессмысленно. */
  const MODELS_TIMEOUT_MS = 8000;

  /**
   * Семейство модели без тега версии — КОПИЯ правила из
   * `p2p-node/worker-record.js` (`normalizeModelFamily`).
   *
   * ПОЧЕМУ КОПИЯ, А НЕ ИМПОРТ. Тот файл — ESM в `p2p-node/`, он тянет за
   * собой node-модули и в браузер не грузится. Правило крошечное, но
   * расхождение в нём фатально: воркер объявляет провайдера под
   * `qwen2.5-coder`, а клиент ищет `qwen2.5-coder:1.5b` — и `discover` честно
   * отвечает «никого», хотя воркер есть. Совпадение проверяется тестом §72
   * на таблице случаев, а не обещанием в комментарии.
   */
  function modelFamily(modelId) {
    const raw = String(modelId || '').trim();
    if (!raw) return '';
    /* Тег — только ПОСЛЕДНИЙ сегмент после двоеточия и только если он не
     * содержит `/` или пробелов: `qwen2.5-coder:1.5b` → `qwen2.5-coder`,
     * а `org/model` остаётся собой. */
    const i = raw.lastIndexOf(':');
    if (i <= 0) return raw;
    const tag = raw.slice(i + 1);
    if (!tag || /[\s/]/.test(tag)) return raw;
    return raw.slice(0, i);
  }

  function utf8len(s) {
    try {
      if (typeof TextEncoder === 'function') return new TextEncoder().encode(s).length;
    } catch (_e) { /* ниже — грубая оценка */ }
    return unescape(encodeURIComponent(String(s))).length;
  }

  function logWarn(msg) {
    try { if (typeof console !== 'undefined' && console.warn) console.warn(msg); } catch (_e) { /* нет консоли — не беда */ }
  }

  /** Попросить у воркера список моделей с дайджестами по открытому каналу.
   *
   * Слушателя ставим ДО отправки: ответ может прийти раньше, чем вернётся
   * `send`, и подписка после отправки потеряла бы первый кадр — тот же довод,
   * что в `settle-client.awaitReply`.
   *
   * @returns {Promise<{ok:true, models:Array}|{ok:false, error:string}>}
   */
  function fetchModels(session, timeoutMs) {
    return new Promise((resolve) => {
      const channel = session && session.channel;
      if (!channel || typeof channel.addEventListener !== 'function') {
        return resolve({ ok: false, error: 'NO_CHANNEL' });
      }
      let settled = false;
      const finish = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { channel.removeEventListener('message', onMessage); } catch (_e) { /* уже снят */ }
        resolve(v);
      };
      const onMessage = (ev) => {
        let payload = ev && ev.data;
        if (typeof payload === 'string') {
          try { payload = JSON.parse(payload); } catch (_e) { return; }
        }
        if (!payload || typeof payload !== 'object' || payload.type !== 'models') return;
        finish({ ok: true, models: Array.isArray(payload.models) ? payload.models : [] });
      };
      const timer = setTimeout(() => finish({ ok: false, error: 'MODELS_TIMEOUT' }),
        timeoutMs || MODELS_TIMEOUT_MS);
      channel.addEventListener('message', onMessage);
      let sent;
      try {
        sent = session.send({ type: 'models' });
      } catch (e) {
        return finish({ ok: false, error: 'SEND_THREW' });
      }
      if (!sent || sent.ok !== true) {
        return finish({ ok: false, error: (sent && sent.error) || 'SEND_FAILED' });
      }
    });
  }

  /** Выбрать модель и её дайджест из ответа воркера.
   *
   * Строго два шага: точное имя, затем совпадение ПОСЛЕ нормализации
   * пунктуации (`qwen2.5-coder-7b` = `qwen2.5-coder:7b`). Отката «по
   * семейству» здесь НЕТ намеренно: семейство у `:1.5b` и `:7b` одно, и
   * такой откат молча запустил бы другую модель — то есть предъявил бы к
   * оплате работу не за ту модель, которую человек выбрал. Не найдя
   * точного имени, честно отвечаем `MODEL_NOT_ON_WORKER`. */
  function pickModel(models, modelId) {
    const want = String(modelId || '');
    const list = Array.isArray(models) ? models : [];
    const norm = (s) => String(s || '').toLowerCase().replace(/[:\-_.]/g, '');
    let hit = list.find((m) => m && String(m.name) === want)
      || list.find((m) => m && norm(String(m.name)) === norm(want))
      || null;
    if (!hit) return { ok: false, error: 'MODEL_NOT_ON_WORKER' };
    const digest = String(hit.digest || '');
    if (!/^sha256:[0-9a-f]{64}$/i.test(digest)) return { ok: false, error: 'MODEL_HASH_UNKNOWN' };
    return { ok: true, name: String(hit.name), modelHash: digest };
  }

  /**
   * Полный P2P-сценарий: discover → DataChannel → модели → грант → settle.
   *
   * Возвращает:
   *   { ok:true,  text, settled, receipt, receiptLedge, breakdown, grantTaskId, ... }
   *     — задача выполнена воркером; `settled` говорит, записалась ли плата.
   *   { ok:false, reason, detail }
   *     — P2P не сложился; вызывающий ОБЯЗАН продолжить HTTP-путём и сказать
   *       об этом. Причина машинная: `NO_WORKER`, `WEBRTC_FAILED`,
   *       `MODEL_NOT_ON_WORKER`, `GRANT_FAILED`, `SETTLE_*`…
   *
   * deps (все инъектируются — поэтому тест гоняет настоящую логику без браузера):
   *   webrtc  — window.TarNetWebRTC
   *   grant   — window.TarNetGrant (wrapper из app.js, сам берёт ключ и epoch)
   *   settle  — window.TarNetSettle
   */
  async function submitOverP2p(opts) {
    const o = opts || {};
    /* ДЕФОЛТЫ ИЗ `window`, А НЕ ПУСТОЙ ОБЪЕКТ.
     *
     * `deps` — шов для теста §72, но в браузере его никто не передаёт:
     * `app.js` зовёт `submitOverP2p({prompt, modelId, tier, …})`, а модули
     * уже лежат в `window` (их грузят тегами <script>: webrtc-client.js,
     * grant-sign.js/settle-client.js). Пока здесь стоял `o.deps || {}`,
     * настоящий вызов из интерфейса получал пустоту и отвечал
     * `NO_WEBRTC_MODULE` ещё до discover — P2P-ветка не могла сработать
     * ни разу с 2.29.37, а её откат на HTTP с `NO_WEBRTC_MODULE` читался
     * как «воркер не найден» и уводил диагностику в сеть вместо кода.
     * Порядок загрузки тегов значения не имеет: читаем в момент вызова. */
    const win = typeof window !== 'undefined' ? window : null;
    const deps = o.deps || {
      webrtc: win ? win.TarNetWebRTC : null,
      grant: win ? win.TarNetGrant : null,
      settle: win ? win.TarNetSettle : null,
    };
    const webrtc = deps.webrtc;
    const grantMod = deps.grant;
    const settle = deps.settle;

    if (!webrtc || typeof webrtc.connect !== 'function') return { ok: false, reason: 'NO_WEBRTC_MODULE' };
    if (!grantMod || typeof grantMod.signGrant !== 'function') return { ok: false, reason: 'NO_GRANT_MODULE' };
    if (!settle || typeof settle.runTask !== 'function') return { ok: false, reason: 'NO_SETTLE_MODULE' };

    const prompt = typeof o.prompt === 'string' ? o.prompt : '';
    if (!prompt) return { ok: false, reason: 'EMPTY_PROMPT' };
    /* Отказ ДО сети: 32 КиБ — предел кадра задачи, и узнать о нём после
     * открытия канала значит потратить соединение на заведомый отказ. */
    if (utf8len(prompt) > MAX_PROMPT_BYTES) {
      return { ok: false, reason: 'PROMPT_TOO_LARGE', detail: `${utf8len(prompt)} > ${MAX_PROMPT_BYTES}` };
    }

    const modelId = String(o.modelId || '');
    if (!modelId) return { ok: false, reason: 'NO_MODEL' };

    /* 1) Канал. `connect` сам ищет воркера по семейству, если адрес не задан:
     * повторять discover здесь значило бы сделать два поиска вместо одного. */
    const conn = await webrtc.connect({
      model: modelFamily(modelId),
      deviceClass: o.deviceClass,
      onState: o.onState,
    });
    if (!conn || conn.ok !== true) {
      const reason = (conn && conn.error) || 'WEBRTC_FAILED';
      logWarn(`[p2p-submit] канал не поднят: ${reason}`);
      return { ok: false, reason, detail: (conn && conn.detail) || '' };
    }
    const session = conn.session;
    const workerAddress = conn.workerAddress || null;

    try {
      /* 2) Модели — ДО гранта: `modelHash` берётся только отсюда. */
      const got = await fetchModels(session, o.modelsTimeoutMs);
      if (!got.ok) {
        logWarn(`[p2p-submit] список моделей не получен: ${got.error}`);
        /* Причина возвращается КАК ЕСТЬ (`MODELS_TIMEOUT`, `SEND_FAILED`).
         * Приписанный сверху префикс дал бы `MODELS_MODELS_TIMEOUT` —
         * строку-мутанта, которую в логе не найдёшь и не сопоставишь. */
        return { ok: false, reason: got.error || 'MODELS_FAILED', detail: 'кадр models не пришёл по каналу' };
      }
      const picked = pickModel(got.models, modelId);
      if (!picked.ok) {
        return { ok: false, reason: picked.error, detail: `модель ${modelId} не найдена у воркера` };
      }

      /* 3) Грант. `workerAddress` из `connect` — это адрес того, с кем канал
       * уже открыт; подписать право на «того, кого я вижу» и отправить его
       * другому значило бы получить E_WORKER_MISMATCH у воркера. */
      const signed = await grantMod.signGrant({
        modelId: picked.name,
        modelHash: picked.modelHash,
        maxTokens: Number(o.maxTokens) > 0 ? Number(o.maxTokens) : DEFAULT_MAX_TOKENS,
        workerAddress,
      });
      if (!signed || signed.ok !== true) {
        const reason = (signed && signed.error) || 'GRANT_FAILED';
        logWarn(`[p2p-submit] грант не подписан: ${reason}`);
        return { ok: false, reason: `GRANT_${reason}`, detail: (signed && signed.detail) || '' };
      }
      const grant = signed.grant;

      /* 4) Задача + приёмка. `httpFallback` НЕ передаём намеренно: ответ уже
       * посчитан воркером, и повторять его по HTTP значило бы заплатить дважды
       * за одну работу. Отсутствие отката возвращает `NO_HTTP_FALLBACK` —
       * это и есть сигнал вызывающему «теперь твой HTTP-путь», а не ошибка. */
      const res = await settle.runTask({
        session,
        grant,
        prompt,
        tier: o.tier || 'base',
        adapterId: o.adapterId,
        paymentMethod: o.paymentMethod,
        paymentMode: o.paymentMode,
        timeoutMs: o.timeoutMs,
        onState: o.onState,
        /* apiBase/fetchImpl пробрасываются ради теста (§72): без них
         * `postSettle` идёт на свой origin, и проверить платёж на
         * изолированном сервере было бы нечем. В браузере оба
         * не передаются — остаётся тот же origin и нативный fetch. */
        apiBase: o.apiBase,
        fetchImpl: o.fetchImpl,
      });

      if (!res || res.ok !== true) {
        /* Канал открылся, но задача не дошла или ответ не пришёл. Это НЕ
         * повод молчать: причина уходит наверх, вызывающий сделает HTTP. */
        return {
          ok: false,
          reason: (res && (res.reason || res.error)) || 'P2P_TASK_FAILED',
          detail: (res && res.detail) || '',
          workerAddress,
        };
      }

      /* Успех. Возвращаем в форме, которую уже умеет рисовать `app.js`:
       * `response` — текст, `receipt` — чек ЛЕДЖЕРА (не заявление воркера),
       * `breakdown` — разбивка денег из ответа settle. */
      const receiptLedge = res.receiptLedge || null;
      return {
        ok: true,
        via: 'p2p',
        settled: res.settled === true,
        status: res.status,
        text: res.text,
        response: res.text,
        receipt: receiptLedge,
        receiptClaim: res.receipt || null,
        breakdown: res.breakdown || null,
        grantTaskId: (grant && grant.taskId) || null,
        actionId: res.actionId || (grant && grant.taskId) || null,
        duplicate: Boolean(res.duplicate),
        queued: Boolean(res.queued),
        workerAddress,
        model: picked.name,
        dispatchedVia: 'p2p',
        settle: res.settle || null,
      };
    } finally {
      /* Канал закрываем ВСЕГДА: одна задача — одно соединение. Держать его
       * открытым «на следующий вопрос» значило бы гадать о времени жизни, а
       * воркер считает inFlight по живым каналам. */
      try { if (session && typeof session.close === 'function') session.close(); } catch (_e) { /* уже закрыт */ }
    }
  }

  const api = {
    submitOverP2p,
    fetchModels,
    pickModel,
    modelFamily,
    MAX_PROMPT_BYTES,
    DEFAULT_MAX_TOKENS,
    MODELS_TIMEOUT_MS,
  };

  if (typeof window !== 'undefined') window.TarNetP2PSubmit = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
