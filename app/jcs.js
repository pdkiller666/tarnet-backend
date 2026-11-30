/* JCS для браузера — ПОБАЙТОВО тот же канонизатор, что `../jcs.js`.
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ ФАЙЛ, ЕСЛИ ЕСТЬ КОРНЕВОЙ. Корневой `jcs.js` — CommonJS
 * (`module.exports`), а в PWA нет ни сборки, ни `require`. Отдать его как
 * `<script src="/jcs.js">` можно, но тогда один и тот же файл обязан жить
 * в двух местах раздачи, и расхождение появится при первой правке.
 *
 * ПОЧЕМУ ЭТО НЕ «ВТОРОЙ КАНОНИЗАТОР». Алгоритм скопирован дословно, а не
 * переписан «как понял»: те же правила сортировки ключей (по кодовым
 * единицам UTF-16, `sort()` без компаратора — `localeCompare` был бы
 * НЕВЕРЕН), тот же отказ на `NaN`/`Infinity`, то же выбрасывание полей с
 * `undefined`. Соблюдение доказывается не обещанием, а тестом §66
 * `test-dpouw.js`: он гоняет оба файла на одном наборе объектов и требует
 * совпадения байт. Если копия разойдётся с оригиналом, тест покраснеет.
 *
 * ЧТО ЭТО ЗАКРЫВАЕТ. Грант подписывается в браузере и проверяется в
 * воркере (Node). Подпись снимается с БАЙТОВ, поэтому канонизация на двух
 * сторонах обязана быть одна. До этого файла подписать грант из PWA было
 * нечем: `crypto.subtle.sign` есть, а строки, которую подписывать, — нет.
 */
(function () {
  'use strict';

  /* RFC 8785: порядок ключей — по кодовым единицам UTF-16. `sort()` без
   * компаратора сравнивает строки именно так. */
  function sortKeys(keys) {
    return keys.sort();
  }

  function canonicalize(value) {
    if (value === null) return 'null';

    const t = typeof value;
    if (t === 'boolean') return value ? 'true' : 'false';

    if (t === 'number') {
      /* RFC 8785 требует ECMAScript Number::toString — ровно его делает
       * `JSON.stringify`. Свой формат сломал бы подпись на числах вроде 1e21. */
      if (!Number.isFinite(value)) {
        throw new TypeError('JCS: NaN и Infinity не представимы в JSON');
      }
      return JSON.stringify(value);
    }

    if (t === 'string') return JSON.stringify(value);

    if (Array.isArray(value)) {
      /* `undefined` в массиве JSON.stringify отдаёт как `null` — повторяем,
       * чтобы канонизация не меняла смысл данных. */
      return '[' + value.map((v) => (v === undefined ? 'null' : canonicalize(v))).join(',') + ']';
    }

    if (t === 'object') {
      const keys = sortKeys(Object.keys(value).filter((k) => value[k] !== undefined));
      return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
    }

    /* Функции, символы, bigint: в JSON их нет. Молча пропустить значило бы
     * подписать объект, отличный от присланного. */
    throw new TypeError(`JCS: тип «${t}» не представим в JSON`);
  }

  function stringify(value) {
    return canonicalize(value);
  }

  const api = { canonicalize, stringify };
  if (typeof window !== 'undefined') window.TarNetJCS = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
