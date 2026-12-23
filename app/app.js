/* TarNet PWA — фронтенд без сборки и без зависимостей.
 *
 * ВАЖНО про поля: интерфейс показывает то, что реально отдаёт сервер.
 *   - /balance/:address   (не :worker — в ТЗ было иначе)
 *   - receipt.cwu / rewardTar / blockRewardTar / feeRewardTar / signature / signatureAlg
 *   - llm_mode — одно из worker | external_api | deterministic_fallback
 *   - llm_mode 'live_llm' НЕ существует: live_llm — это поле source у ответа
 *     модели, а не режим сети. В шапке показываем настоящий.
 */
'use strict';

const $ = (id) => document.getElementById(id);
const API = ''; // тот же origin: PWA раздаётся тем же сервером

/* ---------- Личность устройства и ключ подписи ----------
 * РАНЬШЕ адрес был 20 случайными байтами из localStorage — у него НЕ БЫЛО
 * приватного ключа, и подписать что-либо от его имени было невозможно.
 * Поэтому привязка устройства не могла быть аутентифицирована, и любой, кто
 * знал адрес, привязывал его к себе.
 *
 * ТЕПЕРЬ адрес выводится из настоящего ключа Ed25519:
 *     0x + sha256(SPKI-DER публичного ключа)[0..40]
 * Это ТА ЖЕ формула, что в server.js и identity.js (сходимость проверена
 * запуском: браузерный ключ → тот же адрес, подпись проходит серверный
 * verifyPayload). Приватный ключ на сервер не уходит: отправляется лишь
 * публичный.
 *
 * ГДЕ ЛЕЖИТ ПРИВАТНЫЙ КЛЮЧ (с 2.17.17). В IndexedDB, объектом CryptoKey с
 * `extractable: false`. Раньше он лежал в localStorage строкой PKCS#8, то есть
 * был извлекаемым: любой XSS выгребал `tarnet.identity.v1` и уносил ключ с
 * собой — вместе с адресом и правом подписывать что угодно от имени
 * устройства, уже на чужой машине. Неизвлекаемый ключ так унести нельзя:
 * `exportKey` на нём отвечает `InvalidAccessError` (проверено запуском), и
 * скопировать материал нечем. Подписывать им по-прежнему можно —
 * `crypto.subtle.sign` работает, и публичная часть экспортируется свободно.
 *
 * ЧЕГО ЭТО НЕ ДАЁТ, и делать вид, что даёт, я не буду: XSS на этой же
 * странице всё ещё может ПОПРОСИТЬ подпись через `crypto.subtle.sign` — ключ
 * неизвлекаемый, но не «неиспользуемый». Закрыт именно ВЫНОС ключа: украсть
 * его и подписывать позже, офлайн, с другого устройства — нельзя.
 *
 * Цена перехода: CryptoKey переживает перезагрузку только в IndexedDB. В
 * localStorage остаются адрес и публичный ключ — этого хватает, чтобы
 * показать аккаунт, но не подписать.
 * ЧЕГО ЭТО СТОИТ, и я это не скрываю: у адреса меняется значение, поэтом
 * старый демо-адрес теряет роль текущего. Его баланс — демо-начисления,
 * распоряжаться ими было нельзя и раньше (ключа не существовало). Старый
 * адрес сохраняется отдельно, чтобы интерфейс мог его показать.
 *
 * Edge: WebCrypto Ed25519 есть не везде (Safari < 17). Тогда identity()
 * возвращает null, и PWA работает в старом режиме «только чтение»: привязка
 * с подписью недоступна, но остальное живо. Молча подсовывать фейковую
 * подпись нельзя — это было бы хуже отсутствия функции. */
const LS_IDENTITY = 'tarnet.identity.v1';
const LS_LEGACY_ADDR = 'tarnet.address';

/* DER-префиксы Ed25519, RFC 8410 — те же, что в identity.js и agents.js.
 * Нужны, чтобы импортировать seed стандартным PKCS8 и получить из него
 * публичный ключ как SPKI. Ничего не вычисляется: префиксы фиксированы. */
const PKCS8_ED25519_PREFIX = idFromHex('302e020100300506032b657004220420');
const SPKI_ED25519_PREFIX = idFromHex('302a300506032b6570032100');

function idToB64(buf) {
  let s = '';
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s);
}
function idFromB64(str) {
  const s = atob(str);
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}
function idHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function idB64Url(bytes) {
  return idToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function idFromHex(hex) {
  const s = String(hex).trim().replace(/^0x/, '');
  if (!/^[0-9a-fA-F]+$/.test(s) || s.length % 2) {
    throw new Error('seed: ожидается hex-строка чётной длины');
  }
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function randomSeedHex() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return idHex(b);
}

/* Адрес из SPKI-DER — ровно как на сервере. Вынесено отдельно, чтобы
 * сходимость можно было проверить одной функцией. */
async function addressFromSpki(spkiDer) {
  const digest = await crypto.subtle.digest('SHA-256', spkiDer);
  return '0x' + idHex(digest).slice(0, 40);
}

/* Вывод ключа устройства из 32-байтного seed (2.31.5).
 *
 * ЗАЧЕМ. До 2.31.5 ключ создавался случайным generateKey(): seed'а у него
 * нет, и выгрузить его нельзя — значит, резервную копию сделать нечем, и
 * очистка кэша теряет кошелёк безвозвратно. Теперь новая личность выводится
 * из seed, а seed сохраняется рядом: его можно выгрузить в файл и восстановить.
 *
 * Ключ остаётся `extractable: false` (2.17.17 не отменён): подписывать им
 * можно, `exportKey` на нём по-прежнему отвечает InvalidAccessError. Публичный
 * ключ считается вендорным noble из seed, а не выпрашивается экспортом. */
async function deriveDeviceKeyFromSeed(seedHex) {
  const seed = idFromHex(seedHex);
  if (seed.length !== 32) throw new Error('seed: нужно ровно 32 байта');
  const ed = globalThis.TarnetEd25519;
  if (!ed || typeof ed.getPublicKeyAsync !== 'function') {
    throw new Error('нет /app/vendor/ed25519.js: публичный ключ не вычислить (ключ при этом не тронут)');
  }
  const privKey = await crypto.subtle.importKey(
    'pkcs8', concatU8(PKCS8_ED25519_PREFIX, seed), { name: 'Ed25519' }, false, ['sign'],
  );
  const rawPub = new Uint8Array(await ed.getPublicKeyAsync(seed));
  const pubSpki = concatU8(SPKI_ED25519_PREFIX, rawPub);
  const address = await addressFromSpki(pubSpki);
  return { privKey, pubSpki, address, seed };
}

let IDENTITY = null;      // { address, privKey, pubSpki } — privKey только в памяти
let ADDR = '';            // адрес аккаунта; заполняется после identity()
let LEGACY_ADDR = null;   // старый демо-адрес, только для показа

/* ---------- Хранилище ключа: IndexedDB ----------
 * Неизвлекаемый CryptoKey нельзя выгрузить в строку, а localStorage умеет
 * хранить только строки. IndexedDB умеет хранить объекты (structured clone),
 * и CryptoKey переживает там перезагрузку, не теряя флаг `extractable: false`.
 * Поэтому ключ живёт здесь, а в localStorage остаются адрес и публичный ключ. */
const IDB_NAME = 'tarnet-identity';
const IDB_STORE = 'keys';
const IDB_RECORD = 'device';

function idbOpen() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) return reject(new Error('IndexedDB недоступен'));
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB не открылась'));
  });
}

async function idbGet() {
  const db = await idbOpen();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_RECORD);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } finally { db.close(); }
}

async function idbPut(rec) {
  const db = await idbOpen();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(rec, IDB_RECORD);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('запись отклонена'));
      tx.onabort = () => reject(tx.error || new Error('запись отменена'));
    });
  } finally { db.close(); }
}

/* Запись «чем является этот аккаунт» без приватного ключа. Адрес и публичный
 * ключ не секрет: адрес и так виден в цепочке, публичный ключ уходит на сервер
 * при регистрации. */
function rememberAddress(address, pubSpki) {
  let prev = null;
  try { prev = JSON.parse(localStorage.getItem(LS_IDENTITY) || 'null'); } catch (_e) { prev = null; }
  localStorage.setItem(LS_IDENTITY, JSON.stringify({
    address,
    pub: idToB64(pubSpki),
    createdAt: prev?.createdAt || new Date().toISOString(),
  }));
}

/** Загружает или создаёт личность устройства. Возвращает адрес или null. */
async function ensureIdentity() {
  try {
    if (!crypto?.subtle) return null;

    /* 1. Ключ уже в IndexedDB — обычный путь после первого открытия. */
    const rec = await idbGet().catch((e) => {
      console.warn('IndexedDB недоступна:', e.message);
      return null;
    });
    if (rec?.privKey) {
      const pubSpki = rec.pubSpki;
      const address = await addressFromSpki(pubSpki);
      /* `seedHex` есть только у личностей 2.31.5+. У старых случайных ключей
       * его нет — и быть не может: seed не существовал. Это не ошибка: такой
       * ключ просто не подлежит бэкапу, и UI честно об этом скажет. */
      IDENTITY = { address, privKey: rec.privKey, pubSpki, seedHex: rec.seedHex || null };
      rememberAddress(address, pubSpki);
      return address;
    }

    /* 2. Миграция с прежнего хранилища. Ключ лежал в localStorage строкой
     * PKCS#8 — то есть был извлекаемым. Импортируем его СРАЗУ как
     * неизвлекаемый (`extractable=false`), кладём в IndexedDB и только после
     * успешной записи стираем строку из localStorage. Порядок именно такой:
     * при обратном порядке сбой IndexedDB оставил бы пользователя без ключа. */
    const saved = localStorage.getItem(LS_IDENTITY);
    if (saved) {
      const o = JSON.parse(saved);
      const pubSpki = idFromB64(o.pub);
      const address = await addressFromSpki(pubSpki);

      if (o.priv) {
        const privKey = await crypto.subtle.importKey(
          'pkcs8', idFromB64(o.priv), { name: 'Ed25519' }, false, ['sign'],
        );
        let migrated = false;
        try {
          await idbPut({ privKey, pubSpki, address });
          /* Строка с приватным ключом больше не нужна и опасна: на этом же
           * шаге она уходит из localStorage. Публичная часть остаётся. */
          rememberAddress(address, pubSpki);
          migrated = true;
          console.info('ключ перенесён в IndexedDB как неизвлекаемый');
        } catch (e) {
          /* IndexedDB не приняла запись — оставляем старую запись нетронутой,
           * иначе аккаунт был бы потерян молча. Работаем как раньше. */
          console.warn('перенос ключа не удался, остаётся прежнее хранилище:', e.message);
        }
        IDENTITY = { address, privKey, pubSpki };
        if (migrated) return address;
      }
      /* Адрес пересчитываем, а не берём из записи: если формула когда-нибудь
       * изменится, сохранённый адрес разойдётся с ключом, и подпись перестанет
       * сходиться. Пересчёт делает хранилище проверяемым. */
      if (!IDENTITY.privKey) return null;
      rememberAddress(address, pubSpki);
      return address;
    }

    /* 3. Новая личность (с 2.31.5 — ВЫВОДИМАЯ из seed).
     *
     * Почему больше не `generateKey()`. Случайный ключ неизвлекаем и потому
     * невосстановим: резервную копию сделать нечем, очистка кэша теряет
     * кошелёк. Поэтому сначала берём 32 случайных байта (seed) и выводим ключ
     * из них. Ключ всё так же `extractable: false` — подписывать можно,
     * выгрузить нельзя; наружу (и в файл бэкапа) идёт seed, не ключ.
     *
     * Если vendor-скрипт ed25519 недоступен, ВЫВОД невозможен — тогда честно
     * отказываемся создавать личность, а не подсовываем ключ без бэкапа:
     * молча выдать невосстановимый ключ после этой правки значило бы сделать
     * вид, что проблема решена. */
    const seedHex = randomSeedHex();
    const kp = await deriveDeviceKeyFromSeed(seedHex);
    const { privKey, pubSpki, address } = kp;
    const rawPub = new Uint8Array(pubSpki).slice(new Uint8Array(pubSpki).length - 32);

    /* Ключ и seed обязаны попасть в хранилище ДО того, как ими начали
     * пользоваться: иначе после перезагрузки аккаунт оказался бы недоступен,
     * а адрес на сервере — уже зарегистрирован. */
    try {
      await idbPut({ privKey, pubSpki, address, seedHex });
    } catch (e) {
      console.warn('IndexedDB не приняла ключ — работа только на чтение:', e.message);
      return null;
    }
    rememberAddress(address, pubSpki);
    IDENTITY = { address, privKey, pubSpki, seedHex };

    /* Регистрируем публичный ключ на сервере: без него сервер нечем проверять
     * подпись и отвечает 403. Приватный ключ не отправляется никогда. */
    try {
      await call('/id/register', { method: 'POST', body: { pubkey: idHex(rawPub) } });
    } catch (e) {
      console.warn('публичный ключ не зарегистрирован:', e.message);
    }
    return address;
  } catch (e) {
    console.warn('identity недоступна:', e.message);
    return null;
  }
}

/* ---------- Резервная копия ключа устройства (2.31.5) ----------
 *
 * ЧТО ИМЕННО КОПИРУЕТСЯ. Не приватный ключ (его нельзя выгрузить), а seed,
 * из которого он выведен. Файл содержит seed открытым hex'ом — это по сути
 * сам ключ, поэтому его надо держать в тайне, как пароль. В формате прямо
 * написано, что это секрет, чтобы человек не хранил файл где попало.
 *
 * ПОЧЕМУ JSON, А НЕ ЧИСТЫЙ HEX. Чистый seed нельзя отличить от случайного
 * текста: ни адрес, ни версия формата не проверяются, и восстановление из
 * чужого или обрезанного файла прошло бы молча. С конвертом мы проверяем
 * формат, версию и — главное — что выведенный адрес совпал с сохранённым. */
const BACKUP_FORMAT = 'tarnet-device-key-backup';
const BACKUP_VERSION = 1;

function buildBackupPayload() {
  if (!IDENTITY?.seedHex) return null;
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    address: IDENTITY.address,
    seedHex: IDENTITY.seedHex,
    note: 'СЕКРЕТ: этот файл восстанавливает доступ к кошельку. Храните как пароль, не пересылайте.',
  };
}

/* Скачать резервную копию. Возвращает { ok, reason } и ничего не бросает:
 * вызывающий — обработчик кнопки, а не библиотека. */
function downloadKeyBackup() {
  const payload = buildBackupPayload();
  if (!payload) {
    return { ok: false, reason: 'NO_SEED' };
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  /* Имя файла с адресом в хвосте: два бэкапа разных кошельков не должны
   * перетереть друг друга в папке «Загрузки» и не должны выглядеть одинаково. */
  a.href = url;
  a.download = `tarnet-key-${payload.address.slice(2, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  /* Освобождаем URL чуть позже: Safari иногда отменяет уже начатую загрузку,
   * если отозвать blob-URL синхронно в том же тике. */
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return { ok: true, address: payload.address };
}

/* Разбор и проверка файла бэкапа. Отдельно от записи, чтобы это можно было
 * прогнать в тесте без DOM: чистый разбор -> вывод ключа -> сверка адреса. */
async function parseKeyBackup(text) {
  let o;
  try { o = JSON.parse(text); } catch (_e) { throw new Error('это не файл резервной копии (не JSON)'); }
  if (!o || o.format !== BACKUP_FORMAT) throw new Error('не файл резервной копии TarNet');
  if (Number(o.version) > BACKUP_VERSION) throw new Error('файл новее этой версии приложения');
  const seedHex = String(o.seedHex || '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(seedHex)) throw new Error('в файле нет корректного seed (64 hex-символа)');
  const derived = await deriveDeviceKeyFromSeed(seedHex);
  /* Сверка адреса — не паранойя: так мы ловим и обрезанный файл, и ручную
   * правку seed'а, и будущее изменение формулы адреса, которое иначе тихо
   * уехало бы в другой кошелёк. */
  if (o.address && String(o.address).toLowerCase() !== derived.address.toLowerCase()) {
    throw new Error('seed не совпал с адресом в файле — файл повреждён');
  }
  return { seedHex, address: derived.address, privKey: derived.privKey, pubSpki: derived.pubSpki };
}

/* Записать разобранный бэкап в IndexedDB и применить в текущей сессии.
 * Вынесено из обработчика файла, чтобы проверка шла ДО любой записи. */
async function applyKeyBackup(parsed) {
  await idbPut({ privKey: parsed.privKey, pubSpki: parsed.pubSpki, address: parsed.address, seedHex: parsed.seedHex });
  IDENTITY = { address: parsed.address, privKey: parsed.privKey, pubSpki: parsed.pubSpki, seedHex: parsed.seedHex };
  rememberAddress(parsed.address, parsed.pubSpki);
  return parsed.address;
}

/** Подпись строки вида `scope:owner:device:nonce`. null — ключа нет. */
async function signLink(scope, owner, device, nonce) {
  if (!IDENTITY?.privKey) return null;
  const payload = [scope, owner.toLowerCase(), device.toLowerCase(), nonce].join(':');
  const sig = await crypto.subtle.sign(
    { name: 'Ed25519' }, IDENTITY.privKey, new TextEncoder().encode(payload),
  );
  return idToB64(sig);
}

/** Подпись для выпуска кода привязки (2.18.0): `link-code:owner:nonce`.
 * Отдельная функция, а не signLink с пустым device: там строка была бы
 * `link-code:owner::nonce` с двойным двоеточием, и серверная проверка
 * ожидала бы другой текст. Расхождение строки и проверки — это не
 * косметика, а несовпадение подписи без понятной ошибки. */
async function signLinkCode(owner, nonce) {
  if (!IDENTITY?.privKey) return null;
  const payload = ['link-code', owner.toLowerCase(), nonce].join(':');
  const sig = await crypto.subtle.sign(
    { name: 'Ed25519' }, IDENTITY.privKey, new TextEncoder().encode(payload),
  );
  return idToB64(sig);
}

/* Старый демо-адрес — только на случай, когда WebCrypto Ed25519 недоступен
 * (Safari < 17). Тогда PWA остаётся читалкой: подписи нет, привязка получит
 * 403 от сервера. Возвращать фейковый ключ вместо неё было бы обманом. */
function legacyDeviceAddress() {
  let a = localStorage.getItem(LS_LEGACY_ADDR);
  if (!a || !/^0x[0-9a-f]{40}$/.test(a)) {
    const bytes = new Uint8Array(20);
    crypto.getRandomValues(bytes);
    a = '0x' + idHex(bytes);
    localStorage.setItem(LS_LEGACY_ADDR, a);
  }
  return a;
}

/** Новый одноразовый nonce. Формат совпадает с LINK_NONCE_RE на сервере. */
function makeNonce() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return idB64Url(b);
}

/* ---------- TaskGrant: право клиента положить задачу в канал (2.29.28) ----------
 *
 * ЧТО ЭТО ЗАКРЫВАЕТ. До этой правки воркер умел ПРОВЕРЯТЬ грант
 * (`p2p-node/task-grant.js`, покрыт §64 `test-dpouw.js`), а браузер не умел
 * его ВЫПИСАТЬ: `crypto.subtle.sign` есть, а канонической строки нет, потому
 * что в PWA не было JCS. Половина Этапа 10 (транспорт) стояла без второй
 * половины (право на задачу) — `{type:'task'}` отправить было нечем.
 *
 * ГДЕ ЛОГИКА. Не здесь. Сборка полей и подпись живут в `/app/grant-sign.js`
 * по одной причине: эта функция обязана сойтись байт в байт с воркером, а
 * `app.js` — 3900 строк с DOM, которые нельзя выполнить в `test-dpouw.js`,
 * не поднимая страницу. Логика в файле, который тест грузит `require`'ом,
 * проверяется; логика в `app.js` — только «выглядит правильно».
 *
 * РОЛЬ ЭТОГО БЛОКА. Мост между ключом и модулем. Ключ — неизвлекаемый
 * `CryptoKey` в IndexedDB, он доступен только здесь (`IDENTITY`), и наружу
 * не отдаётся никогда: наружу уходит подписанный объект. Плюс номер эпохи
 * с сервера: `GENESIS_TS`/`EPOCH_DURATION_SEC` — серверные константы, и
 * браузер, считающий эпоху по своей копии, разошёлся бы после правки конфига.
 */
let GRANT_EPOCH = { value: 0, at: 0 };
async function currentEpoch() {
  if (Date.now() - GRANT_EPOCH.at < 60000 && GRANT_EPOCH.value > 0) return GRANT_EPOCH.value;
  try {
    const res = await fetch('/health');
    const json = await res.json();
    const idx = json && json.epoch && Number(json.epoch.index);
    if (Number.isFinite(idx) && idx >= 0) {
      GRANT_EPOCH = { value: idx, at: Date.now() };
      return idx;
    }
  } catch (_e) { /* сеть недоступна — отдадим 0, воркер примет по монотонности */ }
  return GRANT_EPOCH.value || 0;
}

/** Подписать грант ключом устройства. Вся проверка формы и JCS — в модуле. */
async function signGrant(args) {
  const a = args || {};
  if (!IDENTITY || !IDENTITY.privKey) {
    return { ok: false, error: 'NO_KEY', detail: 'ключ устройства недоступен (IndexedDB или WebCrypto Ed25519)' };
  }
  const mod = window.TarNetGrantSign;
  if (!mod) return { ok: false, error: 'NO_GRANT_MODULE', detail: 'не загружен /app/grant-sign.js' };
  const epoch = a.epoch != null ? Number(a.epoch) : await currentEpoch();
  return mod.signGrant({
    taskId: a.taskId,
    modelId: a.modelId,
    modelHash: a.modelHash,
    maxTokens: a.maxTokens,
    clientAddress: IDENTITY.address,
    clientPubkey: mod.rawPubHexFromSpki(IDENTITY.pubSpki),
    workerAddress: a.workerAddress,
    epoch,
    nonce: a.nonce,
    privateKey: IDENTITY.privKey,
  });
}

window.TarNetGrant = {
  signGrant,
  currentEpoch,
  get address() { return IDENTITY ? IDENTITY.address : null; },
  get ready() { return !!(IDENTITY && IDENTITY.privKey && window.TarNetJCS && window.TarNetGrantSign); },
};

/* Старый демо-адрес сохраняем только для показа: молча стирать данные,
 * которые человек видел на экране, нельзя. */
(function rememberLegacy() {
  const old = localStorage.getItem(LS_LEGACY_ADDR);
  if (old && /^0x[0-9a-f]{40}$/.test(old)) LEGACY_ADDR = old;
})();

/* ---------- HTTP с человеческими ошибками ----------
 * 429 здесь не «ошибка сети», а рабочее состояние: лимиты включены
 * намеренно. Но лимитов ЧЕТЫРЕ класса с разными числами — чтение 300/мин,
 * опрос воркера 240, синхронизация чата 120, запись 10. Поэтому текст берём
 * с сервера, а не печатаем своё число: зашитая цифра однажды уже соврала и
 * увела поиск причины не туда.
 */
async function call(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(API + path, {
    method: opts.method || 'GET',
    headers: Object.keys(headers).length ? headers : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_e) { data = text; }

  if (res.status === 429) {
    /* Текст берём с сервера, если он есть.
     *
     * Раньше здесь была зашита строка «лимит 10 в минуту на IP» — и она
     * врала в трёх случаях из четырёх: у чтения 300/мин, у опроса воркера
     * 240, у синхронизации чата 120. Хуже того — по ней искали причину не
     * там: человек видел «10 в минуту», хотя его бюджет съел не инференс,
     * а `/models` и `/receipt/verify`, попавшие в strict по ошибке
     * классификации. Сервер присылает готовые `message`, `class` и `limit`;
     * подставлять свои числа вместо них — значит спорить с единственным
     * источником истины о собственных лимитах. */
    const wait = data?.retryAfterSec ?? 60;
    const srvMsg = typeof data?.message === 'string' && data.message.trim() ? data.message.trim() : '';
    const err = new Error(srvMsg || `Слишком много запросов. Подождите ${wait} с.`);
    err.code = 'RATE_LIMIT';
    err.retryAfter = wait;
    err.rateClass = data?.class || null;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(data?.error || data?.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const fmt = (n, d = 6) => (Number(n) || 0).toFixed(d);

/* Цена одного вызова при оплате из внутреннего баланса TAR.
 *
 * Зеркалит `ORCHESTRATION_FEE_TAR` из `config.js:38`. `/config` эту цифру
 * наружу не отдаёт (там только `fee.protocol/burn/treasury/loraRoyalty`),
 * а выводить её «на глаз» в подписи нельзя: человек считает деньги, и
 * подпись обязана совпадать со списанием. При смене ставки правится здесь
 * И в `config.js` — расхождение видно по тексту ниже.
 *
 * НЕ BYOK -ставка: та (0.0005 → 0.0001) живёт в Tier 6 и ждёт ONNX. */
const TAR_UTIL_FEE = 0.0005;

/* Последний прочитанный баланс. `null` = ещё не знаем (запрос не пришёл
 * или упал сетью). Отличать «баланс неизвестен» от «баланс 0» обязательно:
 * во втором случае галочку надо гасить, в первом — не врать про нехватку. */
let TAR_BALANCE = null;
const short = (a) => (a ? `${a.slice(0, 8)}…${a.slice(-6)}` : '—');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

/* ---------- Вкладки ---------- */
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => {
      t.classList.toggle('active', t === tab);
      t.setAttribute('aria-selected', String(t === tab));
    });
    const name = tab.dataset.tab;
    $('tab-chat').hidden = name !== 'chat';
    $('tab-devices').hidden = name !== 'devices';
    /* Панель агентов есть в разметке всегда; её содержимым владеет
     * agents.js. Прячем здесь, а событием ниже сообщаем, что пора грузить
     * данные — иначе вкладка открывалась бы пустой до первого клика. */
    if ($('tab-agents')) $('tab-agents').hidden = name !== 'agents';
    /* Панель «Знания» (2.29.5). Модуль RAG объявлен после app.js, поэтому
     * здесь только показываем/прячем; содержимое рисует сам knowledge.js
     * при своём init(). Проверка на наличие — чтобы отсутствие файла не
     * ломало переключение всех остальных вкладок. */
    if ($('tab-knowledge')) $('tab-knowledge').hidden = name !== 'knowledge';
    if (name === 'knowledge') {
      const kb = window.TarNetKnowledge;
      if (kb && typeof kb.renderList === 'function') kb.renderList();
      refreshKbCounter();
    }
    if (name === 'devices') { refreshBalance(); refreshFaucet(); refreshCrossCompute(); refreshEarn(true); }
    document.dispatchEvent(new CustomEvent('tarnet:tab', { detail: name }));
  });
});

/* ---------- Баннер статуса воркера ----------
 * Задача баннера: предупредить ДО первого вопроса, что ответ даст
 * демо-обработчик. Пока ПК спит, /inference молча уходит в
 * deterministic_fallback — по ответу это почти незаметно.
 *
 * Источник правды тот же, что у /inference: llm_mode и active_workers из
 * /health. /worker/status нужен только за именем модели: в /health его нет.
 *
 * Про «Ваш ПК»: браузер не может доказать связь с ПК. Адрес PWA — локальный
 * случайный кошелёк, а воркер на ПК регистрируется своим адресом из своего
 * кошелька, и presence пишет только /worker/poll. Поэтому «ваш» пишем лишь
 * когда наш адрес реально в списке присутствия; иначе честно говорим про
 * сеть и число воркеров, а не выдаём чужой ПК за свой.
 */
const MODES = {
  worker: '🖥 домашний воркер подключён',
  external_api: '☁️ внешний API',
  deterministic_fallback: '🧪 демо-режим: нет активных воркеров',
};

let bannerTimer = null;

/* Баннер больше не живёт в центре экрана: подробный текст ушёл в sr-only
 * (его читает скринридер), а в шапке осталась точка с ореолом.
 *
 * Поэтому className собирается ЧЕРЕЗ эту функцию, а не присваивается
 * целиком. Прямое `box.className = 'banner offline'` стёрло бы sr-only,
 * и подробный баннер снова всплыл бы в центре сцены — ровно то, что
 * убирали. Одно место присваивания вместо четырёх по функции. */
function setBannerState(box, state) {
  box.className = `banner sr-only ${state}`;
}

/* Статус в шапке: state — те же четыре значения, что у баннера
 * (online / online-other / offline / unknown), чтобы не держать два
 * независимых словаря состояний, которые разъедутся при первой правке. */
const NET_LABEL = {
  online: 'сеть активна',
  'online-other': 'сеть активна',
  offline: 'ваш ПК не в сети',
  unknown: 'сервер недоступен',
};
function setNetStatus(state) {
  const box = $('netStatus');
  const label = $('netText');
  if (!box) return;
  box.dataset.state = state;
  if (label) label.textContent = NET_LABEL[state] || state;
}

/* Private Swarm требует ДВУХ живых воркеров: две задачи на один промпт уходят
 * разным адресам, и одному узлу отдать обе значило бы выстроить очередь на
 * одном ПК и назвать это параллелью.
 *
 * При меньшем числе галочка гасится, а не просто игнорируется при отправке:
 * видимая, но не работающая настройка — обещание, которого код не выполнит.
 * `checked` снимается вместе с `disabled`, иначе после включения второго
 * воркера остался бы включённый флажок, которого человек не ставил. */
function syncSwarmGate(activeWorkers) {
  const el = $('swarmMode');
  if (!el) return;
  const n = Number(activeWorkers) || 0;
  const enough = n >= 2;
  el.disabled = !enough;
  if (!enough && el.checked) el.checked = false;
  const label = $('swarmModeLabel');
  if (label) {
    label.textContent = enough
      ? 'Private Swarm — две модели параллельно, ответ берётся от первой'
      : 'Private Swarm — нужны два воркера в сети (сейчас меньше)';
  }
  /* Синтез живёт ТОЛЬКО внутри Swarm: он сравнивает два ответа, а без
   * параллели сравнивать нечего. Поэтому галочка синтеза зависит от двух
   * условий сразу — хватает узлов И включён сам Swarm. Погашенная галочка
   * без объяснения читалась бы как поломка интерфейса. */
  syncSynthesisGate(enough);
  /* Плашка отвечает на вопрос «работает ли рой СЕЙЧАС», а не «что делает
   * галочка». Сервер уже называет причину отказа (`swarm.reason`), и
   * повторять здесь только «недоступно» значило бы заставлять человека
   * сверять число узлов глазами по списку воркеров ниже. */
  const badge = $('swarmBadge');
  if (badge) {
    /* Склонение считаем по-русски: «2 узла», «5 узлов». Подстановка
     * «узлов» везде читалась бы как машинный текст ровно там, где человек
     * решает, включать режим или нет. */
    const mod10 = n % 10;
    const mod100 = n % 100;
    const word = (mod10 === 1 && mod100 !== 11) ? 'узел'
      : (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) ? 'узла'
        : 'узлов';
    badge.hidden = false;
    badge.dataset.state = enough ? 'on' : 'off';
    badge.textContent = enough
      ? `Swarm Mode: ${n} ${word} — параллельно`
      : (n === 0
        ? 'Swarm Mode недоступен: нет узлов — подключите свой ПК (reason: no_workers)'
        : `Swarm Mode недоступен: нужен второй узел (сейчас ${n})`);
  }
}

/* Галочка синтеза зависит от двух условий: хватает узлов И включён Swarm.
 *
 * Почему отдельная функция, а не строка внутри `syncSwarmGate`: состояние
 * меняется двумя разными событиями — пришёл ответ `/health` (узлов стало
 * больше или меньше) или человек поставил галочку Swarm. Одна функция на
 * два триггера; размазанная копия разошлась бы при первой же правке.
 *
 * `swarmEnabled` передаётся явно, а не читается из DOM: при первом
 * обновлении баннера галочка ещё не тронута человеком, и `checked` в этот
 * момент не значит «Swarm включён сознательно». */
function syncSynthesisGate (enoughWorkers = null, swarmEnabled = null) {
  const synth = $('swarmSynthesis');
  if (!synth) return;

  const swarmEl = $('swarmMode');
  const hasNodes = enoughWorkers == null
    ? (swarmEl ? !swarmEl.disabled : false)
    : Boolean(enoughWorkers);
  const swarmOn = swarmEnabled == null
    ? Boolean(swarmEl && swarmEl.checked)
    : Boolean(swarmEnabled);

  const allowed = hasNodes && swarmOn;
  synth.disabled = !allowed;
  /* Снимаем галочку вместе с гашением. Иначе после выключения Swarm в
   * DOM остался бы включённый флажок синтеза, и при следующем включении
   * Swarm человек получил бы режим, которого не выбирал. */
  if (!allowed && synth.checked) synth.checked = false;

  const label = $('swarmSynthesisLabel');
  if (label) {
    label.textContent = allowed
      ? 'Swarm Synthesis — дождаться обоих ответов и выбрать лучший'
      : (hasNodes
        ? 'Swarm Synthesis — доступно при включённом Private Swarm'
        : 'Swarm Synthesis — нужны два воркера в сети');
  }
}

/* Человек включил или выключил Swarm — синтез обязан отреагировать сразу.
 * Без этого слушателя галочка синтеза осталась бы погашенной до
 * следующего опроса `/health`, то есть до 15 секунд, и выглядела бы
 * сломанной ровно в момент, когда её ищут. */
$('swarmMode')?.addEventListener('change', () => syncSynthesisGate());

/* Сменился ли КЛАСС «есть воркеры / нет воркеров». Только этот переход
 * требует пересборки списка моделей: внутри одного класса набор мог
 * поменяться, но дёргать /models на каждом тике нельзя (лимит).
 * prev === null означает «первое наблюдение» — стартовый loadModels() уже
 * собрал список, и повторять его здесь незачем. */
function workerClassChanged(prev, next) {
  return prev !== null && (prev === 0) !== (next === 0);
}

/* Пересборка списка моделей без наложения. loadModels() сам возвращает прежний
 * выбор через prev/MODEL_INFO, поэтому повторный вызов не сбрасывает модель
 * на «авто». catch() здесь — страховка от unhandled rejection: loadModels()
 * свои ошибки уже гасит внутри. */
function scheduleModelsRefresh() {
  if (modelsRefreshPending) return;
  modelsRefreshPending = true;
  Promise.resolve(loadModels())
    .catch(() => {})
    .finally(() => { modelsRefreshPending = false; });
}

async function refreshWorkerBanner() {
  const box = $('workerBanner');
  const text = $('workerBannerText');
  const howto = $('workerHowto');

  let health;
  try {
    health = await call('/health');
  } catch (e) {
    /* Сервер молчит — это не «ПК не в сети». Врать в обе стороны нельзя. */
    box.hidden = false;
    setBannerState(box, 'unknown');
    setNetStatus('unknown');
    howto.hidden = true;
    /* Сбрасываем, а не оставляем прошлое значение: иначе сайдбар вечно
     * показывал бы «воркеров: 1» от последнего удачного опроса — и именно
     * в тот момент, когда сервер молчит, это читалось бы как факт. */
    lastHealth = null;
    paintNetworkStatus();
    text.textContent = e.code === 'RATE_LIMIT'
      ? '⏳ Лимит запросов — статус воркера обновится через минуту'
      : '⚠️ Сервер недоступен — статус воркера неизвестен';
    return;
  }

  const active = Number(health.active_workers ?? 0);
  const mode = health.llm_mode || 'unknown';
  $('modeLine').textContent = `${MODES[mode] || mode} · воркеров: ${active}`;
  syncSwarmGate(active);

  /* Воркер мог подключиться УЖЕ ПОСЛЕ открытия страницы: тогда стартовый
   * loadModels() собрал пустой селект, и в нём висело «нет доступных
   * моделей» до перезагрузки вкладки. Пересобираем список ровно на переходе
   * 0↔N — и при появлении воркера, и при его отключении (иначе в селекте
   * остался бы протухший набор моделей вместо причины). */
  if (workerClassChanged(lastWorkerCount, active)) scheduleModelsRefresh();
  lastWorkerCount = active;

  /* Сайдбар берёт число воркеров отсюда, а не своим запросом: /health уже
   * получен, и второй запрос ради той же цифры — лишний трафик на лимит. */
  lastHealth = health;
  paintNetworkStatus();

  if (mode === 'deterministic_fallback' || active === 0) {
    box.hidden = false;
    setBannerState(box, 'offline');
    setNetStatus('offline');
    howto.hidden = false;
    text.textContent = '⚠️ Ваш ПК не в сети. Ответы генерируются демо-обработчиком.';
    return;
  }

  /* Имя модели и «это точно мой ПК?» — только из присутствия воркеров. */
  let model = null;
  let mine = false;
  try {
    const ws = await call('/worker/status');
    const list = Array.isArray(ws.workers) ? ws.workers : [];
    /* Список живых воркеров кладём в общую переменную: по нему подписывается
     * запрос /inference (2.29.30). Второй запрос ради того же списка — это
     * лишний трафик в лимит, а данные уже здесь. */
    LIVE_WORKERS = list;
    const me = ADDR.toLowerCase();
    mine = list.some((w) => String(w.workerAddress).toLowerCase() === me);
    model = (list.find((w) => w.model) || {}).model || null;

    /* Привязанные ПК тоже «свои». Без этого шага Device Pairing был бы
     * мёртвым механизмом: адрес привязан, сервер о нём знает, а баннер
     * продолжал бы писать «ваш ПК не среди них» — ровно то, от чего
     * привязку и делали. */
    if (!mine) {
      try {
        const links = await call(`/devices/${ADDR}`);
        const linked = (links.devices || [])
          .filter((d) => d.online)
          .map((d) => String(d.deviceAddress).toLowerCase());
        if (linked.length) {
          mine = list.some((w) => linked.includes(String(w.workerAddress).toLowerCase()));
        }
      } catch (_e) {
        /* Список привязок не критичен для статуса сети: сеть уже жива,
         * и падать в «неизвестно» из-за него было бы хуже, чем показать
         * менее точный баннер. */
      }
    }
  } catch (e) {
    /* Имя модели не критично: статус важнее. Баннер уже знает, что сеть жива. */
  }

  box.hidden = false;
  setBannerState(box, mine ? 'online' : 'online-other');
  setNetStatus(mine ? 'online' : 'online-other');
  howto.hidden = true;

  const modelPart = model ? ` Модель: ${model}.` : '';
  if (mine) {
    text.textContent = `✅ Сеть активна. Ваш ПК обрабатывает задачи.${modelPart}`;
  } else {
    /* Живая модель есть, но это не ПК пользователя: сказать «ваш ПК в сети»
     * значило бы соврать, а сказать «не в сети» — скрыть, что демо-обработчик
     * не работает. Поэтому называем вещи по отдельности. */
    text.textContent = `✅ Сеть активна.${modelPart} Воркеров: ${active} — ваш ПК не среди них, `
      + 'но ответы даёт живая модель, а не демо-обработчик.';
  }
}

/* Опрос раз в 5 секунд. Скрытая вкладка не опрашивает: 12 запросов в минуту
 * на каждую забытую вкладку — это чужой лимит, который потом сработает 429
 * у активной. При возврате на вкладку обновляем сразу, не ждём тика. */
function startBannerPolling() {
  refreshWorkerBanner();
  bannerTimer = setInterval(() => {
    if (document.hidden) return;
    refreshWorkerBanner();
  }, 5000);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && bannerTimer) refreshWorkerBanner();
});

/* «Инструкция по подключению» ведёт к карточке воркера в «Моих устройствах»:
 * отдельной страницы инструкции нет, и делать её ради кнопки — лишний экран. */
$('workerHowto').addEventListener('click', () => {
  const tab = document.querySelector('.tab[data-tab="devices"]');
  if (tab) tab.click();
  const card = $('workerCard');
  if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
});

/* ---------- Адаптеры ---------- */
/* Реестр провайдеров с сервера (2.29.5).
 *
 * Загружается отдельным запросом, а не приходит с /models: /config статичен
 * и кэшируется, а /models зависит от воркеров и меняется часто. Слить их
 * значило бы перезапрашивать статичный реестр при каждом обновлении
 * каталога.
 *
 * Ошибка сети НЕ фатальна: списки остаются пустыми, работает встроенный
 * минимум префиксов, а экран настроек открывается. Падать из-за косметики
 * (подписи в выпадающем списке) нельзя — ключ сохраняется и без реестра. */
async function loadProviderRegistry() {
  try {
    const cfg = await call('/config');
    const list = Array.isArray(cfg && cfg.providers) ? cfg.providers : [];
    if (!list.length) return;
    PROVIDER_REGISTRY_CACHE = list;
    PROVIDER_BY_ID = new Map(list.map((p) => [p.id, p]));
    renderProviderSelect();
  } catch (_e) {
    /* остаёмся на встроенном минимуме префиксов */
  }
}

async function loadAdapters() {
  const sel = $('adapter');
  try {
    const list = (await call('/adapters')).filter((a) => !a.deleted_at);
    sel.innerHTML = '';
    if (!list.length) {
      sel.innerHTML = '<option value="base-model">base-model</option>';
      return;
    }
    for (const a of list) {
      const o = document.createElement('option');
      o.value = a.adapterId;
      o.textContent = `${a.adapterId}${a.domain ? ` · ${a.domain}` : ''}`;
      sel.appendChild(o);
    }
  } catch (e) {
    sel.innerHTML = '<option value="base-model">base-model</option>';
    console.warn('adapters:', e.message);
  }
}

/* ---------- Модели ----------
 * Правило показа: локальные (tier 1–3) видны всегда, облачные (tier 6) —
 * только когда в браузере сохранён ключ провайдера. Без ключа облачный
 * выбор гарантированно вернёт 401, и предлагать его значит врать.
 *
 * Контур приватности не прячем: локальная модель не выводит промпт за
 * пределы сети, облачная отправляет его провайдеру по ключу владельца.
 * Поэтому подпись «Контур» переключается вместе с моделью — оставлять
 * «промпт не уходит наружу» рядом с gpt-4o нельзя.
 */
const MODEL_INFO = new Map();   // modelId -> { tier, provider } по последнему /models

/* Опция модели. Облачная помечается провайдером: человек должен видеть,
 * кому уйдёт промпт, до отправки, а не из ответа 401. */
function modelOption(m, isCloud) {
  const o = document.createElement('option');
  o.value = m.modelId;
  const ctx = Number(m.contextWindow) >= 1000
    ? ` · ${Math.round(Number(m.contextWindow) / 1000)}k`
    : '';
  /* Провайдер и лицензия в самой строке, а не только в подписи группы:
   * в группе из нескольких моделей человек должен видеть, чей ключ ему
   * нужен и можно ли гнать эту модель в дистилляцию, не открывая /models. */
  const prov = PROVIDER_TITLE[m.provider] || m.provider;
  const lic = m.license ? ` · ${m.license}` : '';
  o.textContent = isCloud
    ? `${m.modelId} · ${prov}${ctx}${lic}${m.allowsTraining ? ' · можно учить' : ' · только инференс'}`
    : `${m.modelId}${ctx}${m.isFree ? ' · free' : ''}${lic}`;
  return o;
}

/* Подпись контура обязана совпадать с тем, что реально произойдёт. */
function syncContourToModel() {
  const sel = $('model');
  const contour = $('contour');
  if (!sel || !contour) return;
  const modelId = sel.value;
  const info = modelId ? MODEL_INFO.get(modelId) : null;
  const cloud = Boolean(info) && info.tier === 6;
  contour.value = cloud ? 'cloud' : 'private';
  const hint = $('contourHint');
  if (hint) {
    hint.textContent = cloud
      ? `Промпт уйдёт провайдеру ${info.provider} по вашему ключу. Локальные воркеры не используются.`
      : 'Промпт обрабатывается воркерами сети и не покидает её.';
  }
  /* Галочка TAR_UTILITY неактивна для облачной модели.
   *
   * У Tier 6 комиссия списывается веткой `reserveTier6Fee` → `debit(..., 'spend')`,
   * и `paymentMode` там не читается вовсе. Оставить галочку включённой
   * значило бы обещать скидку 2%, которой не будет, — то есть соврать в
   * интерфейсе ровно там, где человек считает деньги. Снятая галочка при
   * этом сохраняется: возврат на локальную модель обязан вернуть выбор, а не
   * заставлять ставить его заново. */
  const tarUtil = $('tarUtil');
  if (tarUtil) {
    const label = $('tarUtilLabel');
    /* Три состояния, а не два: облачная модель, не хватает баланса,
     * всё в порядке. Пока их смешивали, галочка либо была активна при
     * пустом счёте (человек включал и получал отказ), либо молчала о том,
     * что режим недоступен вовсе. */
    const notEnough = TAR_BALANCE !== null && TAR_BALANCE < TAR_UTIL_FEE;
    tarUtil.disabled = cloud || notEnough;
    if (label) {
      if (cloud) {
        label.textContent = 'Оплата из баланса TAR — только для локальных моделей';
      } else if (notEnough) {
        /* Сумма названа, а не «недостаточно средств»: человеку нужно знать,
         * сколько добрать, иначе следующий шаг — догадка. */
        label.textContent = `Недостаточно TAR: на счёте ${fmt(TAR_BALANCE)} из ${fmt(TAR_UTIL_FEE)}`;
      } else {
        label.textContent = `Платить из баланса TAR — комиссия 2% вместо 5% (вызов ${fmt(TAR_UTIL_FEE)} TAR)`;
      }
    }
    /* Включённая галочка, ставшая недоступной, обязана сняться: иначе она
     * осталась бы `checked`, а подпись говорила бы «недостаточно TAR» —
     * то есть отправка прошла бы с заведомо невыполнимым намерением. */
    if (tarUtil.disabled && tarUtil.checked) tarUtil.checked = false;
  }
}

/* ---------- Подпись под моделью (2.31.4) ----------
 * Человек видит в шапке выбор модели и может пойти искать её «где-то ещё»:
 * у Ollama на ПК есть свой трей и свой `ollama run`, и там тот же зверек.
 * Подпись говорит прямо: модель уже работает рядом, локально в фоне, и
 * пробовать её больше негде. Показываем её ТОЛЬКО для локальных моделей и
 * «авто (базовой)» (тоже локальный путь). Облачной модели (tier 6) подпись
 * не полагается: там промпт уходит провайдеру по ключу, и «локально в
 * фоне» было бы неправдой, а неправда в интерфейсе хуже молчания. */
function syncModelNote() {
  const note = $('modelNote');
  if (!note) return;
  const id = $('model')?.value || '';
  const cloud = Boolean(id) && MODEL_INFO.get(id)?.tier === 6;
  note.hidden = cloud;
}

/* ---------- Что реально установлено на воркерах сети ----------
 * Единственный источник правды для селекта ЛОКАЛЬНЫХ моделей.
 *
 * До этого локальные брались из каталога `/models`, а он знает модели
 * ВООБЩЕ, а не модели конкретного ПК. Человек выбирал `qwen2.5-coder-7b`,
 * которой у него не было, задача уезжала на его машину, и вместо ответа
 * приходил `ollama HTTP 404` с заглушкой вместо ответа модели.
 *
 * Объединение по ВСЕМ онлайн-воркерам, а не по «моему»: `/inference` сам
 * выбирает воркера по маршруту, и выбирать за него в интерфейсе нельзя.
 * Модель, стоящая на чужом ПК, — законный выбор; важно только, чтобы она
 * стояла ХОТЯ БЫ на одном живом.
 *
 * Три состояния, которые обязан различать клиент:
 *   known: false — ни один воркер списка не прислал (старая версия).
 *                  Фильтровать нельзя: скроем всё и обвиним человека зря.
 *   known: true, ollamaOnline: false — Ollama не запущена.
 *   known: true, ollamaOnline: true — настоящий список.
 */
function normalizeModelId(s) {
  /* Тот же порядок, что в `worker-demo.js`: `:`, `-`, `_`, `.` в пустоту.
   * Без этого `qwen2.5-coder-7b` из каталога не совпал бы с тегом
   * `qwen2.5-coder:7b` от Ollama, и установленная модель исчезла бы
   * из списка — ровно противоположно задаче. */
  return String(s || '').toLowerCase().replace(/[:\-_.]/g, '');
}

async function workerModelsReport() {
  try {
    const ws = await call('/worker/status');
    const list = Array.isArray(ws.workers) ? ws.workers : [];
    LIVE_WORKERS = list;
    const models = new Set();
    let known = false;
    let ollamaOnline = null; // null = неизвестно
    for (const w of list) {
      /* Массив — список есть; null/undefined — старая версия воркера. */
      if (Array.isArray(w.installedModels)) {
        known = true;
        for (const m of w.installedModels) models.add(normalizeModelId(m));
      }
      if (typeof w.ollamaOnline === 'boolean') {
        /* Хотя бы один воркер с живой Ollama — значит ждать есть чего. */
        ollamaOnline = Boolean(ollamaOnline) || w.ollamaOnline;
      }
    }
    /* Ноль живых воркеров — это ИЗВЕСТНЫЙ факт, а не «список неизвестен».
     *
     * Здесь была дыра, из-за которой фильтр не включался в самом частом
     * случае: воркер выключен → `workers: []` → `known: false` → PWA по
     * правилу «неизвестно — не фильтруем» показывал ВЕСЬ локальный каталог
     * (deepseek-r1-distill, qwen2.5-coder:1.5b, qwen2.5-coder-7b), хотя на
     * машине не запущено ничего. Человек выбирал модель, которой нет, и
     * получал `ollama HTTP 404` — ровно тот дефект, который фильтр и должен
     * был убрать.
     *
     * «Неизвестно» остаётся только для недоступного /worker/status и для
     * старого воркера, который поле не присылает. */
    if (!list.length) {
      return { known: true, models: new Set(), ollamaOnline: null, workers: 0, reachable: true };
    }
    return { known, models, ollamaOnline, workers: list.length, reachable: true };
  } catch (_e) {
    /* Статус воркеров недоступен — не фильтруем: пустой список выглядел бы
     * как «моделей нет», хотя проблема в сети. */
    return { known: false, models: new Set(), ollamaOnline: null, workers: 0, reachable: false };
  }
}

async function loadModels() {
  const sel = $('model');
  if (!sel) return;
  const prev = sel.value;
  /* Наличие ХОТЬ ОДНОГО ключа, а не ключа выбранной модели: на первом
   * открытии модель ещё не выбрана, selectedProviderId() = null, и
   * Boolean(byokKey()) дал бы false при сохранённом ключе — облачные
   * модели не появились бы вовсе, и человек решил бы, что ключ не принят. */
  const hasKey = hasAnyByok();
  try {
    const data = await call('/models');
    const all = (data && Array.isArray(data.models) ? data.models : []);

    /* Локальные — только те, что реально стоят на воркерах сети. Каталог
     * остаётся источником метаданных (имя, контекст, лицензия), но право
     * быть в списке даёт факт установки, а не запись в реестре. */
    const report = await workerModelsReport();
    const localAll = all.filter((m) => m.provider === 'local' && Number(m.tier) <= 3);
    const local = report.known
      ? localAll.filter((m) => report.models.has(normalizeModelId(m.modelId)))
      : localAll;
    /* Облачные — только по ключу: без него сервер такой выбор отклонит.
     *
     * И только те, чей провайдер совпадает с провайдером СОХРАНЁННОГО
     * ключа. Раньше условием было одно наличие ключа, и человек с ключом
     * OpenRouter видел в списке openai/gpt-4o. Выбор такой строки гарантировал
     * 401: адаптер шёл на api.openai.com с ключом OpenRouter. Показать
     * модель, которая заведомо не сработает, — хуже, чем не показать её.
     *
     * Ключ неизвестного формата облачных не прячет: провайдера по нему не
     * определить, и угадывать за пользователя нельзя. Такой ключ либо
     * сработает, либо получит 401 с внятной причиной в details. */
    /* Фильтр по МАССИВУ провайдеров, а не по одному: ключ `sk-` принадлежит
     * либо OpenAI, либо DeepSeek, и различить их по префиксу нельзя. При
     * сравнении с одним провайдером половина рабочих моделей исчезла бы из
     * списка, и человек решил бы, что каталог пуст. */
    const keyProvs = keyProviders();
    const cloud = hasKey
      ? all.filter((m) => Number(m.tier) === 6 && m.isAvailable !== false
          && (!keyProvs.length || keyProvs.includes(m.provider)))
      : [];

    MODEL_INFO.clear();
    for (const m of [...local, ...cloud]) {
      MODEL_INFO.set(m.modelId, { tier: Number(m.tier), provider: m.provider });
    }

    sel.innerHTML = '<option value="">авто (базовая)</option>';
    if (local.length) {
      const g = document.createElement('optgroup');
      g.label = 'Локальные — в сети';
      for (const m of local) g.appendChild(modelOption(m, false));
      sel.appendChild(g);
    } else if (report.known) {
      /* Пусто НЕ потому, что каталог пуст, а потому, что на воркерах ничего
       * не стоит. Разные причины — разные советы. Молчаливый пустой список
       * отправил бы человека искать проблему в сети. */
      const g = document.createElement('optgroup');
      /* Три разные причины, три разных совета. «Ничего не установлено» и
       * «нет ни одного ПК» — не одно и то же: в первом случае надо ставить
       * модель, во втором — запускать воркер. Один текст на оба случая
       * отправлял человека чинить не то. */
      g.label = report.workers === 0
        ? 'Нет подключённых ПК — запустите воркер на своей машине'
        : report.ollamaOnline === false
          ? 'Запустите Ollama, чтобы увидеть локальные модели'
          : 'На подключённых ПК не установлено ни одной локальной модели';
      sel.appendChild(g);
    }
    if (cloud.length) {
      /* Группировка по семействам провайдеров. Провайдер в подписи группы, а не
       * только в строке модели: человек должен видеть, чьим ключом платит, до
       * отправки промпта. Группа создаётся только если в ней есть модели —
       * пустой optgroup рисовал бы заголовок без содержимого. */
      for (const grp of CLOUD_GROUPS) {
        const rows = cloud.filter((m) => grp.providers.includes(m.provider));
        if (!rows.length) continue;
        const g = document.createElement('optgroup');
        g.label = grp.label;
        for (const m of rows) g.appendChild(modelOption(m, true));
        sel.appendChild(g);
      }
      /* Способ оплаты один на все облачные группы — подпись внизу списка,
       * чтобы не повторять «ваш ключ» в каждой из четырёх групп. */
      const payg = document.createElement('optgroup');
      payg.label = 'Все облачные — оплата вашим ключом, промпт уходит провайдеру';
      sel.appendChild(payg);
    }
    /* Ключ есть, но моделей под него в каталоге нет — это не «нет моделей»,
     * а несовпадение ключа и каталога. Молчаливое «нет доступных моделей»
     * отправило бы человека искать проблему в сети. */
    if (!local.length && !cloud.length && hasKey && keyProvs.length) {
      const names = keyProvs.map((p) => PROVIDER_TITLE[p] || p).join(' / ');
      sel.innerHTML = `<option value="">нет облачных моделей для ключа ${names}</option>`;
    } else if (!local.length && !cloud.length) {
      sel.innerHTML = '<option value="">нет доступных моделей</option>';
    }
    /* Прежний выбор возвращаем, если он ещё существует: перерисовка после
     * сохранения ключа не должна сбрасывать модель на «авто». */
    if (prev && MODEL_INFO.has(prev)) sel.value = prev;
    syncContourToModel();
    /* Подпись PII-индикатора зависит от выбранной модели, а она могла
     * смениться вместе с каталогом: без этого вызова плашка говорила бы
     * про локальный путь после переключения на облачную модель. */
    updateShield();
    /* Подпись «модель работает локально в фоне» гасится на облачной модели:
     * каталог мог вернуть прежний выбор или сменить его — обновляем здесь же. */
    syncModelNote();
  } catch (e) {
    sel.innerHTML = '<option value="">каталог недоступен</option>';
    console.warn('models:', e.message);
  }
}

/* ---------- Чат ---------- */
const log = $('chatLog');
let chatBusy = false;

/* ===== Шифрование истории на клиенте =====
 * Протокол /chat/sync принимает ТОЛЬКО {chatSyncKey, knownIds, messages},
 * и каждое сообщение там — шифртекст AES-256-GCM (payload_enc + iv + mac_tag).
 * То есть открытый текст промпта на сервер не уходит никогда: координатор
 * видит блобы, но прочитать историю не может.
 *
 * Поэтому «GET /chat/sync?userId=…» из ТЗ здесь неприменим: он положил бы
 * все промпты в БД открытым текстом, а это прямо нарушает главный инвариант
 * проекта (приватность по умолчанию). Реализован реальный контракт.
 *
 * Ключ живёт в localStorage этого устройства. Следствие, которое нельзя
 * замалчивать: история НЕ синхронизируется между разными браузерами —
 * у каждого свой ключ, и чужие блобы честно не расшифровываются.
 */
const LS_CHAT_KEY = 'tarnet.chatsync.key';
const LS_CHAT_LT = 'tarnet.chatsync.lt';

function chatSyncKeyHex() {
  let k = localStorage.getItem(LS_CHAT_KEY);
  if (!k || !/^[0-9a-f]{64}$/.test(k)) {
    const b = new Uint8Array(32);
    crypto.getRandomValues(b);
    k = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(LS_CHAT_KEY, k);
  }
  return k;
}

const CHAT_KEY_HEX = chatSyncKeyHex();
const TAG_BYTES = 16;

function hexToU8(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const ub64 = (s) => new Uint8Array([...atob(s)].map((c) => c.charCodeAt(0)));
function concatU8(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}

let chatAesKey = null;
async function chatKey() {
  if (!chatAesKey) {
    chatAesKey = await crypto.subtle.importKey(
      'raw', hexToU8(CHAT_KEY_HEX), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }
  return chatAesKey;
}

/* WebCrypto дописывает тег аутентификации в конец шифртекста, а сервер
 * хранит его отдельной колонкой — поэтому режем и склеиваем обратно. */
async function encryptMsg(obj) {
  const key = await chatKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const full = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj))));
  return {
    payload_enc: b64(full.slice(0, full.length - TAG_BYTES)),
    iv: b64(iv),
    mac_tag: b64(full.slice(full.length - TAG_BYTES)),
  };
}

async function decryptMsg(row) {
  const key = await chatKey();
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ub64(row.iv) }, key,
    concatU8(ub64(row.payload_enc), ub64(row.mac_tag)));
  const txt = new TextDecoder().decode(pt);
  try {
    const o = JSON.parse(txt);
    if (o && typeof o === 'object' && typeof o.text === 'string') {
      return { role: o.role === 'user' ? 'user' : 'bot', text: o.text };
    }
  } catch (_e) { /* старый формат — просто текст */ }
  return { role: 'bot', text: txt };
}

let logicalTime = Number(localStorage.getItem(LS_CHAT_LT)) || 0;
function nextLT() {
  logicalTime = Math.max(logicalTime + 1, 1);
  localStorage.setItem(LS_CHAT_LT, String(logicalTime));
  return logicalTime;
}

function newMsgId() {
  return crypto.randomUUID
    ? crypto.randomUUID()
    : 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

/* ---------- Локальная память диалогов (2.29.1) ----------
 *
 * ЗАЧЕМ ВТОРОЕ ХРАНИЛИЩЕ, ЕСЛИ ЕСТЬ /chat/sync. Серверное хранилище —
 * синхронизация между устройствами, и оно асинхронное: ответ уже на экране,
 * а запись ещё летит. Если сеть пропала или сервер ответил 429, после F5
 * история исчезает — при том, что человек её видел. Локальная база закрывает
 * ровно этот разрыв: запись на диск до того, как сообщение посчитано
 * отправленным.
 *
 * ЧЕГО ЭТО НЕ ДЕЛАЕТ. Не заменяет /chat/sync и не хранит открытый текст
 * дольше, чем нужно: здесь лежит именно текст, потому что иначе после F5 его
 * не восстановить без ключа синхронизации. Ключ синхронизации уже живёт
 * в этом же браузере (localStorage), так что отдельного риска не возникает.
 * На сервер отсюда ничего не уходит.
 *
 * ПОЧЕМУ IndexedDB, А НЕ localStorage. История — это список растущих
 * объектов, а не одна строка. localStorage пришлось бы читать и
 * перезаписывать целиком на каждое сообщение, и на длинном диалоге это
 * заметно. Плюс лимит 5 МБ общий на домен.
 */
const MEM_DB_NAME = 'tarnet_memory_v1';
const MEM_DB_VERSION = 1;
const MEM_STORE_THREADS = 'threads';
const MEM_STORE_MESSAGES = 'messages';

let memDbPromise = null;
function memDb() {
  if (!memDbPromise) {
    memDbPromise = new Promise((resolve, reject) => {
      if (!globalThis.indexedDB) return reject(new Error('IndexedDB недоступен'));
      const req = indexedDB.open(MEM_DB_NAME, MEM_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(MEM_STORE_THREADS)) {
          /* keyPath threadId: один тред — одна запись, перезапись по ключу
           * обновляет её, а не плодит дубликаты. */
          const t = db.createObjectStore(MEM_STORE_THREADS, { keyPath: 'threadId' });
          t.createIndex('updatedAt', 'updatedAt');
        }
        if (!db.objectStoreNames.contains(MEM_STORE_MESSAGES)) {
          const m = db.createObjectStore(MEM_STORE_MESSAGES, { keyPath: 'id' });
          /* Индекс по треду: без него загрузка одного диалога читала бы
           * все сообщения всех диалогов. */
          m.createIndex('threadId', 'threadId');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB не открылась'));
    });
  }
  return memDbPromise;
}

function memTx(store, mode, fn) {
  return memDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const os = tx.objectStore(store);
    let out;
    try { out = fn(os); } catch (e) { reject(e); return; }
    tx.oncomplete = () => resolve(out && out.result !== undefined ? out.result : out);
    tx.onerror = () => reject(tx.error || new Error('запись отклонена'));
    tx.onabort = () => reject(tx.error || new Error('запись отменена'));
  }));
}

/* Активный диалог. Пустая строка — «ещё не выбран», и тогда старт создаёт
 * первый тред сам. */
let activeThreadId = '';

function memCreateThread(title) {
  const now = Date.now();
  const thread = {
    threadId: 't-' + (crypto.randomUUID ? crypto.randomUUID() : now.toString(36) + Math.random().toString(36).slice(2, 8)),
    title: String(title || 'Новый диалог').slice(0, 80),
    createdAt: now,
    updatedAt: now,
  };
  return memTx(MEM_STORE_THREADS, 'readwrite', (os) => { os.put(thread); return thread; })
    .then(() => thread);
}

function memTouchThread(threadId, title) {
  if (!threadId) return Promise.resolve(null);
  return memTx(MEM_STORE_THREADS, 'readwrite', (os) => {
    const req = os.get(threadId);
    req.onsuccess = () => {
      const t = req.result;
      if (!t) return;
      t.updatedAt = Date.now();
      /* Заголовок ставится по ПЕРВОМУ вопросу и больше не меняется:
       * иначе список в сайдбаре переименовывался бы на каждом ходу, и
       * найти диалог по названию стало бы невозможно. */
      if (title && (!t.title || t.title === 'Новый диалог')) t.title = String(title).slice(0, 80);
      os.put(t);
    };
  });
}

function memSaveMessage(threadId, role, text) {
  if (!threadId) return Promise.resolve(null);
  const row = {
    id: newMsgId(),
    threadId,
    role: role === 'user' ? 'user' : 'bot',
    text: String(text == null ? '' : text),
    at: Date.now(),
  };
  return memTx(MEM_STORE_MESSAGES, 'readwrite', (os) => { os.put(row); return row; })
    .then(() => { memTouchThread(threadId, role === 'user' ? row.text : null); return row; });
}

function memListThreads() {
  return memTx(MEM_STORE_THREADS, 'readonly', (os) => os.getAll())
    .then((rows) => (Array.isArray(rows) ? rows : []).sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt)))
    .catch(() => []);
}

function memMessagesOf(threadId) {
  if (!threadId) return Promise.resolve([]);
  return memTx(MEM_STORE_MESSAGES, 'readonly', (os) => os.index('threadId').getAll(threadId))
    .then((rows) => (Array.isArray(rows) ? rows : []).sort((a, b) => Number(a.at) - Number(b.at)))
    .catch(() => []);
}

/* История для /inference (2.29.1).
 *
 * ПОЧЕМУ ОТДЕЛЬНАЯ ФУНКЦИЯ, А НЕ ЧТЕНИЕ БАЗЫ НА МЕСТЕ. Запись текущего
 * вопроса в локальную базу асинхронная, и читать её сразу после вызова
 * syncSave() значит читать в гонке: иногда сообщение уже там, иногда ещё
 * нет. Тогда один и тот же вопрос иногда попадал бы в историю дважды.
 *
 * Здесь гонка снята по существу: текущий вопрос добавляется В КОНЦЕ явно,
 * а из сохранённой истории выбрасываются его хвостовые копии. Поэтому
 * последний ход истории всегда равен `prompt` — а сервер отвергает запрос
 * именно при их расхождении (PROMPT_MESSAGES_MISMATCH).
 *
 * ПУСТАЯ ИСТОРИЯ НЕ ОТПРАВЛЯЕТСЯ: при одном вопросе остаётся старый путь
 * `prompt` без `messages`. Он проверен на 2.28.4, и незачем менять формат
 * запроса там, где память ничего не добавляет. */
async function messagesForInference(currentText) {
  let stored = [];
  try { stored = await memMessagesOf(activeThreadId); } catch (_e) { stored = []; }
  const out = [];
  for (const m of stored) {
    const content = String(m.text == null ? '' : m.text);
    if (!content.trim()) continue;
    out.push({ role: m.role === 'user' ? 'user' : 'assistant', content });
  }
  const now = String(currentText == null ? '' : currentText).trim();
  /* Снимаем хвостовые копии текущего вопроса: их может быть 0, 1 или
   * несколько (повтор после ошибки пишет его же в историю). */
  while (out.length && out[out.length - 1].role === 'user' && out[out.length - 1].content.trim() === now) {
    out.pop();
  }
  out.push({ role: 'user', content: String(currentText) });
  return out;
}

function memDeleteThread(threadId) {
  if (!threadId) return Promise.resolve();
  return memTx(MEM_STORE_MESSAGES, 'readwrite', (os) => {
    const req = os.index('threadId').getAllKeys(threadId);
    req.onsuccess = () => { for (const k of (req.result || [])) os.delete(k); };
  }).then(() => memTx(MEM_STORE_THREADS, 'readwrite', (os) => { os.delete(threadId); }))
    .catch(() => { /* удаление не критично для работы чата */ });
}

/* ---------- Markdown: рендер + санитайзер ----------
 * marked отдаёт HTML как есть, а ответ модели — недоверенный ввод: строка
 * вида <img src=x onerror=...> превратилась бы в исполняемый код. Поэтому
 * после рендера прогоняем allowlist: неизвестные теги разворачиваются в
 * текст, on*-атрибуты снимаются, href пропускается только http(s).
 */
const ALLOWED_TAGS = new Set([
  'P', 'BR', 'HR', 'STRONG', 'B', 'EM', 'I', 'DEL', 'S', 'CODE', 'PRE',
  'UL', 'OL', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'A', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'SPAN', 'DIV',
]);

function sanitizeHtml(html) {
  const doc = new DOMParser().parseFromString(`<div id="r">${html}</div>`, 'text/html');
  const root = doc.getElementById('r');
  if (!root) return '';
  const walk = (node) => {
    for (const child of [...node.children]) {
      const tag = child.tagName;
      if (!ALLOWED_TAGS.has(tag)) {
        child.replaceWith(doc.createTextNode(child.textContent || ''));
        continue;
      }
      for (const attr of [...child.attributes]) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on')) { child.removeAttribute(attr.name); continue; }
        if (tag === 'A' && name === 'href') {
          if (!/^https?:\/\//i.test(attr.value)) child.removeAttribute('href');
          continue;
        }
        if (tag === 'A' && (name === 'target' || name === 'rel')) continue;
        if (name === 'class' && (tag === 'CODE' || tag === 'SPAN' || tag === 'PRE')) continue;
        child.removeAttribute(attr.name);
      }
      if (tag === 'A') { child.setAttribute('target', '_blank'); child.setAttribute('rel', 'noopener noreferrer'); }
      walk(child);
    }
  };
  walk(root);
  return root.innerHTML;
}

function renderMarkdown(text) {
  if (typeof marked === 'undefined') return esc(text);
  try {
    marked.setOptions({ gfm: true, breaks: true });
    return sanitizeHtml(marked.parse(String(text ?? '')));
  } catch (e) {
    console.warn('markdown:', e.message);
    return esc(text);
  }
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  if (!ok) throw new Error('execCommand copy failed');
}

/* Кнопка «Копировать» появляется только там, где есть что копировать:
 * под каждым блоком кода, а не над каждым ответом. */
function decorateCode(root) {
  root.querySelectorAll('pre').forEach((pre) => {
    if (pre.parentElement && pre.parentElement.classList.contains('code-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'code-wrap';
    pre.replaceWith(wrap);
    wrap.appendChild(pre);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'code-copy';
    btn.textContent = 'Копировать';
    btn.addEventListener('click', async () => {
      const code = pre.querySelector('code')?.innerText ?? pre.innerText;
      try {
        await copyText(code);
        btn.textContent = '✓ Скопировано';
      } catch (_e) {
        btn.textContent = 'Не удалось';
      }
      setTimeout(() => { btn.textContent = 'Копировать'; }, 1600);
    });
    wrap.appendChild(btn);
  });
  if (typeof hljs !== 'undefined') {
    root.querySelectorAll('pre code').forEach((el) => {
      try { hljs.highlightElement(el); } catch (_e) { /* язык не поддержан */ }
    });
  }
}

function bubble(role, text) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;
  const b = document.createElement('div');
  b.className = 'bubble';
  b.textContent = text;
  wrap.appendChild(b);
  log.appendChild(wrap);
  log.scrollTop = log.scrollHeight;
  return wrap;
}

/* Индикатор ожидания (2.31.2).
 *
 * ЗАЧЕМ. На домашнем ПК модель на CPU отвечает десятки секунд (замерено 64 с
 * на `qwen2.5-coder:1.5b`). Всё это время в ленте стоял один символ «…», и
 * отличить работу от зависшего запроса было нельзя — человек шёл проверять
 * воркер, хотя тот честно считал.
 *
 * ПОЧЕМУ СЧЁТЧИК, А НЕ ТОЛЬКО АНИМАЦИЯ. Точки показывают «живо», но не
 * отвечают на вопрос «сколько ещё ждать». Секунды растут, и через полминуты
 * видно, что процесс идёт, а не стоит.
 *
 * Возвращает тот же узел, что `bubble`, плюс `__stopThinking`: его обязаны
 * позвать оба пути завершения — ответ и ошибка. Иначе таймер остался бы
 * висеть и дописывать в чужой пузырь. */
function thinkingBubble() {
  const wrap = bubble('bot', '');
  const b = wrap.querySelector('.bubble');
  b.classList.add('thinking');

  const label = document.createElement('span');
  label.className = 'thinking-label';
  label.textContent = 'Модель думает';

  /* Три точки отдельными узлами: анимация `content` у псевдоэлемента
   * поддерживается не во всех движках, а `opacity` — везде. */
  const dots = document.createElement('span');
  dots.className = 'thinking-dots';
  for (let i = 0; i < 3; i++) dots.appendChild(document.createElement('i'));

  const timer = document.createElement('span');
  timer.className = 'thinking-timer';

  b.appendChild(label);
  b.appendChild(dots);
  b.appendChild(timer);

  const started = Date.now();
  const paint = () => {
    const s = Math.floor((Date.now() - started) / 1000);
    timer.textContent = s >= 1 ? `${s} с` : '';
  };
  paint();
  const id = setInterval(paint, 1000);

  wrap.__stopThinking = () => {
    clearInterval(id);
    b.classList.remove('thinking');
  };
  return wrap;
}

/* Ответ модели рендерится как markdown; вопрос человека остаётся текстом —
 * иначе он мог бы вставить разметку, и «его» сообщение выглядело бы как
 * сгенерированное. */
function renderBot(wrap, text) {
  const b = wrap.querySelector('.bubble');
  if (!b) return;
  b.innerHTML = renderMarkdown(text);
  decorateCode(b);
  log.scrollTop = log.scrollHeight;
}

function addActions(wrap, opts) {
  const bar = document.createElement('div');
  bar.className = 'msg-actions';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ghost tiny-btn';
  if (opts.role === 'user') {
    btn.textContent = 'Редактировать';
    btn.addEventListener('click', () => {
      $('prompt').value = opts.text;
      $('prompt').focus();
    });
  } else {
    btn.textContent = 'Повторить';
    btn.addEventListener('click', () => sendPrompt(opts.prompt || opts.text, { retryOf: wrap }));
  }
  bar.appendChild(btn);
  wrap.appendChild(bar);
}

/* Сохранение пары в зашифрованную историю. Ошибка синхронизации НЕ должна
 * ломать чат: сообщение уже отрисовано, а причина уходит в консоль. */
async function syncSave(role, text) {
  /* ЛОКАЛЬНАЯ ЗАПИСЬ — ПЕРВОЙ, И ОНА НЕ ЖДЁТ СЕТЬ.
   *
   * Раньше при ошибке /chat/sync сообщение оставалось только на экране:
   * после F5 диалог исчезал, хотя человек его видел. Теперь сначала пишем
   * на диск (это быстро и локально), потом шифруем и отправляем.
   *
   * Ошибка локальной записи НЕ должна ломать чат: если IndexedDB недоступна
   * (приватный режим), сообщение всё равно уходит на сервер, как раньше. */
  try {
    if (!activeThreadId) {
      const t = await memCreateThread(role === 'user' ? text : 'Новый диалог').catch(() => null);
      if (t) activeThreadId = t.threadId;
    }
    await memSaveMessage(activeThreadId, role, text);
  } catch (e) {
    console.warn('memory:', e.message);
  }
  try {
    const enc = await encryptMsg({ role, text });
    const row = {
      msg_id: newMsgId(),
      chat_thread_id: ADDR,
      sender_device_id: ADDR,
      logical_time: nextLT(),
      wall_clock_ms: Date.now(),
      payload_enc: enc.payload_enc,
      iv: enc.iv,
      mac_tag: enc.mac_tag,
      is_deleted: 0,
    };
    await call('/chat/sync', {
      method: 'POST',
      body: { chatSyncKey: CHAT_KEY_HEX, knownIds: [], messages: [row] },
    });
  } catch (e) {
    console.warn('chat sync:', e.message);
  }
  /* Список в сайдбаре обновляем после любой попытки: если запись прошла
   * локально, диалог уже существует и должен быть виден. */
  renderHistoryList();
}

/* Восстановление при старте (2.29.1).
 *
 * ПОРЯДОК ВАЖЕН. Сначала локальная память — она есть всегда и отвечает
 * мгновенно, без сети. Только если локально пусто, идём в /chat/sync:
 * это случай нового браузера или очищенных данных.
 *
 * Почему не наоборот: серверный запрос занимает круг сети, и ждать его,
 * когда история уже лежит на диске, значит показывать пустой чат там,
 * где он не пустой.
 */
async function restoreLastThread() {
  let threads = [];
  try { threads = await memListThreads(); } catch (_e) { threads = []; }

  for (const t of threads) {
    const msgs = await memMessagesOf(t.threadId).catch(() => []);
    if (!msgs.length) continue;
    activeThreadId = t.threadId;
    const empty = log.querySelector('.empty-chat');
    if (empty) empty.remove();
    for (const m of msgs) {
      const w = bubble(m.role, m.text);
      if (m.role === 'bot') renderBot(w, m.text);
      else addActions(w, { role: 'user', text: m.text });
    }
    renderHistoryList();
    return msgs.length;
  }

  /* Локально пусто — тогда тянем с сервера, как раньше. */
  const restored = await loadChatHistory();
  if (restored.length) {
    /* Серверные сообщения надо положить в локальную базу, иначе следующая
     * перезагрузка опять шла бы в сеть. Тред при этом новый: привязать
     * старые сообщения к нему честнее, чем оставить их без треда. */
    try {
      const t = await memCreateThread('Восстановленный диалог');
      activeThreadId = t.threadId;
      for (const m of restored) await memSaveMessage(t.threadId, m.role, m.text);
      renderHistoryList();
    } catch (_e) { /* без локальной базы история всё равно показана */ }
  }
  return restored.length;
}

/* Загрузка истории с сервера. Возвращает массив восстановленных сообщений
 * (пустой массив, а не 0 — вызывающий кладёт их в локальную базу).
 * Чужие устройства пишут своим ключом — их блобы не расшифруются, и это
 * ожидаемо, а не ошибка. */
async function loadChatHistory() {
  let rows;
  try {
    const r = await call('/chat/sync', {
      method: 'POST',
      body: { chatSyncKey: CHAT_KEY_HEX, knownIds: [] },
    });
    rows = Array.isArray(r && r.messages) ? r.messages : [];
  } catch (e) {
    console.warn('history:', e.message);
    return [];
  }

  const msgs = [];
  for (const row of rows) {
    if (Number(row.is_deleted) === 1) continue;
    if (row.chat_thread_id !== ADDR) continue;
    try {
      const m = await decryptMsg(row);
      msgs.push({ ...m, lt: Number(row.logical_time) || 0, mine: row.sender_device_id === ADDR });
      if (row.sender_device_id === ADDR) {
        logicalTime = Math.max(logicalTime, Number(row.logical_time) || 0);
      }
    } catch (_e) { /* другой ключ — не наша запись */ }
  }
  if (!msgs.length) return [];

  msgs.sort((a, b) => a.lt - b.lt);
  const empty = log.querySelector('.empty-chat');
  if (empty) empty.remove();
  for (const m of msgs) {
    const w = bubble(m.role, m.text);
    if (m.role === 'bot') renderBot(w, m.text);
    else addActions(w, { role: 'user', text: m.text });
  }
  renderHistoryList();
  return msgs;
}

/* Блок чека. Показывает ровно те поля, что пришли: если начисления не было
 * (202 queued), честно пишем «накапливается», а не рисуем нули как выплату. */
function receiptBlock(res) {
  const r = res.receipt;
  const el = document.createElement('div');
  el.className = 'receipt';

  if (!r) {
    const pend = res.pending_work ?? res.breakdown?.cwu ?? null;
    /* Порог приходит с сервера: он зависит от тира (base — 50, expert — 50
     * при границе округления 13, nano — 500), поэтому подставлять константу 50
     * в подпись нельзя — для nano она соврёт в 10 раз. Без ответа сервера
     * показываем только накопленное. */
    const thr = res.threshold ?? null;
    const progress = pend !== null && thr !== null
      ? `Накоплено: ${esc(pend)}/${esc(thr)} токенов до чека`
      : pend !== null
        ? `Накоплено: ${esc(pend)} токенов до чека`
        : null;
    const rawReason = res.reason || 'below_threshold';
    const reasonText = QUEUE_REASON_TEXT[rawReason] || rawReason;
    el.innerHTML =
      `<div class="row"><span>чек</span><b class="queued">не выпущен</b></div>` +
      (progress ? `<div class="row pending-line"><b>${progress}</b></div>` : '') +
      `<div class="row"><span>причина</span><b>${esc(reasonText)}</b></div>` +
      (pend !== null ? `<div class="row"><span>накоплено токенов</span><b>${esc(pend)}</b></div>` : '') +
      (thr ? `<div class="row"><span>порог чека</span><b>${esc(thr)}</b></div>` : '') +
      `<div class="row"><span>оплата</span><b>0 TAR (пока)</b></div>`;
    return el;
  }

  const b = res.breakdown || {};
  const sig = r.signature ? String(r.signature) : '';
  /* Чек, выпущенный demo-flush, помечен на сервере. Без пометки зритель видит
   * обычный чек на объём ниже порога и делает вывод, что порог не работает. */
  const demoBadge = r.demo ? `<div class="row"><span>источник</span><b class="queued">демо: порог обойдён</b></div>` : '';

  /* ===== Куда ушла комиссия =====
   * Цифры берутся из ответа, а не считаются на клиенте: процент, делённый в
   * браузере, разъедется с сервером при первой правке констант. Два разных
   * ответа сервера называют одни и те же деньги по-разному:
   *   локальный инференс — breakdown.burnTar / treasuryTar (верблюжий регистр);
   *   Tier 6 (внешний API) — receipt.burned_tar / receipt.treasury_tar и
   *   economics.cashback_tar (змейка, другая схема).
   * Поэтому читаем оба источника, а не один: иначе карточка чека Tier 6
   * молчала бы о том, что деньги ушли. */
  const eco = res.economics || {};
  const burnTar = Number(b.burnTar ?? r.burnTar ?? r.burned_tar ?? eco.burn_tar ?? 0);
  const treasuryTar = Number(b.treasuryTar ?? r.treasuryTar ?? r.treasury_tar ?? eco.treasury_tar ?? 0);
  const cashbackTar = Number(b.cashbackTar ?? r.cashbackTar ?? r.cashback_tar ?? eco.cashback_tar ?? res.cashback_tar ?? 0);
  const feeGross = Number(b.feeGrossTar ?? r.feeGrossTar ?? r.cost_tar ?? eco.fee_gross_tar ?? 0);
  /* Процент показываем только когда знаменатель есть: делить на ноль и
   * печатать «NaN%» хуже, чем не печатать процент вообще. */
  const pct = (v) => (feeGross > 0 ? ` (${(v / feeGross * 100).toFixed(1)}%)` : '');
  const feeRows =
    (burnTar > 0 || treasuryTar > 0
      ? `<div class="row fee-split"><span>сожжено</span><b>${fmt(burnTar)} TAR${pct(burnTar)}</b></div>` +
        `<div class="row fee-split"><span>в казну</span><b>${fmt(treasuryTar)} TAR${pct(treasuryTar)}</b></div>`
      : '') +
    (cashbackTar > 0
      ? `<div class="row fee-split"><span>кэшбэк</span><b class="sig-ok">+${fmt(cashbackTar)} TAR</b></div>`
      : '');

  /* seq есть только у локальных чеков. У Tier 6 в ответе лежит receipt_id,
   * а seq подписи — это константа 0, а не номер чека.
   *
   * Признак тира, а не «seq равен нулю»: у локального чека seq начинается с
   * единицы, но полагаться на это нельзя — при обнулении таблицы он снова
   * начнётся с 1, а контракт поля от тира не зависит. Печатать «#0» вместо
   * номера значило бы выдать служебную константу подписи за идентификатор. */
  const isTier6 = Number(r.tier) === 6;
  const seqLabel = !isTier6 && r.seq !== undefined && r.seq !== null
    ? `#${esc(r.seq)}`
    : esc(short(String(r.receipt_id || '—')));

  el.innerHTML =
    demoBadge +
    `<div class="row"><span>seq</span><b>${seqLabel}</b></div>` +
    `<div class="row"><span>CWU</span><b>${esc(b.cwu ?? r.cwu ?? 0)}</b></div>` +
    `<div class="row"><span>Fee</span><b>${fmt(b.feeRewardTar ?? r.feeRewardTar)} TAR</b></div>` +
    `<div class="row"><span>Block</span><b>${fmt(b.blockRewardTar ?? r.blockRewardTar)} TAR</b></div>` +
    `<div class="row"><span>итого</span><b>${fmt(b.rewardTar ?? r.rewardTar)} TAR</b></div>` +
    feeRows +
    `<div class="row"><span>подпись ${esc(r.signatureAlg || 'ed25519')}</span>` +
    `<b class="sig-ok" id="sig-${esc(r.seq)}-${esc(r.receipt_id || '')}">✓ ${esc(short(sig))}</b></div>`;

  // Проверка подписи настоящая, а не «зелёная галочка по умолчанию».
  const slot = el.querySelector('.row:last-child b');
  call('/receipt/verify', { method: 'POST', body: { receipt: r } })
    .then((v) => {
      if (!slot) return;
      /* `cumulativeValid: null` — это «сверять не с чем», а не «не сходится».
       *
       * У чека Tier 6 (внешний вызов) нет истории начислений воркера, и
       * нарастающий итог для него не определён: сервер честно отвечает null.
       * Проверка `v.signatureValid && v.cumulativeValid` считала null ложью и
       * печатала «✗ сумма не сходится» на ЧЕСТНОМ чеке — то есть верную
       * подпись показывала как ошибку. Это хуже, чем «не проверено»:
       * красный крест читается как подделка.
       *
       * Поэтому три состояния, а не два: подпись верна и сумма сошлась —
       * зелёное; подпись верна, сверки нет — зелёное с явной оговоркой;
       * подпись неверна или сумма разошлась — красное. */
      if (!v.signatureValid) {
        slot.textContent = '✗ подпись неверна';
        slot.className = 'sig-bad';
      } else if (v.cumulativeValid === null || v.cumulativeValid === undefined) {
        slot.textContent = `✓ подпись верна (${r.signatureAlg || 'ed25519'}) · сумма не сверяется`;
        slot.className = 'sig-ok';
      } else if (v.cumulativeValid) {
        slot.textContent = `✓ подпись верна (${r.signatureAlg || 'ed25519'})`;
        slot.className = 'sig-ok';
      } else {
        slot.textContent = '✗ сумма не сходится';
        slot.className = 'sig-bad';
      }
    })
    .catch((e) => {
      if (!slot) return;
      slot.textContent = e.code === 'RATE_LIMIT' ? '⏳ проверка позже' : '? не проверено';
      slot.className = 'queued';
    });

  return el;
}

/* ---------- Отправка ----------
 * Вынесена из submit-обработчика, потому что её же вызывает кнопка
 * «Повторить»: повтор — это тот же запрос без нового сообщения человека.
 */
/* Тексты для отказов подписи (2.31.3).
 *
 * ПОЧЕМУ СВОЯ КАРТА, А НЕ ТОЛЬКО СЕРВЕР. Сервер теперь тоже шлёт `message`
 * (server.js), но PWA показывает ошибку по `e.message`, а туда `call()`
 * кладёт `data.error` — машинный код (`client_signature rejected`,
 * `CLIENT_SIGNATURE_REQUIRED`). Английский код в пузыре участник пилота
 * прочитать не мог. Карта живёт на клиенте, чтобы понятный текст был даже
 * у старой версии сервера; `message` с сервера — второй пояс на случай,
 * если клиент отстал. */
const SIGNATURE_ERROR_TEXT = 'Ошибка подписи. Попробуйте обновить страницу или перезайти в кошелёк. Если не помогает — напишите нам.';
const SIGNATURE_ERROR_CODES = new Set([
  'client_signature rejected',
  'CLIENT_SIGNATURE_REQUIRED',
]);

/* Почему чек не выпущен — по-человечески.
 *
 * Английские коды `below_threshold` и `below_min_payout` человек на экране
 * читает как ошибку, хотя всё в порядке: работа накопилась и будет оплачена
 * следующим чеком. `below_min_payout` — отдельный случай: порог набран, но
 * эмиссия эпохи дала ноль, и копить дальше нельзя обещать быстрее. */
const QUEUE_REASON_TEXT = {
  below_threshold: 'работа накоплена, чек выпустится при достижении порога',
  below_min_payout: 'порог набран, но начисление этой эпохи нулевое — работа тоже накоплена',
};

const FALLBACK_REASONS = {
  no_workers: 'воркеров нет в сети — подключите свой ПК',
  worker_timeout: 'воркер не ответил за отведённое время — возможно, ПК спит',
  model_unavailable: 'воркер подключён, но модель на его ПК не загружена',
  worker_error: 'воркер вернул ошибку — смотрите его лог',
  external_api_error: 'внешний API не ответил — проверьте ключ и модель',
  /* Причины от самого воркера. «Ollama не запущена» — самая частая: человек
   * видит fetch failed в логе воркера и не понимает, что делать. Остальные
   * коды отличаются от неё действием, которое нужно предпринять.
   *
   * Почему текст называет `ollama list`, а не только «запустите Ollama»:
   * 11.11 владелец получил этот код при исправной на вид установке, а
   * причина была в повреждённом бинарнике. Совет «запустите» на такой
   * машине бесполезен — человек уже пробовал. Одна команда отделяет
   * «не запущена» от «не установлена/сломана» без похода в логи. */
  OLLAMA_NOT_RUNNING: 'Ollama не запущена или повреждена на вашем ПК. Запустите Ollama; если не помогает — проверьте, что команда `ollama list` работает в терминале, и при ошибке переустановите Ollama. Или выберите «Свой ключ» для работы через облако',
  OLLAMA_HTTP_ERROR: 'Ollama запущена, но вернула ошибку — посмотрите её лог и проверьте, что модель загружена',
  OLLAMA_EMPTY_RESPONSE: 'Ollama ответила пустым текстом — модель загружена, но не выдала ответ',
  OLLAMA_ERROR: 'Ollama недоступна по неизвестной причине — смотрите лог воркера',
  MODEL_NOT_CONFIGURED: 'На ПК воркера нет ни Ollama, ни облачного ключа — запустите Ollama или выберите «Свой ключ»',
  /* 2.29.32: облачная модель есть и отвечает, но её ответ целиком ушёл в
   * скрытые reasoning-токены, а текста не осталось. Совет «заведите ключ»
   * здесь был бы ложью — ключ работает. Действие другое: поднять бюджет
   * ответа или сменить модель на не-reasoning. */
  CLOUD_REASONING_ONLY: 'Модель ответила только «рассуждением», без текста: весь бюджет ответа ушёл на reasoning. Увеличьте Max tokens или выберите модель без reasoning',
  CLOUD_ERROR: 'Облачный провайдер не ответил — проверьте ключ и лимиты в кабинете провайдера, смотрите лог воркера',
};

/* ---------- Подпись клиента для POST /inference (2.29.30) ----------
 *
 * ЧТО ЭТО ЗАКРЫВАЕТ. С 2.29.25 сервер требует `client_signature`, если в
 * теле назван `clientAddress`: названный адрес — это плательщик, и без
 * подписи любой мог бы списать деньги с чужого кошелька. PWA же называла
 * адрес всегда (`body.clientAddress = ADDR`) и подписи не слала вовсе —
 * то есть каждый запрос из браузера отвечал 401 CLIENT_SIGNATURE_REQUIRED.
 * Гейт на сервере был прав, слепым был клиент.
 *
 * ПОЧЕМУ АДРЕС ВОРКЕРА ЕДЕТ ВМЕСТЕ С ПОДПИСЬЮ. Канонический payload
 * включает `workerAddress`, а сервер без него выбирает воркера сам
 * (`pickWorker`, взвешенный round-robin по живым). Подписать «того, кого я
 * вижу», а потом получить другого — значит гарантированно не сойтись в
 * подписи и обменять 401 на 400. Поэтому адрес и подпись уходят парой:
 * сервер уважает присланный адрес (`server.js`, `let workerAddress = ... body.workerAddress`).
 *
 * ЧЕГО ЭТО НЕ ДЕЛАЕТ. Не заменяет P2P-транспорт. Кнопка по-прежнему идёт
 * в HTTP; `TarNetGrant`/`TarNetWebRTC.sendTask` остаются для следующего шага.
 * Здесь чинится ровно тот путь, который сейчас ломается.
 */
let LIVE_WORKERS = [];

/* Обёртки над `/app/client-sign.js` (2.29.30).
 *
 * САМА ЛОГИКА ЗДЕСЬ НЕ ЖИВЁТ: каноническая строка `clientAddress:workerAddress:tier:sha256(prompt)`
 * и подпись лежат в модуле, который грузит тест §67. Причина та же, что у
 * `grant-sign.js`: строка подписи обязана совпасть с серверной байт в байт, а
 * код в `app.js` тестом не выполнить — значит осталась бы проверка
 * «выглядит правильно». Здесь только доступ к ключу: `IDENTITY.privKey` —
 * неизвлекаемый `CryptoKey`, наружу не отдаётся никогда.
 */
function clientSignModule() {
  return (typeof window !== 'undefined' && window.TarNetClientSign) || null;
}

/** Живой воркер для подписи по выбранной модели. `null` — брать нечего. */
function pickSignWorker(modelId) {
  const mod = clientSignModule();
  if (!mod) return null;
  return mod.pickWorker(LIVE_WORKERS, modelId);
}

/** Подписать запрос `/inference`. Возвращает `{ok, workerAddress, signature}`.
 *
 * Облачный путь (Tier 6) адреса воркера не имеет: там платит провайдер, а не
 * узел сети. Пустая строка — ровно то, что сервер подставит сам (двоеточие
 * в строке остаётся, а не пропадает).
 */
async function signInference({ clientAddress, prompt, tier, modelId }) {
  if (!IDENTITY?.privKey) return { ok: false, error: 'NO_KEY' };
  const mod = clientSignModule();
  if (!mod) return { ok: false, error: 'NO_SIGN_MODULE' };
  const t = String(tier || 'base');
  const workerAddress = t === '6' ? '' : (pickSignWorker(modelId) || '');
  if (t !== '6' && !workerAddress) return { ok: false, error: 'NO_WORKER' };
  const out = await mod.sign({
    clientAddress,
    prompt,
    tier: t,
    workerAddress,
    privateKey: IDENTITY.privKey,
  });
  if (!out.ok) return out;
  /* Диагностика 2.31.1: печатаем ровно те поля, что уходят в подпись, и
   * готовую каноническую строку. Без этого «client_signature rejected» с
   * сервера не отличить от расхождения ОДНОГО поля: строка подписи обязана
   * совпасть с серверной байт в байт. Приватного ключа в логе нет — только
   * адреса, тир, хеш промпта (не сам текст) и одноразовые nonce/timestamp. */
  console.log('[client-sign] подпись /inference:', {
    clientAddress,
    workerAddress,
    tier: t,
    promptHash: out.promptHash,
    nonce: out.nonce,
    timestamp: out.timestamp,
    payload: out.payload,
  });
  /* nonce и timestamp возвращаются вместе с подписью: сервер проверяет их
   * ПЕРЕД криптографией и гасит nonce атомарно. Отправить подпись, но не
   * отправить nonce, значит получить SIGNATURE_FIELDS_MISSING (2.29.30). */
  return {
    ok: true,
    workerAddress,
    signature: out.signature,
    nonce: out.nonce,
    timestamp: out.timestamp,
  };
}

/* ---------- P2P-путь (2.30.0) ----------
 *
 * ЧТО ЗДЕСЬ РЕШАЕТСЯ. До 2.30.0 кнопка отправки всегда шла в `POST /inference`,
 * а готовые `webrtc-client` / `grant-sign` / `settle-client` не вызывались
 * вовсе. Склейка живёт в `/app/p2p-submit.js` (её гоняет тест §72), здесь —
 * только предварительные условия и рендер.
 *
 * ПОЧЕМУ НЕ ПЫТАЕМСЯ ВСЕГДА. Соединение с полуживым воркером стоит до
 * двадцати секунд (ICE 5 с + канал 12 с + сигналинг 20 с) ДО отката на HTTP.
 * Платить эту задержку каждым вопросом ради редкого случая нельзя. Условие
 * дешёвое и честное: в `/health` уже пришло `active_p2p_workers > 0` — значит
 * канал задач у кого-то открыт. Ноль — P2P физически некуда идти, идём сразу
 * в HTTP без задержки.
 */
function p2pPrecondition({ modelId, selectedTier, body }) {
  if (!window.TarNetP2PSubmit || !window.TarNetWebRTC
    || !window.TarNetGrant || !window.TarNetSettle) return { ok: false, reason: 'NO_MODULES' };
  if (!IDENTITY?.privKey) return { ok: false, reason: 'NO_KEY' };
  if (!modelId) return { ok: false, reason: 'NO_MODEL' };
  if (selectedTier === 6) return { ok: false, reason: 'CLOUD_MODEL' };
  if (body && body.swarm === true) return { ok: false, reason: 'SWARM' };
  const ts = typeof selectedTier === 'number' ? selectedTier : null;
  if (ts !== null && ts >= 6) return { ok: false, reason: 'CLOUD_MODEL' };
  const h = (typeof lastHealth === 'object' && lastHealth) ? lastHealth : null;
  if (!h || Number(h.active_p2p_workers) <= 0) return { ok: false, reason: 'NO_P2P_WORKERS' };
  return { ok: true };
}

/* Один рендер ответа на оба транспорта.
 *
 * ЗАЧЕМ ФУНКЦИЯ. P2P и HTTP дают ответ разной формы, но показать его надо
 * одинаково: текст, трасса, чек, кнопка «Повторить», сохранение в историю.
 * Две копии этих вызовов разошлись бы на первой правке — ровно тот дефект
 * «два пути разбора», который в проекте ловили весь год. */
function renderAnswerInto(wrap, res, ms, promptText) {
  /* Сначала гасим индикатор ожидания (2.31.2). Его таймер пишет в тот же
   * `.bubble`, который сейчас заменит markdown-рендер: без остановки цифры
   * продолжали бы тикать поверх готового ответа. */
  if (typeof wrap.__stopThinking === 'function') wrap.__stopThinking();
  if (Number(res.cashback_tar) > 0) addCashback(Number(res.cashback_tar));
  renderBot(wrap, res.response || '(пустой ответ)');
  /* Трасса идёт НАД текстом ответа: сначала «как это сделано», потом сам
   * ответ. Вставляем перед .bubble, а не в конец — иначе блок уезжал бы под
   * чек, и связь «эта плашка про этот ответ» терялась бы. */
  const bubbleEl = wrap.querySelector('.bubble');
  if (bubbleEl) wrap.insertBefore(traceBox(res, ms), bubbleEl);
  wrap.appendChild(receiptBlock(res));
  addActions(wrap, { role: 'bot', text: res.response || '', prompt: promptText });
  syncSave('bot', res.response || '');
}

async function sendPrompt(prompt, opts = {}) {
  if (chatBusy) return;
  const text = String(prompt || '').trim();
  if (!text) return;

  const btn = $('sendBtn');
  chatBusy = true;
  btn.disabled = true;
  $('chatHint').textContent = '';

  const empty = log.querySelector('.empty-chat');
  if (empty) empty.remove();

  /* При повторе сообщение человека уже висит в ленте — не дублируем его,
   * иначе после трёх «Повторить» в истории будет четыре одинаковых вопроса. */
  if (!opts.retryOf) {
    const u = bubble('user', text);
    addActions(u, { role: 'user', text });
    /* Очистка и сброс высоты — только здесь, после реальной отправки.
     * В submit-обработчике так делать нельзя: при chatBusy === true
     * sendPrompt выходит раньше, и сброс стёр бы набранный текст,
     * который никуда не ушёл. autoGrow объявлена ниже как function —
     * поднимается, поэтому вызов отсюда корректен. */
    $('prompt').value = '';
    autoGrow($('prompt'));
    syncSave('user', text);
  }

  const thinking = thinkingBubble();

  /* Причина P2P-отката для подсказки под полем. Живёт ВСЮ функцию, а не
   * блок: объявление внутри блока было бы невидимо в ветке рендера ниже,
   * и `p2pFallbackReason` стала бы глобальной записью в строгом режиме. */
  let p2pFallbackReason = null;

  try {
    const body = {
      prompt: text,
      adapterId: $('adapter').value || undefined,
      /* clientAddress фиксирован: без него сервер создавал бы новый
       * кошелёк на каждый вопрос и мусорил в БД. */
      clientAddress: ADDR,
    };
    /* Память диалога (2.29.1).
     *
     * `messages` отправляется ТОЛЬКО когда в диалоге есть предыдущие ходы.
     * При первом вопросе остаётся прежний формат с одним `prompt`: сервер
     * и так построит из него односообщенческую историю, а лишнее поле —
     * лишний повод для PROMPT_MESSAGES_MISMATCH.
     *
     * Последний ход обязан совпасть с `prompt` — сервер именно это и
     * сверяет, и не совпадение это отказ, а не подгонка молча. */
    const history = await messagesForInference(text);

    /* RAG (2.29.5): контекст из загруженных документов.
     *
     * ПОЧЕМУ ЗДЕСЬ, А НЕ ВНУТРИ messagesForInference. Та функция отвечает
     * за историю диалога и её контракт с сервером (последний ход = `prompt`);
     * искать документы внутри неё значило бы, что всякий вызов истории
     * (например, отрисовка) тянет эмбеддинги.
     *
     * ПОЧЕМУ ЧЕРЕЗ `system`. Контекст — рамка, а не реплика человека:
     * положить его в `user` значило бы соврать модели о том, кто это сказал,
     * и сломать сверку PROMPT_MESSAGES_MISMATCH (последний user ≠ prompt).
     *
     * ИСКЛЮЧЕНИЕ ДЛЯ ПЕРВОГО ВОПРОСА. Без истории body.messages не шлётся
     * (лишнее поле = лишний повод для расхождения), но с контекстом
     * отправить его ОБЯЗАТЕЛЬНО: иначе RAG молча не работал бы ровно
     * в самом частом случае — первый вопрос по загруженному документу. */
    let ragCtx = '';
    const kb = window.TarNetKnowledge;
    if (kb && typeof kb.contextFor === 'function') {
      try { ragCtx = await kb.contextFor(text); } catch (_e) { ragCtx = ''; }
    }
    const withCtx = ragCtx
      ? [{ role: 'system', content: ragCtx }, ...history]
      : history;
    if (withCtx.length > 1 || ragCtx) body.messages = withCtx;
    /* modelId шлём только если выбрана конкретная модель: пустое значение
     * означает «базовая», и тогда сервер берёт BASE_MODEL сам. */
    const modelId = $('model')?.value;
    if (modelId) body.modelId = modelId;

    /* Private Swarm: флаг отправляется ТОЛЬКО когда человек его включил и
     * галочка не погашена. Погашенная галочка (меньше двух воркеров) означает
     * «параллели сейчас не будет» — отправлять её всё равно значило бы
     * обещать её в интерфейсе. Поле `swarm` сервер читает строго как === true. */
    const swarmEl = $('swarmMode');
    if (swarmEl && swarmEl.checked && !swarmEl.disabled) body.swarm = true;

    /* Режим синтеза отправляется ТОЛЬКО вместе с самим Swarm.
     *
     * Сервер по умолчанию работает в `race` — первый ответ побеждает,
     * второй снимается. `synthesis` ждёт оба и выбирает лучший по
     * правилам `swarm-synthesis.js`. Отправить режим без флага `swarm`
     * значило бы просить сравнение, которого не будет: сервер вернёт
     * обычный одиночный ответ, а интерфейс покажет выбранный режим.
     *
     * Проверяем `body.swarm`, а не галочку заново: между двумя чтениями
     * DOM состояние могло измениться, и два поля ушли бы вразнобой. */
    const synthEl = $('swarmSynthesis');
    if (body.swarm === true && synthEl && synthEl.checked && !synthEl.disabled) {
      body.swarmMode = 'synthesis';
    }

    /* Оплата из внутреннего баланса TAR: комиссия 2% вместо 5%.
     *
     * Сервер принимает режим только при названном клиенте и явном
     * `paymentMode: 'TAR_UTILITY'` — без этого поля льготная ставка не
     * включалась никогда, и `/summary` честно показывал `totalUtilizedTar: 0`
     * при исправном механизме. Именно поэтому метрика была нулевой: её
     * просто никто не вызывал.
     *
     * Стоит ПОСЛЕ объявления modelId, а не до: обращение к `const` выше её
     * строки — ReferenceError в temporal dead zone, то есть падение на
     * каждом запросе.
     *
     * Только для локального контура: у Tier 6 комиссия списывается другой
     * веткой (`reserveTier6Fee` → `debit(..., 'spend')`), и `paymentMode`
     * там не читается вовсе — отправлять его значило бы обещать скидку,
     * которой не будет. */
    const tarUtilEl = $('tarUtil');
    const isCloudModel = modelId ? MODEL_INFO.get(modelId)?.tier === 6 : false;
    /* Гейт по `disabled`, а не только по `checked`.
     *
     * Галочка гасится при пустом балансе и снимается через `checked = false`,
     * но полагаться только на это нельзя: `disabled` — единственное поле,
     * которое ставит сам браузер, и только оно переживает любую будущую
     * правку текста выше. Отправить `TAR_UTILITY` с счёта, где денег меньше
     * цены вызова, значит обещать списание, которое сервер не выполнит. */
    if (tarUtilEl && tarUtilEl.checked && !tarUtilEl.disabled && !isCloudModel) {
      body.paymentMethod = 'TAR';
      body.paymentMode = 'TAR_UTILITY';
    }

    /* ===== Tier 6: свой ключ провайдера =====
     * tier: 6 отправляется только когда выбрана ОБЛАЧНАЯ модель.
     *
     * Раньше флагом служило наличие ключа — и с сохранённым ключом любой
     * локальный запрос уходил как tier 6. Сервер отвечал
     * 400 TIER6_MODEL_REQUIRED, то есть чат ломался целиком для всех, кто
     * ключ ввёл. Ключ сам по себе не должен менять тир: он лишь разрешает
     * показать облачные модели в списке.
     *
     * Заголовок живёт ровно один запрос и не попадает ни в историю, ни в
     * кэш. Для локальной модели он не нужен вовсе. */
    const byok = byokKey();
    const reqOpts = { method: 'POST', body };
    const selectedTier = modelId ? MODEL_INFO.get(modelId)?.tier : null;
    if (byok && selectedTier === 6) {
      body.tier = '6';
      reqOpts.headers = { 'X-Provider-Key': byok };
    }

    /* Подпись клиента и адрес воркера — парой (2.29.30). Без подписи
     * сервер отвечает 401 на любой названный адрес, а без адреса воркера
     * подпись не сойдётся с тем, кого сервер выберет сам. */
    let noWallet = false;
    let signFailure = null;
    if (IDENTITY?.privKey) {
      const signed = await signInference({
        clientAddress: body.clientAddress,
        prompt: body.prompt,
        tier: body.tier || 'base',
        modelId,
      });
      if (signed.ok) {
        body.workerAddress = signed.workerAddress;
        body.client_signature = signed.signature;
        /* nonce и timestamp едут рядом с подписью, но ВХОДЯТ в неё:
         * сервер отклоняет их подмену (строка подписи не сойдётся) и
         * гасит nonce атомарно. Без этих полей — SIGNATURE_FIELDS_MISSING. */
        body.nonce = signed.nonce;
        body.timestamp = signed.timestamp;
      } else {
        /* ЛЮБАЯ неудача подписи, а не только NO_WORKER.
         *
         * Здесь стояло `else if (signed.error === 'NO_WORKER')`, и остальные
         * коды — NO_WEBCRYPTO (нет WebCrypto), NO_CLIENT_ADDRESS, исключение
         * из `sign()` — оставляли clientAddress в теле БЕЗ подписи. Сервер
         * честно отвечал на это ровно тем 401 CLIENT_SIGNATURE_REQUIRED,
         * который релиз и должен был убрать: «адрес назван — платить чужими
         * деньгами нельзя». То есть гейт сервера был прав, а клиент уходил в
         * него мимо обработанной ветки.
         *
         * Правило то же, что у ветки «ключа нет»: назвать плательщика без
         * подписи нельзя. Снимаем адрес и отдаём выбор серверу — он создаст
         * одноразовый кошелёк под этот вызов. Воркеров нет — сервер ответит
         * 503 no_workers, и человек увидит причину, а не 401. */
        signFailure = signed.error || 'SIGN_FAILED';
        delete body.clientAddress;
        delete body.client_signature;
        delete body.workerAddress;
        delete body.nonce;
        delete body.timestamp;
        noWallet = true;
        console.warn('подпись /inference не собралась:', signFailure,
          '— запрос уйдёт без плательщика');
      }
    } else {
      /* Ключа нет (Safari < 17, IndexedDB отказала). Назвать адрес без
       * подписи — гарантированный 401. Отдаём выбор серверу: он создаст
       * одноразовый кошелёк под этот вызов и платить с чужого не станет. */
      delete body.clientAddress;
      noWallet = true;
    }

    /* ===== P2P-путь (2.30.0) =====
     * Порядок внутри `submitOverP2p` — канал → модели → грант → settle —
     * продиктован контрактом: `modelHash` есть только у воркера, по каналу.
     * Здесь мы только пробуем и, если не сложилось, ЧЕСТНО идём в HTTP. */
    const pre = p2pPrecondition({ modelId, selectedTier, body });
    /* Причина отказа — В КОНСОЛЬ. Раньше этот выход был молчаливым: запрос
     * уходил в HTTP, и «почему P2P не работает» приходилось выяснять по БД
     * и догадкам. У второй ветки (submitOverP2p вернул ошибку) лог был, у
     * этой — нет, хотя она срабатывает чаще: достаточно нуля в
     * `active_p2p_workers` или отсутствующего модуля. Диагностика без
     * доказательства — то же гадание, только с другой стороны. */
    if (!pre.ok) {
      console.warn('[p2p] precondition failed:', pre.reason);
    }
    if (pre.ok) {
      const p2pT0 = performance.now();
      let p2p = null;
      try {
        p2p = await window.TarNetP2PSubmit.submitOverP2p({
          prompt: text,
          modelId,
          tier: 'base',
          adapterId: body.adapterId,
          paymentMethod: body.paymentMethod,
          paymentMode: body.paymentMode,
        });
      } catch (e) {
        p2p = { ok: false, reason: 'P2P_THREW', detail: String(e && e.message ? e.message : e) };
      }

      if (p2p && p2p.ok === true) {
        const p2pMs = Math.round(performance.now() - p2pT0);
        /* Форма, которую ждут `traceBox`/`receiptBlock`: текст, чек ЛЕДЖЕРА,
         * разбивка денег и адрес воркера. `provider` не ставим намеренно —
         * ответ пришёл от узла сети, а не из облака. */
        const shaped = {
          response: p2p.text,
          receipt: p2p.receipt,
          breakdown: p2p.breakdown,
          workerAddress: p2p.workerAddress,
          model: p2p.model,
          dispatchedVia: 'p2p',
          grantTaskId: p2p.grantTaskId,
          cashback_tar: p2p.breakdown ? p2p.breakdown.cashbackTar : 0,
          /* Плата не записалась (402/202): чек леджера пуст, и выдавать его за
           * оплату нельзя. Причина видна в карточке чека. */
          ...(p2p.settled === true ? {} : { reason: 'p2p_settle_not_committed' }),
        };
        renderAnswerInto(thinking, shaped, p2pMs, text);
        if (p2p.settled !== true) {
          $('chatHint').textContent = '⚠️ Ответ получен по P2P, но платёж не записан: '
            + 'чек появится, когда работа наберёт порог или клиент пополнит баланс';
        }
        return;
      }

      /* Откат — ЯВНЫЙ. Причина уходит в консоль фиксированной строкой и в
       * подсказку под полем: молчаливый переход на HTTP выдал бы HTTP-ответ
       * за P2P-транспорт, а это ровно тот класс утверждений без
       * доказательства, который проект ловит весь год. */
      const why = (p2p && (p2p.reason || p2p.error)) || 'P2P_FAILED';
      console.warn('[p2p] P2P path failed, using HTTP /inference', why,
        (p2p && p2p.detail) || '');
      p2pFallbackReason = why;
    }

    /* Время меряем здесь, на клиенте, и только вокруг запроса. В теле
     * /inference поля длительности нет: подставить «420 мс» из макета значило
     * бы показать измерение, которого не было. */
    const t0 = performance.now();
    let res;
    try {
      res = await call('/inference', reqOpts);
    } catch (e) {
      /* Публичный ключ этого устройства не на сервере: адрес есть, подпись
       * есть, а проверить её нечем. Это не «подпись неверна» — это
       * отсутствующая регистрация. Повторяем без адреса один раз, чтобы
       * чат не умирал на пустой БД, и говорим об этом прямо. */
      const unknownAddr = e.status === 400
        && /unknown clientAddress/i.test(String(e.message || ''));
      if (!unknownAddr || noWallet) throw e;
      delete body.clientAddress;
      delete body.client_signature;
      delete body.workerAddress;
      delete body.nonce;
      delete body.timestamp;
      noWallet = true;
      res = await call('/inference', reqOpts);
    }
    const elapsedMs = Math.round(performance.now() - t0);

    /* Кэшбэк, трасса, чек, «Повторить» и сохранение — ОДНИМ путём для обоих
     * транспортов. Копия этих вызовов разошлась бы с P2P-веткой на первой
     * правке, и HTTP-ответ показывался бы иначе, чем P2P-ответ. */
    renderAnswerInto(thinking, res, elapsedMs, text);
    if (p2pFallbackReason) {
      $('chatHint').textContent = `⚠️ P2P недоступен (${p2pFallbackReason}) — ответ получен через HTTP`;
    }

    if (res.source === 'deterministic_fallback' || res.fallback_reason) {
      /* Причина приходит с сервера готовым кодом. Переводим только известные
       * значения: неизвестный код показываем как есть, а не прячем за
       * вежливой фразой — иначе новая причина станет невидимой. */
      const code = res.fallback_reason;
      const why = code ? (FALLBACK_REASONS[code] || code) : 'модель не подключена (llm_mode = deterministic_fallback)';
      /* Дословный текст от Ollama показывается рядом с переводом кода.
       * Разница практическая: код «OLLAMA_HTTP_ERROR» говорит «посмотрите
       * лог», а текст «llama-server binary not found» сразу называет
       * действие — переустановить. Человек не должен искать одно в другом. */
      const detail = res.errorDetail ? ` — ${res.errorDetail}` : '';
      $('chatHint').textContent = `⚠️ Причина: ${code || 'deterministic_fallback'} (${why})${detail}`;
    }
  } catch (e) {
    /* Индикатор гасим ПЕРВЫМ: текст ошибки пишется в тот же `.bubble`, и
     * тикающие секунды дописывались бы в конец причины отказа. */
    if (typeof thinking.__stopThinking === 'function') thinking.__stopThinking();
    const b = thinking.querySelector('.bubble');
    if (b) {
      /* details с сервера — человеческая причина, а не код. Голое
       * «PROVIDER_AUTH_FAILED» не говорит, ЧТО не так с ключом: человек
       * идёт проверять баланс провайдера, лимиты и сеть. Причина от
       * адаптера называет провайдера и ожидаемый формат ключа. */
      const why = e.data && typeof e.data.details === 'string' ? e.data.details : '';
      /* Отказ подписи — единственный код, который переводим на клиенте
       * сами, а не печатаем как есть. Причина — не техническая тайна, а
       * действие человека: обновить страницу или перезайти в кошелёк.
       * `message` с сервера приоритетнее своей карты (он может быть точнее
       * для конкретной причины), но если его нет — берём свой текст, чтобы
       * английский код не доехал до участника пилота. */
      const isSignatureReject = SIGNATURE_ERROR_CODES.has(String(e.message || ''))
        || SIGNATURE_ERROR_CODES.has(String(e.data?.code || ''))
        || SIGNATURE_ERROR_CODES.has(String(e.data?.error || ''));
      const srvMsg = e.data && typeof e.data.message === 'string' && e.data.message.trim()
        ? e.data.message.trim() : '';
      const shown = isSignatureReject
        ? (srvMsg || SIGNATURE_ERROR_TEXT)
        : e.message;
      b.textContent = why ? `Ошибка: ${shown}\n${why}` : `Ошибка: ${shown}`;
      b.classList.add('error-bubble');

      /* 402 — не поломка, а нехватка тестовых денег на комиссию Tier 6.
       *
       * ПОЧЕМУ КНОПКА, А НЕ ТЕКСТ «получите faucet». Раньше человек видел
       * «INSUFFICIENT_FUNDS» и должен был сам догадаться, что кнопка лежит
       * в другом блоке страницы, и что она прокручивается ниже. Кнопка здесь
       * стоит там, где возникла проблема, и делает ровно один шаг.
       *
       * Ставим только на 402, а не на любую ошибку: faucet не лечит сбой
       * сети или чужой ключ, и кнопка рядом с ними была бы ложным советом. */
      if (Number(e.status) === 402) {
        const row = document.createElement('div');
        row.className = 'row faucet-inline';
        const btnF = document.createElement('button');
        btnF.type = 'button';
        btnF.className = 'btn ghost small brand-cta';
        btnF.textContent = 'Получить Faucet — 0.01 TAR';
        const noteF = document.createElement('span');
        noteF.className = 'hint tiny';
        const need = e.data && Number(e.data.needed_tar);
        noteF.textContent = need
          ? `нужно ${fmt(need)} TAR на комиссию — выдача один раз на адрес`
          : 'не хватает баланса на комиссию — выдача один раз на адрес';
        btnF.addEventListener('click', async () => {
          btnF.disabled = true;
          noteF.textContent = 'запрашиваем…';
          try {
            const r = await call('/faucet/claim', { method: 'POST', body: { address: ADDR } });
            noteF.textContent = `+${fmt(r.creditedTar)} TAR · баланс ${fmt(r.balanceTar)} — повторите запрос`;
            await refreshBalance();
            /* Строку faсet в боковой панели тоже обновляем: иначе там
             * осталась бы живая кнопка, хотя выдача уже была. */
            if (typeof refreshFaucet === 'function') refreshFaucet();
          } catch (err) {
            if (err.data && err.data.error === 'ALREADY_CLAIMED') {
              noteF.textContent = 'faucet уже получен — деньги на комиссию есть, повторите запрос';
            } else {
              noteF.textContent = `не вышло: ${err.message}`;
              btnF.disabled = false;
            }
          }
        });
        row.appendChild(btnF);
        row.appendChild(noteF);
        thinking.appendChild(row);
      }
    }
  } finally {
    chatBusy = false;
    btn.disabled = false;
    log.scrollTop = log.scrollHeight;
  }
}

/* Автовысота поля ввода: в покое одна строка, растёт до 160px, дальше
 * скролл. Без этого textarea с rows="1" либо обрезал бы многострочный
 * запрос, либо всегда занимал три строки пустым. */
function autoGrow(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 160) + 'px';
}

$('prompt').addEventListener('input', (ev) => autoGrow(ev.target));

/* Подсказки в пустом состоянии. Подставляют текст в поле, а не отправляют
 * сразу: человек может поправить формулировку вместо того, чтобы получить
 * ответ на чужой вопрос. */
document.querySelectorAll('.suggest').forEach((btn) => {
  btn.addEventListener('click', () => {
    const p = $('prompt');
    p.value = btn.dataset.prompt || btn.textContent.trim();
    p.focus();
    autoGrow(p);
  });
});

$('chatForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  sendPrompt($('prompt').value);
});

/* Enter отправляет, Shift+Enter — перенос строки. На телефоне Enter в
 * textarea обычно означает «отправить», и это ожидаемо. */
$('prompt').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey) {
    ev.preventDefault();
    $('chatForm').requestSubmit();
  }
});

/* ---------- Баланс ---------- */
async function refreshBalance() {
  $('walletAddr').textContent = `кошелёк: ${ADDR}`;
  try {
    const b = await call(`/balance/${ADDR}`);
    $('balanceVal').textContent = fmt(b.balanceTar);
    TAR_BALANCE = Number(b.balanceTar) || 0;
  } catch (e) {
    // 404 = узла ещё нет в сети: это нормальное состояние нового устройства.
    if (e.status === 404) {
      $('balanceVal').textContent = '0.000000';
      TAR_BALANCE = 0;
    } else {
      /* Сетевой отказ — это НЕ «ноль на счету». Оставляем `null`, чтобы
       * галочка не погасла с текстом про нехватку денег, которых мы не
       * проверяли. */
      $('balanceVal').textContent = '—';
      TAR_BALANCE = null;
    }
  }
  /* Пересчёт галочки идёт ЗДЕСЬ, а не в понеле вкладки: баланс меняется
   * после faucet'а и после каждого списания, а подпись про цену вызова
   * должна отражать именно его. */
  syncContourToModel();
  /* Сайдбар читает УЖЕ отрисованное значение, а не ходит в /balance второй
   * раз: две цифры из двух запросов на одном экране могут разойтись, и
   * человек увидит два разных баланса сразу. */
  syncSidebar();
}

$('refreshBal').addEventListener('click', refreshBalance);

/* ---------- Резервная копия ключа (2.31.5) ---------- */
function setBackupState(text, kind) {
  const el = $('backupState');
  if (!el) return;
  el.className = 'mono dim tiny addr-line' + (kind ? ` text-${kind}` : '');
  el.textContent = text;
}

$('backupDownload')?.addEventListener('click', () => {
  if (!IDENTITY?.seedHex) {
    /* Старые случайные ключи (до 2.31.5) seed'а не имеют. Честно говорим
     * это, а не прячем кнопку: человек должен знать, что его кошелёк из
     * этого браузера не бэкапится, а не думать, что копия уже есть. */
    setBackupState('этот кошелёк создан до 2.31.5 и не подлежит бэкапу — seed отсутствует. Откройте новый кошелёк, чтобы получить копию.', 'warn');
    return;
  }
  const r = downloadKeyBackup();
  if (r.ok) setBackupState(`копия сохранена: tarnet-key-${r.address.slice(2, 10)}.json — храните файл как пароль`, 'ok');
  else setBackupState('не удалось сохранить копию', 'danger');
});

$('backupRestoreBtn')?.addEventListener('click', () => $('backupFile')?.click());

$('backupFile')?.addEventListener('change', async (ev) => {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  setBackupState('читаю файл…');
  try {
    const text = await file.text();
    const parsed = await parseKeyBackup(text);
    /* Пишем ПОСЛЕ полной проверки: разбор и сверка адреса идут выше, и
     * неверный файл не затрёт рабочий кошелёк — иначе одна опечатка в
     * выборе файла уничтожила бы аккаунт.
     *
     * ПРЕДУПРЕЖДЕНИЕ про существующий ключ. Восстановление заменяет текущий
     * ключ устройства. Если человек не сделал копию текущего кошелька, его
     * баланс останется висеть на прежнем адресе без ключа. Спрашиваем явно,
     * и спрашиваем ПОСЛЕ проверки файла, чтобы не тратить согласие дважды. */
    const current = IDENTITY?.address;
    if (current && current.toLowerCase() !== parsed.address.toLowerCase()) {
      const okGo = window.confirm(
        `Восстановить ключ ${parsed.address.slice(0, 10)}…? Текущий кошелёк этого браузера (${current.slice(0, 10)}…) будет замещён; его баланс без своей копии останется недоступен.`,
      );
      if (!okGo) { setBackupState('восстановление отменено'); return; }
    }
    const addr = await applyKeyBackup(parsed);
    ADDR = addr;
    setBackupState(`ключ восстановлен: ${addr} — обновите страницу`, 'ok');
    if ($('walletAddr')) $('walletAddr').textContent = `кошелёк: ${addr}`;
    await refreshBalance();
  } catch (e) {
    setBackupState(`не удалось восстановить: ${e.message}`, 'danger');
  } finally {
    /* Сбрасываем input: иначе повторный выбор того же файла не вызовет
     * событие change, и вторая попытка молча ничего не сделает. */
    if (ev.target) ev.target.value = '';
  }
});

/* ---------- Cross-Compute ----------
 * Замкнутый цикл $TAR по одному адресу: заработал на своём ПК — потратил на
 * облако и комиссии сети — осталось сальдо.
 *
 * Почему это отдельный запрос, а не сумма двух уже отрисованных чисел:
 * баланс (`/balance`) — текущие деньги на счету, а заработано/потрачено —
 * НАКОПЛЕННЫЕ суммы за всю историю. Они не равны и не обязаны быть равны:
 * баланс уменьшается от трат, а «потрачено» растёт навсегда. Сложить их в
 * браузере значило бы вычесть одно из другого дважды.
 *
 * Подпись «сальдо», а не «ROI»: ROI — это про вложенное и возвращённое, а
 * здесь просто разность двух сумм в токене без рыночной цены. */
async function refreshCrossCompute() {
  const card = $('crossComputeCard');
  if (!card || !ADDR) return;
  const set = (id, text, cls) => {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    el.className = cls ? `cc-val ${cls}` : 'cc-val';
  };
  try {
    const c = await call(`/cross-compute/${ADDR}`);
    set('ccEarned', `${fmt(c.earnedTar)} TAR`);
    set('ccSpent', `${fmt(c.spentTar)} TAR`);
    const net = Number(c.netTar) || 0;
    /* Цвет только у сальдо: если красить все три числа, цвет перестаёт
     * что-либо значить и становится украшением. */
    set('ccNet', `${net > 0 ? '+' : ''}${fmt(net)} TAR`, net > 0 ? 'pos' : net < 0 ? 'neg' : '');
    $('ccCalls').textContent = `чеков: ${c.receipts} · вызовов: ${c.tier6Calls + c.networkCalls}`;
    /* Разбивку показываем только когда есть что разбивать: две нулевые
     * строки в пустом состоянии выглядят как сломанный виджет. */
    const split = [];
    if (c.breakdown.cloudTar > 0) split.push(`облако ${fmt(c.breakdown.cloudTar)}`);
    if (c.breakdown.networkTar > 0) split.push(`сеть ${fmt(c.breakdown.networkTar)}`);
    $('ccSplit').textContent = split.length ? `из них: ${split.join(' · ')} TAR` : '';
    $('ccNote').textContent = c.receipts
      ? `Считается по ${c.receipts} чекам и комиссиям этого адреса. TAR не торгуется — это не доход в деньгах.`
      : 'Пока нет ни чеков, ни трат: подключите воркер или сделайте вызов, и цифры появятся.';
  } catch (_e) {
    /* Сетевой сбой не должен выглядеть как нули: «0 TAR» — это утверждение
     * о заработке, а «—» — честное «не знаю». */
    set('ccEarned', '—');
    set('ccSpent', '—');
    set('ccNet', '—');
    $('ccCalls').textContent = 'нет данных';
    $('ccSplit').textContent = '';
    $('ccNote').textContent = 'Не удалось получить данные: сервер не ответил.';
  }
}

/* ---------- Мои заработанные TAR (2.18.0) ----------
 * Зачем: `/receipts/:worker` существует с самого леджера, но PWA его не
 * вызывал. Человек видел итог «Заработано» и не мог проверить, из чего он
 * сложился: четыре задачи и тысяча выглядят одинаково.
 *
 * Порядок в списке — по `workerSeq` этого адреса, а не по глобальному `seq`:
 * между двумя чеками одного воркера вклиниваются десятки чужих, и нумерация
 * с дырами читается как пропущенные выплаты. */
const EARN_PAGE = 25;
let earnLimit = EARN_PAGE;

function earnRow(r) {
  const row = document.createElement('div');
  row.className = 'row';
  row.style.flexDirection = 'column';
  row.style.alignItems = 'flex-start';
  row.style.gap = '2px';

  const title = document.createElement('p');
  title.className = 'mono tiny';
  title.style.margin = '0';
  /* textContent везде: adapterId и tier приходят с сервера, и вставка их
   * как разметки позволила бы подсунуть тег через имя модели. */
  title.textContent = `+${fmt(r.rewardTar)} TAR · CWU ${r.cwu} · ${r.tier}`;

  /* Дату показываем в местной зоне: `timestamp` — мс UTC, и «03.11 22:32»
   * на экране должно совпадать с тем, что человек помнит, а не с UTC. */
  const d = new Date(Number(r.timestamp) || 0);
  const when = Number.isFinite(d.getTime())
    ? d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    : '—';
  const sub = document.createElement('p');
  sub.className = 'dim tiny addr-line';
  sub.style.margin = '0';
  /* `workerSeq` может быть null у очень старых чеков — тогда номер не
   * выводим вовсе, а не печатаем «null» рядом с датой. */
  const pos = r.workerSeq === null || r.workerSeq === undefined ? '' : `#${r.workerSeq} · `;
  const model = r.adapterId ? ` · ${r.adapterId}` : '';
  sub.textContent = `${pos}${when}${model}`;

  row.appendChild(title);
  row.appendChild(sub);
  return row;
}

async function refreshEarn(reset) {
  const box = $('earnList');
  const st = $('earnState');
  const more = $('earnMore');
  const cnt = $('earnCount');
  if (!box || !ADDR) return;
  if (reset) { earnLimit = EARN_PAGE; box.textContent = ''; }

  try {
    const rows = await call(`/receipts/${ADDR}?limit=${earnLimit}`);
    const list = Array.isArray(rows) ? rows : [];
    box.textContent = '';
    if (!list.length) {
      if (st) st.textContent = 'чеков пока нет: подключите воркер, и здесь появятся выполненные задачи';
      if (cnt) cnt.textContent = '0';
      if (more) more.hidden = true;
      return;
    }
    list.forEach((r) => box.appendChild(earnRow(r)));
    /* Сумму за показанную страницу не печатаем как итог: при пагинации
     * «итого» по неполному списку было бы заниженным и выглядело бы как
     * потерянные деньги. Итог живёт в Cross-Compute выше. */
    if (cnt) cnt.textContent = `чеков: ${list.length}${list.length >= earnLimit ? '+' : ''}`;
    if (st) st.textContent = '';
    if (more) more.hidden = list.length < earnLimit;
  } catch (e) {
    /* Сбой сети — это «не знаю», а не «не заработал»: пустой список без
     * пояснения читался бы как ноль начислений. */
    if (st) st.textContent = e.code === 'RATE_LIMIT' ? e.message : `не смог прочитать историю: ${e.message}`;
  }
}

$('earnMore')?.addEventListener('click', async () => {
  earnLimit += EARN_PAGE;
  await refreshEarn(false);
});

/* ---------- Faucet ----------
 * Состояние читается из /faucet/status, а не из localStorage: выдачу
 * помнит только сервер, и после смены устройства браузерная память
 * сказала бы «не получал», а сервер ответил бы 400.
 *
 * Кнопка не прячется после выдачи, а гаснет и получает truthful подпись:
 * если человек сменит адрес (другой профиль), состояние пересчитается.
 */
const FAUCET_AMOUNT = 0.01;

async function refreshFaucet() {
  const row = document.querySelector('.faucet-row');
  const btn = $('faucetBtn');
  const note = $('faucetState');
  if (!btn || !note) return;

  try {
    const st = await call(`/faucet/status/${ADDR}`);
    if (st.claimed) {
      btn.disabled = true;
      if (row) row.dataset.done = '1';
      note.textContent = `получено ${fmt(st.amountTar)} TAR — один раз на адрес`;
    } else {
      btn.disabled = false;
      if (row) delete row.dataset.done;
      note.textContent = 'тестовые деньги для комиссии Tier 6';
    }
  } catch (_e) {
    /* Сеть лежит — не блокируем кнопку: пусть попытка расскажет сама. */
    btn.disabled = false;
    note.textContent = 'тестовые деньги для комиссии Tier 6';
  }
}

async function claimFaucet() {
  const btn = $('faucetBtn');
  const note = $('faucetState');
  if (!btn || btn.disabled) return;

  btn.disabled = true;
  note.textContent = 'запрашиваем…';
  try {
    const r = await call('/faucet/claim', { method: 'POST', body: { address: ADDR } });
    note.textContent = `+${fmt(r.creditedTar)} TAR · баланс ${fmt(r.balanceTar)}`;
    const row = document.querySelector('.faucet-row');
    if (row) row.dataset.done = '1';
    await refreshBalance();
  } catch (e) {
    /* 400 ALREADY_CLAIMED — не ошибка сети, а нормальное состояние.
     * Показываем это как факт, а не как сбой. */
    if (e.data && e.data.error === 'ALREADY_CLAIMED') {
      note.textContent = 'faucet уже получен этим адресом';
      const row = document.querySelector('.faucet-row');
      if (row) row.dataset.done = '1';
    } else {
      note.textContent = `не вышло: ${e.message}`;
      btn.disabled = false;
    }
  }
}

{
  const btn = $('faucetBtn');
  if (btn) btn.addEventListener('click', claimFaucet);
}

/* ---------- Свой ключ провайдера (Tier 6, BYOK) ----------
 * Ключ лежит ТОЛЬКО в localStorage этого устройства. На сервер он уходит
 * единственным способом — заголовком X-Provider-Key на время одного
 * запроса; в историю чата, в /chat/sync и в логи он не попадает.
 * Это не удобство, а условие: ключ — деньги владельца.
 */
const LS_BYOK = 'tarnet.byok.key';
const LS_CASHBACK = 'tarnet.byok.cashback';
/* Ключи по провайдерам (2.29.5). Один человек держит ключ OpenRouter и
 * ключ Anthropic одновременно — раньше второй затирал первый, и переключение
 * модели молча ломало рабочий ключ. Теперь хранилище — объект
 * {providerId: key}, а LS_BYOK остаётся только для чтения старого формата:
 * удалять его при обновлении значило бы стирать ключ у всех, кто уже вошёл. */
const LS_BYOK_MAP = 'tarnet.byok.keys';

/* Реестр из /config. Пустой, пока не загрузился, — все хелперы ниже обязаны
 * работать и в этом состоянии: экран настроек доступен до сети. */
let PROVIDER_REGISTRY_CACHE = [];
let PROVIDER_BY_ID = new Map();

function registryList() { return PROVIDER_REGISTRY_CACHE; }
function registryGet(id) { return PROVIDER_BY_ID.get(id) || null; }

function byokMap() {
  try {
    const raw = localStorage.getItem(LS_BYOK_MAP);
    const obj = raw ? JSON.parse(raw) : null;
    /* Битый JSON не должен ронять весь экран настроек: читаем как «ключей
     * нет» и даём человеку сохранить заново. */
    return obj && typeof obj === 'object' ? obj : {};
  } catch (_e) { return {}; }
}

function writeByokMap(obj) {
  try { localStorage.setItem(LS_BYOK_MAP, JSON.stringify(obj)); return true; }
  catch (_e) { return false; }
}

/* Старый однопровайдерный ключ. Только чтение: при первом сохранении он
 * переезжает в карту под своим провайдером. */
function legacyByokKey() {
  try { return String(localStorage.getItem(LS_BYOK) || '').trim(); }
  catch (_e) { return ''; }
}

/* Провайдер выбранной модели. `MODEL_INFO` заполняется из /models, поэтому
 * до загрузки каталога ответ — null, и это нормально: тогда ключ берётся
 * как «любой сохранённый». */
function selectedProviderId() {
  const sel = document.getElementById('model');
  const id = sel ? sel.value : '';
  if (!id) return null;
  const info = MODEL_INFO.get(id);
  return info && info.provider ? info.provider : null;
}

/* Ключ конкретного провайдера. trim() при чтении: вставка из буфера тащит
 * перевод строки, и провайдер ответил бы 401 на «правильный» ключ.
 *
 * Без аргумента возвращает ключ ТОЙ модели, что выбрана сейчас, — это
 * сохраняет прежний контракт `byokKey()` для отправки запроса. Если модель
 * не выбрана или у её провайдера ключа нет, отдаём любой сохранённый: так
 * экран «ключ задан» не врёт, пока человек не выбрал облачную модель. */
function byokKey(providerId) {
  const map = byokMap();
  if (providerId) {
    const v = map[providerId];
    if (v) return String(v).trim();
    const legacy = legacyByokKey();
    if (legacy && providersForKeyClient(legacy).includes(providerId)) return legacy;
    return '';
  }
  const sel = selectedProviderId();
  if (sel) {
    const own = byokKey(sel);
    if (own) return own;
  }
  const first = Object.keys(map).find((id) => String(map[id] || '').trim());
  if (first) return String(map[first]).trim();
  return legacyByokKey();
}

/* Есть ли ключ хотя бы у одного провайдера. Отдельная функция, потому что
 * `Boolean(byokKey())` до загрузки каталога даёт false даже при сохранённом
 * ключе: selectedProviderId() ещё null, а карта непустая. */
function hasAnyByok() {
  const map = byokMap();
  if (Object.keys(map).some((id) => String(map[id] || '').trim())) return true;
  return Boolean(legacyByokKey());
}

/* Провайдеры, которым годится этот ключ. Логика зеркалит `providersForKey`
 * из config.js, но живёт в браузере, потому что ключ не уходит на сервер.
 * Список префиксов идёт от реестра (/config), а не из литералов: новый
 * провайдер, добавленный на сервере, сразу начинает распознаваться здесь.
 *
 * Пока реестр не загрузился, работает встроенный минимум — иначе при старте
 * без сети (service worker) сохранённый ключ считался бы нераспознанным. */
const FALLBACK_PREFIX_ORDER = ['sk-or-v1-', 'sk-ant-', 'xai-', 'gsk_', 'AIza', 'sk-'];

function providersForKeyClient(raw) {
  const key = String(raw == null ? '' : raw).trim();
  if (!key) return [];
  const list = registryList();
  const pairs = list.length
    ? list.map((p) => ({ id: p.id, prefix: p.keyPrefix, implemented: p.implemented }))
    /* Без реестра id не нужны вызывающему: он сверяет только пустоту. */
    : FALLBACK_PREFIX_ORDER.map((prefix) => ({ id: prefix, prefix, implemented: true }));
  const order = list.length
    ? Array.from(new Set(pairs.map((p) => p.prefix).filter(Boolean)))
      .sort((a, b) => b.length - a.length)
    : FALLBACK_PREFIX_ORDER;
  for (const prefix of order) {
    if (!key.startsWith(prefix)) continue;
    const hit = pairs.filter((p) => p.prefix === prefix && p.implemented).map((p) => p.id);
    if (hit.length) return hit;
  }
  return [];
}

/* Провайдер по префиксу ключа. Список моделей фильтруется по нему, чтобы
 * человек с ключом OpenRouter не выбирал gpt-4o и не получал 401.
 *
 * Порядок проверок теперь берётся из реестра и сортируется по длине
 * префикса: 'sk-or-v1-' и 'sk-ant-' длиннее 'sk-', поэтому проверяются
 * раньше. Обратный порядок отнёс бы ключ OpenRouter к OpenAI — ровно та
 * путаница, из-за которой всё и затевалось.
 *
 * 'ambiguous' означает «префикс делят несколько провайдеров» (sk- у OpenAI,
 * DeepSeek, Mistral, Together, Fireworks). null означает «формат неизвестен»,
 * и это не ошибка: у провайдера может появиться новый префикс. Такой ключ
 * не прячет облачные модели — угадывать за пользователя нельзя. */
function keyProvider() {
  const k = byokKey();
  if (!k) return null;
  const hit = providersForKeyClient(k);
  if (hit.length === 1) return hit[0];
  if (hit.length > 1) return 'ambiguous';
  return null;
}

/* Какие провайдеры совместимы с сохранённым ключом. Возвращает массив:
 * для неоднозначного `sk-` их пять, для остальных — один. Пустой массив
 * означает «провайдера по ключу не определить» — тогда показываем всех,
 * и пусть решает сам провайдер.
 *
 * Раньше здесь был жёсткий ['openai','deepseek']: ключ Mistral или Together
 * тоже начинается на sk-, и такой человек не видел НИ ОДНОЙ своей модели,
 * хотя ключ рабочий. Теперь список выводится из реестра. */
function keyProviders() {
  const k = byokKey();
  if (!k) return [];
  return providersForKeyClient(k);
}

const PROVIDER_TITLE = {
  openrouter: 'OpenRouter',
  openai: 'OpenAI',
  groq: 'Groq',
  gemini: 'Google Gemini',
  deepseek: 'DeepSeek',
  anthropic: 'Anthropic',
  xai: 'xAI (Grok)',
  qwen: 'Alibaba Qwen',
  together: 'Together',
  fireworks: 'Fireworks',
  mistral: 'Mistral',
  yandex: 'YandexGPT',
  gigachat: 'GigaChat',
};

/* Группы облачных моделей. Порядок групп — порядок в выпадающем списке:
 * сначала те, что работают, последними — российские, у которых вызов
 * отвечает 501. Модель без адаптера всё равно показана: человек должен
 * увидеть, что она есть в каталоге, и получить внятный отказ, а не
 * гадать, почему её нет. */
const CLOUD_GROUPS = [
  { label: 'Облачные — DeepSeek', providers: ['deepseek'] },
  { label: 'Облачные — Anthropic / OpenAI / xAI',
    providers: ['anthropic', 'openai', 'xai'] },
  { label: 'Облачные — OpenRouter / Groq / Gemini',
    providers: ['openrouter', 'groq', 'gemini'] },
  { label: 'Облачные — Агрегаторы (Together / Fireworks / Mistral)',
    providers: ['together', 'fireworks', 'mistral'] },
  { label: 'Облачные — Qwen (адаптер в разработке) — 501',
    providers: ['qwen'] },
  { label: 'Облачные — Российские (YandexGPT / GigaChat) — 501',
    providers: ['yandex', 'gigachat'] },
];

/* Маска вместо ключа: показывать сохранённый ключ целиком на экране
 * незачем — достаточно убедиться, что он есть и какой он длины. */
function byokMask(k) {
  if (!k) return 'ключ не задан';
  if (k.length <= 8) return `ключ …${k.slice(-2)} (${k.length} симв.)`;
  return `ключ ${k.slice(0, 4)}…${k.slice(-4)} (${k.length} симв.)`;
}

function renderByokState() {
  const k = byokKey();
  const st = $('byokState');
  const map = byokMap();
  const ids = Object.keys(map).filter((id) => String(map[id] || '').trim());
  const legacy = legacyByokKey();
  /* Верхняя строка описывает ОБЩЕЕ состояние: сколько ключей на устройстве.
   * Раньше она показывала маску одного ключа, и при двух сохранённых
   * человек видел только последний — «ключ сохранён» при трёх ключах
   * вводит в заблуждение ровно тогда, когда ключ нужен другой. */
  if (st) {
    if (ids.length === 1 && !legacy) st.textContent = byokMask(map[ids[0]]);
    else if (ids.length || legacy) {
      st.textContent = `ключей на устройстве: ${ids.length + (legacy ? 1 : 0)}`;
    } else st.textContent = 'ключ не задан';
  }
  const input = $('byokKey');
  /* Поле остаётся пустым даже при сохранённом ключе: иначе ключ лежал бы
   * в DOM и попал бы в любой снимок страницы. */
  if (input && k) input.placeholder = 'ключ сохранён — введите новый, чтобы заменить';
  else if (input) input.placeholder = 'sk-...';
  const cb = $('cashbackVal');
  if (cb) {
    const v = Number(localStorage.getItem(LS_CASHBACK) || 0);
    cb.textContent = v > 0 ? fmt(v) : '—';
  }
  renderByokList(ids, legacy);
  renderProviderSelect();
}

/* Список сохранённых ключей: провайдер, маска, удаление только этого.
 *
 * Значение ключа в DOM не попадает: строка собирается из byokMask, а сама
 * маска — это первые 4 и последние 4 символа. Полный ключ остаётся в
 * localStorage и уходит только заголовком запроса. */
function renderByokList(ids, legacy) {
  const box = $('byokList');
  if (!box) return;
  box.textContent = '';
  const entries = ids.map((id) => ({ id, title: PROVIDER_TITLE[id] || (registryGet(id)?.title) || id, key: map_key(id) }));
  if (legacy) {
    const owners = providersForKeyClient(legacy);
    entries.push({
      id: owners.length === 1 ? owners[0] : 'legacy',
      title: owners.length === 1
        ? `${PROVIDER_TITLE[owners[0]] || owners[0]} (старый слот)`
        : 'старый слот — провайдер не определён',
      key: legacy,
    });
  }
  for (const e of entries) {
    const row = document.createElement('div');
    row.className = 'byok-item';
    const name = document.createElement('span');
    name.className = 'byok-item-name';
    name.textContent = e.title;
    const mask = document.createElement('span');
    mask.className = 'byok-item-mask mono';
    mask.textContent = byokMask(e.key);
    const del = document.createElement('button');
    del.className = 'byok-item-del';
    del.type = 'button';
    del.title = 'Удалить этот ключ';
    del.setAttribute('aria-label', `Удалить ключ ${e.title}`);
    del.textContent = '×';
    del.addEventListener('click', () => {
      if (e.id === 'legacy') {
        try { localStorage.removeItem(LS_BYOK); } catch (_e) { /* пусто */ }
      } else {
        removeByokKey(e.id);
      }
      renderByokState();
      loadModels();
    });
    row.append(name, mask, del);
    box.appendChild(row);
  }
}

function map_key(id) {
  const v = byokMap()[id];
  return v ? String(v).trim() : '';
}

/* Выпадающий список провайдеров. Строится из реестра /config, поэтому
 * провайдеры, которых нет в этой сборке адаптера, видны и помечены.
 *
 * Первая опция — «определить по ключу»: это путь по умолчанию, потому что
 * для девяти провайдеров из тринадцати формат ключа однозначен и вопрос
 * лишний. */
function renderProviderSelect() {
  const sel = $('byokProvider');
  if (!sel) return;
  const list = registryList();
  if (!list.length) return;   /* реестр не загружен — не трогаем текущее */
  const prev = sel.value;
  sel.textContent = '';
  const auto = document.createElement('option');
  auto.value = '';
  auto.textContent = 'определить по ключу';
  sel.appendChild(auto);
  for (const p of list) {
    const o = document.createElement('option');
    o.value = p.id;
    /* Пометка «адаптер в разработке» нужна ДО сохранения ключа: иначе
     * человек вставляет рабочий ключ Qwen, ждёт ответа и получает 501. */
    o.textContent = p.implemented ? p.title : `${p.title} — адаптер в разработке (501)`;
    sel.appendChild(o);
  }
  if (prev) sel.value = prev;
}

function addCashback(tar) {
  try {
    const prev = Number(localStorage.getItem(LS_CASHBACK) || 0);
    localStorage.setItem(LS_CASHBACK, String(prev + tar));
  } catch (_e) { /* приватный режим: счётчик не переживёт перезагрузку */ }
  renderByokState();
}

/* Ожидаемый префикс — только для текста подсказки. Объявлен ДО функции,
 * которая его читает: обратный порядок работал бы лишь потому, что вызов
 * идёт из обработчика события, и держался бы на невидимой зависимости. */
const KEY_PREFIX_HINT = {
  openrouter: 'sk-or-v1-',
  openai: 'sk-',
  groq: 'gsk_',
  gemini: 'AIza',
};

/* Проверка формата ключа против выбранной модели. Не блокирует сохранение:
 * формат — эвристика, а провайдер может завести новый префикс, и запрет
 * на сохранение незнакомого ключа сделал бы новинку недоступной. Задача
 * проверки — сказать ДО запроса, что ключ и модель из разных миров, чтобы
 * человек не искал причину 401 в тарифах и сети. */
function checkKeyMatchesModel(rawKey) {
  const sel = $('model');
  const modelId = sel ? sel.value : '';
  const info = modelId ? MODEL_INFO.get(modelId) : null;
  if (!info || info.tier !== 6) return '';

  const k = String(rawKey || '').trim();
  if (!k) return '';
  /* Провайдер по ключу — той же логикой, что и в keyProvider(), но для
   * ещё не сохранённого значения: keyProvider() читает localStorage.
   *
   * `sk-` неоднозначен: так начинаются ключи и OpenAI, и DeepSeek. Раньше
   * здесь возвращался 'openai', и человек с ключом DeepSeek получал ложное
   * «выбрана модель DeepSeek, а ключ от OpenAI» на верной паре модель+ключ.
   * Ложное предупреждение хуже его отсутствия: оно учит не читать
   * предупреждения. */
  const keyProv = k.startsWith('sk-or-v1-') ? 'openrouter'
    : (k.startsWith('gsk_') ? 'groq'
    : (k.startsWith('AIza') ? 'gemini'
    : (k.startsWith('sk-') ? 'ambiguous' : null)));

  const want = info.provider;
  /* Незнакомый формат не сравниваем: сравнение с null дало бы ложное
   * «ключ не подойдёт» на любом новом префиксе провайдера. */
  if (!keyProv) {
    return `Формат ключа не распознан. Для модели ${modelId} ожидается ключ `
      + `${PROVIDER_TITLE[want] || want} начиная с «${KEY_PREFIX_HINT[want] || '…'}».`;
  }
  if (keyProv === want) return '';
  /* `sk-` годится и OpenAI, и DeepSeek — предупреждать не о чем. */
  if (keyProv === 'ambiguous' && (want === 'openai' || want === 'deepseek')) return '';

  /* В тексте не должно быть внутреннего служебного слова 'ambiguous'.
   * PROVIDER_TITLE его не содержит, и `|| keyProv` вывел бы его как есть
   * в русское предложение. Подставляем человеческое название пары. */
  const keyName = keyProv === 'ambiguous'
    ? 'OpenAI или DeepSeek'
    : (PROVIDER_TITLE[keyProv] || keyProv);

  return `Выбранная модель — ${PROVIDER_TITLE[want] || want}, а ключ похож на `
    + `${keyName}. Ключ не подойдёт: провайдер ответит 401. `
    + `Выберите модель ${keyName} или вставьте ключ `
    + `${PROVIDER_TITLE[want] || want}.`;
}

function showByokWarn(text) {
  const el = $('byokWarn');
  if (!el) return;
  if (text) {
    el.textContent = `⚠️ ${text}`;
    el.hidden = false;
  } else {
    el.textContent = '';
    el.hidden = true;
  }
}

/* Куда сохранять ключ.
 *
 * ПОЧЕМУ НЕ СПРАШИВАЕМ ВСЕГДА. У ключа OpenRouter, Anthropic, xAI, Groq и
 * Gemini формат уникален — провайдер определяется по префиксу без человека.
 * Спрашивать там, где ответ уже известен, значит добавлять шаг, на котором
 * ошибаются. Вопрос возникает ровно в одном случае: префикс `sk-` делят
 * пять провайдеров, и по ключу их не различить.
 *
 * Тогда решает выбранная модель: если её провайдер в списке кандидатов —
 * это он. Иначе берём явный выбор из выпадающего списка, и только если его
 * нет — первого кандидата. Догадка не блокирует сохранение: ключ всё равно
 * уезжает под каким-то провайдером, и его можно переложить, не перепечатывая. */
function resolveSaveProvider(key, explicitId) {
  const candidates = providersForKeyClient(key);
  if (explicitId) return { provider: explicitId, candidates, guessed: false };
  if (candidates.length === 1) return { provider: candidates[0], candidates, guessed: false };
  const selProv = selectedProviderId();
  if (selProv && candidates.includes(selProv)) {
    return { provider: selProv, candidates, guessed: false };
  }
  if (candidates.length > 1) return { provider: candidates[0], candidates, guessed: true };
  /* Формат неизвестен. Кладём под выбранную модель, а если и её нет — под
   * 'unknown': ключ не должен потеряться из-за того, что человек ещё не
   * выбрал модель. Отправить его сможет та модель, чей провайдер совпадёт
   * позже. */
  return { provider: selProv || 'unknown', candidates, guessed: true };
}

function saveByokKey(provider, key) {
  const map = byokMap();
  map[provider] = key;
  if (!writeByokMap(map)) return false;
  /* Старый однопровайдерный слот чистим только после успешной записи карты:
   * иначе при отказе localStorage ключ исчез бы из обоих мест. */
  try { localStorage.removeItem(LS_BYOK); } catch (_e) { /* нечего чистить */ }
  return true;
}

function removeByokKey(provider) {
  const map = byokMap();
  delete map[provider];
  writeByokMap(map);
  try { if (legacyByokKey() && providersForKeyClient(legacyByokKey()).includes(provider)) localStorage.removeItem(LS_BYOK); }
  catch (_e) { /* нечего чистить */ }
}

$('byokSave')?.addEventListener('click', () => {
  const v = String($('byokKey')?.value || '').trim();
  if (!v) {
    $('byokState').textContent = 'введите ключ';
    return;
  }
  /* Предупреждение считаем ДО сохранения, но ключ всё равно сохраняем:
   * человек вправе поменять модель после, и терять вставленный ключ из-за
   * догадки о его формате нельзя. */
  const mismatch = checkKeyMatchesModel(v);
  const explicit = String($('byokProvider')?.value || '').trim();
  const { provider, guessed } = resolveSaveProvider(v, explicit);
  if (!saveByokKey(provider, v)) {
    $('byokState').textContent = 'браузер не дал сохранить ключ';
    return;
  }
  if ($('byokKey')) $('byokKey').value = '';
  renderByokState();
  /* Догадку показываем явно: молча приписать ключ OpenAI, когда это
   * DeepSeek, значит дать человеку понять это только по 401. */
  showByokWarn(mismatch || (guessed && provider !== 'unknown'
    ? `Ключ сохранён под провайдером ${PROVIDER_TITLE[provider] || provider} — `
      + 'по его формату провайдера не определить. Если это не он, выберите '
      + 'провайдера в списке и сохраните ключ снова.'
    : ''));
  /* Список моделей зависит от наличия ключа: облачные появляются сразу
   * после сохранения, без перезагрузки страницы. */
  loadModels();
});

$('byokClear')?.addEventListener('click', () => {
  /* Удаляем ВСЕ ключи и кэшбэк — это кнопка «убрать с этого устройства».
   * Точечное удаление одного провайдера есть в списке ниже. */
  try {
    localStorage.removeItem(LS_BYOK_MAP);
    localStorage.removeItem(LS_BYOK);
    localStorage.removeItem(LS_CASHBACK);
  } catch (_e) { /* нечего чистить */ }
  if ($('byokKey')) $('byokKey').value = '';
  if ($('byokKey')) $('byokKey').placeholder = 'sk-...';
  showByokWarn('');
  renderByokState();
  /* Ключ убран — облачные модели обязаны исчезнуть из списка: иначе выбор
   * останется, а запрос вернёт 401. */
  loadModels();
});

/* Смена модели переключает подпись контура: приватность не должна
 * оставаться заявленной при выборе облачной модели. */
$('model')?.addEventListener('change', syncContourToModel);
/* Отдельный слушатель на то же событие: подпись «модель работает локально
 * в фоне» (2.31.4) гасится/показывается по тому же выбору. Двумя
 * регистрациями, а не одним обработчиком: у каждой подписи своя причина
 * жить, и связать их в одну стрелку значило бы, что ошибка в одной гасит
 * другую. Порядок не важен — обе читают только значение селекта. */
$('model')?.addEventListener('change', syncModelNote);
syncModelNote();

renderByokState();

/* ---------- Привязка ПК ----------
 * 2.19.2: ручной ввод адреса УБРАН. Кнопка «Привязать ПК» больше не зовёт
 * `POST /devices/link` — этот эндпоинт остался для совместимости со старыми
 * воркерами, но PWA шёл через него мимо JCS-челленджа (`/devices/link/
 * challenge` → `/devices/link/confirm`), то есть мимо той проверки, которая
 * требует ОБЕ подписи — владельца и ПК. Пока путь существовал в интерфейсе,
 * обход был доступен человеку, который просто нажал не ту кнопку.
 *
 * Единственный путь привязки из PWA теперь — код из шести цифр:
 * `/devices/link-code` (подпись владельца) + ввод тех же цифр в окне
 * работающего воркера (подпись ПК, с 2.21.2 — без перезапуска и без
 * второго терминала; `--link <код>` остался для скриптов).
 * Здесь остаётся только список и отвязка.
 *
 * Список читаем с сервера, а не из localStorage: привязка должна
 * переживать смену браузера и чистку памяти.
 */
function linkRow(d) {
  const dot = d.online ? '🟢' : '⚪';
  const seen = d.online ? 'в сети'
    : (d.lastSeenAgoMs === null ? 'не появлялся' : `молчит ${Math.round(d.lastSeenAgoMs / 1000)} с`);
  const model = d.model ? ` · ${d.model}` : '';

  const wrap = document.createElement('div');
  wrap.className = 'device-item';
  wrap.style.margin = '0 0 8px';

  const row = document.createElement('div');
  row.className = 'row';
  row.style.alignItems = 'center';

  const label = document.createElement('p');
  label.className = 'mono dim tiny addr-line';
  label.style.margin = '0';
  /* textContent, а не innerHTML: адрес приходит с сервера, и вставка его
   * как разметки позволила бы подсунуть тег вместо hex. */
  label.textContent = `${dot} ${d.deviceAddress.slice(0, 10)}…${d.deviceAddress.slice(-6)} — ${seen}${model}`;
  label.title = d.deviceAddress;

  const un = document.createElement('button');
  un.className = 'ghost small';
  un.textContent = 'Отвязать';
  un.addEventListener('click', () => unlinkDevice(d.deviceAddress));

  row.appendChild(label);
  row.appendChild(un);
  wrap.appendChild(row);

  /* Список моделей этого ПК (2.31.8). Три состояния различаются явно:
   * массив — модели есть; [] — пустой список; null — воркер старой версии,
   * он про модели/модели не сообщает. Смешать null и [] значило бы советовать
   * «установите Ollama» машине, которая просто не присылает список.
   * Скачивание доступно только у устройства онлайн и с известным бэкендом Ollama. */
  const models = d.installedModels;
  const mline = document.createElement('p');
  mline.className = 'mono dim tiny addr-line';
  mline.style.margin = '2px 0 0 18px';
  if (!d.online) {
    mline.textContent = 'модели: ПК не в сети';
  } else if (models === null) {
    mline.textContent = 'модели: воркер не сообщает список (старая версия)';
  } else if (models.length === 0) {
    mline.textContent = d.ollamaOnline === false
      ? 'модели: Ollama выключена на ПК'
      : 'модели: не установлены';
  } else {
    mline.textContent = `модели: ${models.join(', ')}`;
  }
  wrap.appendChild(mline);
  return wrap;
}

async function refreshLinks() {
  const box = $('linkedList');
  const st = $('linkState');
  if (!box) return;
  try {
    const r = await call(`/devices/${ADDR}`);
    box.textContent = '';

    /* SAME_ADDRESS как УСПЕХ, а не ошибка (2.21.4).
     *
     * Сценарий: установщик старой версии вшивал адрес браузера, ПК работал
     * на том же кошельке, что и аккаунт. При погашении кода сервер отвечает
     * 400 SAME_ADDRESS (`owner === device` отклоняется намеренно), и человек
     * видел красную ошибку там, где на самом деле всё в порядке: работа
     * этого ПК уже идёт в его аккаунт.
     *
     * Прямого ответа SAME_ADDRESS здесь не будет: код гасит ВОРКЕР, а не
     * PWA. Поэтому смотрим на тот же факт с другой стороны — есть ли в сети
     * воркер с адресом этого аккаунта. Это и есть состояние «привязка не
     * нужна», видимое без единого запроса на привязку. */
    let sameAddress = false;
    try {
      const ws = await call('/worker/status');
      const workers = Array.isArray(ws.workers) ? ws.workers : [];
      sameAddress = workers.some(
        (w) => String(w.workerAddress || '').toLowerCase() === ADDR.toLowerCase()
      );
    } catch (_e) {
      /* Список воркеров не критичен: не смогли проверить — молчим о
       * состоянии, а не выдумываем его. */
    }

    if (!r.count) {
      if (st) {
        /* Зелёный цвет — не украшение: по нему отличают успех от отказа
         * без чтения текста. Класс из тех же переменных, что у баннера. */
        st.className = sameAddress ? 'mono dim tiny addr-line text-ok' : 'mono dim tiny addr-line';
        st.textContent = sameAddress
          ? '✅ Этот ПК уже использует ваш аккаунт. Привязка не требуется, баланс будет поступать сюда.'
          : 'привязанных ПК нет';
      }
      return;
    }
    if (st) {
      st.className = 'mono dim tiny addr-line';
      st.textContent = `привязано ПК: ${r.count}`;
    }
    r.devices.forEach((d) => box.appendChild(linkRow(d)));
  } catch (e) {
    if (st) st.textContent = e.code === 'RATE_LIMIT' ? e.message : `не смог прочитать список: ${e.message}`;
  }
}

async function unlinkDevice(addr) {
  const st = $('linkState');
  try {
    const target = String(addr || '').toLowerCase();
    const nonce = makeNonce();
    /* Подпись со scope 'unlink': сервер не примет её за подпись привязки,
     * иначе перехваченная подпись отвязывала бы чужое устройство. */
    const signature = await signLink('unlink', ADDR, target, nonce);
    await call('/devices/link', {
      method: 'DELETE',
      body: { ownerAddress: ADDR, deviceAddress: target, signature, nonce },
    });
    if (st) st.textContent = 'ПК отвязан';
    await refreshLinks();
    /* Баннер пересчитываем сразу: иначе он ещё минуту утверждал бы, что
     * ПК «свой», хотя привязку только что сняли. */
    refreshWorkerBanner();
  } catch (e) {
    if (st) st.textContent = `не смог отвязать: ${e.message}`;
  }
}

$('linkRefresh')?.addEventListener('click', refreshLinks);

/* ---------- Выпуск кода привязки (2.18.0) ----------
 * Код выпускает ВЛАДЕЛЕЦ аккаунта: подпись над `link-code:owner:nonce`.
 * Подпись ПК понадобится потом, когда воркер будет гасить код у себя в
 * консоли. Разделение намеренное: экран PWA и окно воркера — разные
 * машины, и требовать обе подписи в одном действии значило бы держать
 * два окна открытыми одновременно. */
let linkCodeTimer = null;

function stopLinkCodeTimer() {
  if (linkCodeTimer) { clearInterval(linkCodeTimer); linkCodeTimer = null; }
}

/* Код показываем с пробелами для читаемости, а копируем без них.
 * Пробелы в буфере обмена — не мелочь: их приходилось чистить вручную
 * при вставке в окно воркера. Копируем ровно то, что ждёт ввод. */
let lastLinkCode = '';

function setLinkCode(code) {
  const val = $('linkCodeValue');
  const copyBtn = $('linkCodeCopy');
  lastLinkCode = String(code || '');
  if (val) val.textContent = lastLinkCode ? lastLinkCode.split('').join(' ') : '';
  if (copyBtn) copyBtn.style.display = lastLinkCode ? '' : 'none';
}

async function copyLinkCode() {
  const copyBtn = $('linkCodeCopy');
  const hint = $('linkCodeHint');
  if (!lastLinkCode) return;
  const prevHint = hint ? hint.textContent : '';
  try {
    await copyText(lastLinkCode);
    if (copyBtn) copyBtn.textContent = '✓ Скопировано!';
    if (hint) hint.textContent = 'Скопировано! Вставьте код в окне программы TarNet на ПК.';
    setTimeout(() => {
      if (copyBtn) copyBtn.textContent = 'Копировать';
      if (hint) hint.textContent = prevHint;
    }, 1600);
  } catch (_e) {
    if (copyBtn) copyBtn.textContent = 'Не удалось';
    if (hint) hint.textContent = 'Браузер не дал доступ к буферу обмена — выделите цифры и скопируйте вручную.';
    setTimeout(() => {
      if (copyBtn) copyBtn.textContent = 'Копировать';
      if (hint) hint.textContent = prevHint;
    }, 2600);
  }
}

$('linkCodeCopy')?.addEventListener('click', copyLinkCode);
/* Клик по самим цифрам — тот же результат: кнопку видно не всем. */
$('linkCodeValue')?.addEventListener('click', () => { if (lastLinkCode) copyLinkCode(); });

$('linkCodeBtn')?.addEventListener('click', async () => {
  const st = $('linkCodeState');
  const val = $('linkCodeValue');
  const hint = $('linkCodeHint');
  stopLinkCodeTimer();
  setLinkCode('');
  if (hint) hint.textContent = '';
  if (st) st.textContent = 'выпускаю…';

  try {
    const nonce = makeNonce();
    const signature = await signLinkCode(ADDR, nonce);
    if (!signature) {
      /* Тот же честный отказ, что и у обычной привязки: без WebCrypto
       * Ed25519 подписи нет, а выдать код без неё — значит выпустить
       * мандат, который сервер всё равно не примет. */
      if (st) st.textContent = 'нет ключа подписи в этом браузере: выпуск кода недоступен';
      return;
    }
    const r = await call('/devices/link-code', {
      method: 'POST',
      body: { ownerAddress: ADDR, signature, nonce },
    });

    setLinkCode(r.code);
    const ttl = Number(r.ttlSeconds) || 300;
    const until = Date.now() + ttl * 1000;
    const tick = () => {
      const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      if (st) st.textContent = left > 0
        ? `действует ещё ${left} с — введите в окне воркера`
        : 'код истёк — выпустите новый';
      if (left <= 0) stopLinkCodeTimer();
    };
    tick();
    linkCodeTimer = setInterval(tick, 1000);
    if (hint) hint.textContent = 'Введите эти 6 цифр в окне программы TarNet на вашем ПК (там, где работает воркер) и нажмите Enter — перезапускать ничего не нужно.';
    /* Список обновляем не сразу: погашение делает воркер, и оно придёт
     * отдельным запросом. Обновление здесь показало бы старое состояние
     * как «ничего не произошло». */
  } catch (e) {
    if (st) st.textContent = e.code === 'RATE_LIMIT' ? e.message : (e.message || 'не получилось выпустить код');
  }
});

/* ---------- Перенос баланса со старого кошелька ----------
 * Старый адрес ключа не имеет — доказать владение им нельзя в принципе.
 * Поэтому подпись ставит НОВЫЙ адрес (текущий кошелёк этого браузера),
 * и сервер видит, что получатель — реальный аккаунт с ключом. */
function migrateExplain(st) {
  switch (st.blockedReason) {
    case 'ALREADY_MIGRATED': return `уже перенесён на ${st.claimedTo.slice(0, 10)}… (${st.claimedAt})`;
    case 'OLD_HAS_KEY': return 'у этого адреса есть ключ — он живой, перенос закрыт';
    case 'OLD_IS_ACCOUNT': return 'этот адрес зарегистрирован в TarNet ID — перенос закрыт';
    case 'OLD_IS_DEVICE': return 'это адрес устройства — его заработок идёт владельцу привязки';
    case 'NOTHING_TO_MIGRATE': return 'на этом адресе нет баланса';
    default: return `к переносу: ${fmt(st.balanceTar)} TAR`;
  }
}

async function checkMigration() {
  const st = $('migrateState');
  const raw = String($('migrateOld')?.value || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    if (st) st.textContent = 'нужен адрес вида 0x + 40 hex-символов';
    return null;
  }
  try {
    const s = await call(`/migrate/status/${raw.toLowerCase()}`);
    if (st) st.textContent = migrateExplain(s);
    return s;
  } catch (e) {
    if (st) st.textContent = e.code === 'RATE_LIMIT' ? e.message : `не смог проверить: ${e.message}`;
    return null;
  }
}

$('migrateCheck')?.addEventListener('click', checkMigration);

$('migrateBtn')?.addEventListener('click', async () => {
  const st = $('migrateState');
  const raw = String($('migrateOld')?.value || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    if (st) st.textContent = 'нужен адрес вида 0x + 40 hex-символов';
    return;
  }
  const oldAddress = raw.toLowerCase();

  /* Самопроверка до запроса: без ключа подписи нет, и сервер ответит 403.
   * Сказать об этом прямо честнее, чем выдать отказ сервера за ошибку ввода. */
  if (!IDENTITY?.privKey) {
    if (st) st.textContent = 'нет ключа подписи в этом браузере: перенос недоступен';
    return;
  }

  try {
    const nonce = makeNonce();
    const signature = await signLink('migrate', ADDR, oldAddress, nonce);
    if (!signature) {
      if (st) st.textContent = 'не смог подписать запрос: перенос недоступен';
      return;
    }
    const r = await call('/migrate/claim', {
      method: 'POST',
      body: { oldAddress, newAddress: ADDR, signature, nonce },
    });
    if (st) st.textContent = `перенесено ${fmt(r.migratedTar)} TAR · теперь на кошельке ${fmt(r.newBalanceTar)} TAR`;
    if ($('migrateOld')) $('migrateOld').value = '';
    /* Баланс изменился — перерисовываем, иначе на экране осталась бы
     * старая цифра рядом с сообщением об успехе. */
    await refreshBalance();
  } catch (e) {
    if (st) st.textContent = e.code === 'RATE_LIMIT'
      ? e.message
      : (e.data?.message || e.message || 'не получилось перенести');
  }
});

/* ---------- Согласие на дистилляцию ----------
 * Чекбокс отражает состояние НА СЕРВЕРЕ, а не в localStorage: согласие —
 * юридический факт, и оно должно переживать смену устройства и чистку
 * браузера. Поэтому при открытии вкладки читаем GET /consent/:userId, а
 * localStorage не используем вовсе.
 *
 * По умолчанию ВЫКЛЮЧЕНО. Пока ответ не пришёл, чекбокс disabled: иначе
 * пользователь успел бы щёлкнуть по чекбоксу, отражающему ещё не
 * загруженное состояние, и записал бы противоположное своему намерению. */
async function loadConsent() {
  const box = $('consentBox');
  const state = $('consentState');
  if (!box) return;
  box.disabled = true;
  try {
    const c = await call(`/consent/${encodeURIComponent(ADDR)}`);
    box.checked = c.isOptIn === true;
    state.textContent = c.updatedAt
      ? `обновлено: ${new Date(c.updatedAt).toLocaleString('ru-RU')}`
      : 'согласие не выдавалось';
  } catch (e) {
    box.checked = false;
    state.textContent = e.code === 'RATE_LIMIT'
      ? 'не удалось загрузить: лимит запросов, повторите через минуту'
      : 'не удалось загрузить согласие';
  } finally {
    box.disabled = false;
  }
}

async function saveConsent(next) {
  const box = $('consentBox');
  const state = $('consentState');
  if (!box) return;
  box.disabled = true;
  try {
    const r = await call('/consent', { method: 'POST', body: { userId: ADDR, isOptIn: next } });
    box.checked = r.isOptIn === true;
    state.textContent = `сохранено: ${new Date(r.updatedAt).toLocaleString('ru-RU')}`;
  } catch (e) {
    /* Откат к прежнему значению — обязателен: иначе галочка останется
     * стоять, хотя на сервере согласия нет, и пользователь будет думать,
     * что разрешил то, чего не разрешал. */
    box.checked = !next;
    state.textContent = e.code === 'RATE_LIMIT'
      ? 'не сохранено: лимит запросов, повторите через минуту'
      : `не сохранено: ${e.message}`;
  } finally {
    box.disabled = false;
  }
}

$('consentBox').addEventListener('change', (ev) => saveConsent(ev.target.checked));

/* ---------- Nano-node ----------
 * Раз в 10 секунд отправляет короткую работу. Токенов меньше порога nano
 * (500), поэтому они копятся в pending_work, а чек выпускается, когда
 * накопление перевалит порог. Это ровно то поведение, которое описано в ТЗ,
 * и оно совпадает с реальной экономикой сервера.
 */
let nanoTimer = null;
let nanoTicks = 0;
let nanoRegistered = false;

function nanoLog(msg) {
  const el = $('nanoLog');
  const line = document.createElement('div');
  line.textContent = `${new Date().toLocaleTimeString('ru-RU')}  ${msg}`;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
  while (el.children.length > 60) el.removeChild(el.firstChild);
}

async function ensureNode() {
  if (nanoRegistered) return;
  /* Регистрация нужна, потому что POST /work принимает только известный
   * узел (иначе UNKNOWN_WORKER → 400). Stake 0 при reputation 0.5 даёт
   * routingWeight 0 — устройство не перехватывает маршрутизацию, но может
   * отдавать работу и получать начисления. */
  await call('/node', {
    method: 'POST',
    body: { address: ADDR, stake: 0, reputation: 0.5, isTeeAttested: false },
  });
  nanoRegistered = true;
  nanoLog(`устройство зарегистрировано: ${short(ADDR)}`);
}

async function nanoTick() {
  nanoTicks += 1;
  const fakeResponse =
    `Демо-работа nano-узла #${nanoTicks}: устройство подтверждает присутствие в сети TarNet. ` +
    `Ответ сформирован локально, без обращения к модели.`;
  // ~4 символа на токен — та же оценка, что использует сервер.
  const tokens = Math.max(1, Math.ceil(fakeResponse.length / 4));

  try {
    const res = await call('/work', {
      method: 'POST',
      body: {
        workerAddress: ADDR,
        tokens,
        tier: 'nano',
        adapterId: 'base-model',
        response: fakeResponse,
        // Уникальный ключ: каждый тик — отдельная работа, а не ретрай.
        actionId: `nano-${ADDR}-${Date.now()}-${nanoTicks}`,
      },
    });

    if (res.receipt) {
      nanoLog(`🎉 чек #${res.receipt.seq}: +${fmt(res.receipt.rewardTar)} TAR`);
      refreshBalance();
    } else {
      nanoLog(`накоплено ${res.pending_work ?? '?'} / ${res.threshold ?? 500} токенов`);
    }
  } catch (e) {
    nanoLog(`ошибка: ${e.message}`);
    /* Упёрлись в лимит — не долбим сервер, пропускаем тик. */
    if (e.code === 'RATE_LIMIT') return;
  }
}

$('nanoBtn').addEventListener('click', async () => {
  const btn = $('nanoBtn');

  if (nanoTimer) {
    clearInterval(nanoTimer);
    nanoTimer = null;
    btn.textContent = 'Включить Nano-Node';
    nanoLog('остановлено');
    return;
  }

  btn.disabled = true;
  try {
    await ensureNode();
  } catch (e) {
    nanoLog(`не удалось зарегистрировать устройство: ${e.message}`);
    btn.disabled = false;
    return;
  }
  btn.disabled = false;

  $('nanoAddr').textContent = `адрес: ${ADDR}`;
  btn.textContent = 'Остановить';

  nanoTick();
  nanoTimer = setInterval(nanoTick, 10000);
});

/* Останавливаем таймер при уходе со страницы: иначе вкладка в фоне
 * продолжает жечь запросы и лимит. */
document.addEventListener('visibilitychange', () => {
  if (document.hidden && nanoTimer) nanoLog('вкладка скрыта — тики продолжаются (лимит!)');
});

/* ---------- PWA: установка ---------- */
let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', (ev) => {
  ev.preventDefault();
  deferredPrompt = ev;
  $('installBtn').hidden = false;
});
$('installBtn').addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  $('installBtn').hidden = true;
});

/* ---------- Помощь по запуску воркера ----------
 * Главная UX-проблема, которую это решает: на телефоне PWA и на ПК воркер
 * генерировали КАЖДЫЙ свой адрес, поэтому баланс в PWA оставался нулевым,
 * хотя работа считалась. Теперь адрес виден и копируется одним нажатием,
 * а команда запуска уже содержит его. */
function renderWorkerHelp() {
  const addrEl = $('workerAddr');
  if (!addrEl) return;
  addrEl.textContent = ADDR;

  /* Тот же origin, с которого открыта PWA: так команда работает и на
   * продовом домене, и на туннеле, и на localhost — без правки руками. */
  const api = location.origin;

  /* Установщики в один клик. АДРЕС БОЛЬШЕ НЕ ПЕРЕДАЁТСЯ (2.21.4).
   *
   * Раньше здесь стоял `?addr=${ADDR}`, и сервер вшивал адрес браузера в
   * WORKER_ADDRESS. Итог: ПК работал на том же кошельке, что и аккаунт, а
   * погашение кода отвечало SAME_ADDRESS — то есть основной сценарий
   * привязки ломался собственным установщиком.
   *
   * Теперь воркер при первом запуске создаёт СВОЙ кошелёк, а владелец
   * привязывает его шестизначным кодом из блока выше. Установщику адрес не
   * нужен вовсе. */
  const dlWin = $('dlWin');
  if (dlWin) dlWin.href = '/install/install.bat';
  const dlMac = $('dlMac');
  if (dlMac) dlMac.href = '/install/install.command';

  /* Ручной запуск без WORKER_ADDRESS — это теперь норма, а не бедный
   * запасной путь: адрес создаст сам воркер. Оставлять в команде
   * `WORKER_ADDRESS=${ADDR}` значило бы вернуть ту же ошибку руками. */
  const posix = $('runCmdPosix');
  if (posix) {
    posix.textContent =
      `TARNET_API_URL=${api} \\\n` +
      `node tarnet-worker.js`;
  }

  const win = $('runCmdWin');
  if (win) {
    win.textContent =
      `set TARNET_API_URL=${api}\n` +
      `node tarnet-worker.js`;
  }
}

/* Копирование адреса.
 * navigator.clipboard существует только в secure context (https или
 * localhost). По http на IP телефона он undefined — поэтому нужен запасной
 * путь через скрытый textarea, иначе кнопка молча не работает. */
async function copyWorkerAddress() {
  const hint = $('copyHint');
  const say = (t) => { if (hint) hint.textContent = t; };

  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(ADDR);
    } else {
      const ta = document.createElement('textarea');
      ta.value = ADDR;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (!ok) throw new Error('execCommand copy failed');
    }
    say('✅ Адрес скопирован — вставьте его в команду ниже');
  } catch (_e) {
    /* Копирование запрещено браузером — не делаем вид, что сработало.
     * Адрес виден выше, человек выделит руками. */
    say('Не удалось скопировать автоматически — выделите адрес выше');
  }
  setTimeout(() => say(''), 6000);
}

$('copyAddr')?.addEventListener('click', copyWorkerAddress);

/* ==========================================================================
   SYNAPSE WORKSPACE v3 — логика шелла
   --------------------------------------------------------------------------
   Всё ниже — надстройка над уже существующими функциями: ни одна из них не
   переписана. Переключение разделов идёт через click() по той же кнопке .tab,
   а не через второй независимый обработчик: две реализации одного состояния
   расходятся на первой же правке.

   Чего здесь СОЗНАТЕЛЬНО нет:
     • «P2P Onion (3 прыжка)» над каждым ответом. onion.js участвует только в
       POST /inference/onion; в обычном /inference его нет. Нарисовать три
       прыжка над ответом значило бы показать шифрование, которого в этом
       пути не было.
     • «PII: 99% Safe» над локальным ответом. Классификатор вызывается только
       на облачной ветке (server.js, перед callExternal). Для локального Роя
       он не запускался, и процент был бы выдуман.
     • «420 мс» из макета. В ответе /inference нет поля длительности; время
       измеряется на клиенте вокруг запроса и подаётся как измеренное.
   ========================================================================== */

/* ---------- Сайдбар ---------- */

function openSidebar() {
  $('sidebar')?.classList.add('open');
  if ($('sidebarBackdrop')) $('sidebarBackdrop').hidden = false;
}
function closeSidebar() {
  $('sidebar')?.classList.remove('open');
  if ($('sidebarBackdrop')) $('sidebarBackdrop').hidden = true;
}
$('sidebarOpen')?.addEventListener('click', openSidebar);
$('sidebarClose')?.addEventListener('click', closeSidebar);
$('sidebarBackdrop')?.addEventListener('click', closeSidebar);

/* Раздел выбирается кликом по настоящей кнопке .tab: обработчик один,
   и подсветка не может разойтись с содержимым. */
function goToTab(name) {
  const btn = document.querySelector(`.tab[data-tab="${name}"]`);
  if (btn) btn.click();
  closeSidebar();
}

document.querySelectorAll('.bento[data-goto]').forEach((card) => {
  card.addEventListener('click', () => goToTab(card.dataset.goto));
});

/* ---------- Новый диалог ----------
 * Пустое состояние снимаем копией при загрузке: собрать его заново кодом
 * значило бы держать вторую копию разметки, которая разъедется с первой.
 *
 * Ограничение, которое лучше назвать вслух: тред в chat-sync один на
 * устройство (chat_thread_id === ADDR), поэтому кнопка очищает ЭКРАН, а не
 * создаёт вторую ветку истории. После перезагрузки история вернётся. */
const EMPTY_STATE_HTML = $('chatLog') ? $('chatLog').innerHTML : '';

function newDialog() {
  const logEl = $('chatLog');
  if (!logEl) return;
  logEl.innerHTML = EMPTY_STATE_HTML;
  bindSuggestions(logEl);
  bindBento(logEl);
  /* Новый тред создаётся СРАЗУ, а не по первому сообщению.
   *
   * Почему: если создавать его в момент отправки, то перезагрузка между
   * «Новый диалог» и первым вопросом возвращала бы в предыдущий тред,
   * и человек продолжал бы чужую ветку, считая её новой. Цена — пустые
   * треды в базе; их вычищает рендер списка, который пустые не показывает. */
  activeThreadId = '';
  memCreateThread('Новый диалог').then((t) => {
    activeThreadId = t.threadId;
    renderHistoryList();
  }).catch(() => { /* без локальной базы чат всё равно работает */ });
  $('prompt')?.focus();
  closeSidebar();
}
$('newChatBtn')?.addEventListener('click', newDialog);

/* Открыть существующий тред: очистить экран и восстановить его сообщения. */
async function loadThread(threadId) {
  const logEl = $('chatLog');
  if (!logEl || !threadId) return;
  activeThreadId = threadId;
  logEl.innerHTML = EMPTY_STATE_HTML;
  bindSuggestions(logEl);
  bindBento(logEl);
  const msgs = await memMessagesOf(threadId).catch(() => []);
  const empty = logEl.querySelector('.empty-chat');
  if (msgs.length && empty) empty.remove();
  for (const m of msgs) {
    const w = bubble(m.role, m.text);
    if (m.role === 'bot') renderBot(w, m.text);
    else addActions(w, { role: 'user', text: m.text });
  }
  renderHistoryList();
  goToTab('chat');
  closeSidebar();
  $('prompt')?.focus();
}

/* Подсказки и Bento пересоздаются вместе с пустым состоянием, поэтому
   обработчики навешиваются функцией, а не один раз при загрузке. */
function bindSuggestions(root) {
  root.querySelectorAll('.suggest').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = $('prompt');
      p.value = btn.dataset.prompt || btn.textContent.trim();
      p.focus();
      autoGrow(p);
    });
  });
}

function bindBento(root) {
  root.querySelectorAll('.bento').forEach((card) => {
    if (card.dataset.goto) {
      card.addEventListener('click', () => goToTab(card.dataset.goto));
    } else if (card.dataset.prompt) {
      card.addEventListener('click', () => {
        const p = $('prompt');
        p.value = card.dataset.prompt;
        p.focus();
        autoGrow(p);
      });
    }
  });
}

/* ---------- История в сайдбаре ----------
 * Показываем ровно то, что есть: один тред устройства и число сообщений в
 * нём. Список из выдуманных «диалогов» выглядел бы богаче и был бы ложью. */
/* Список диалогов в сайдбаре (2.29.1).
 *
 * БЫЛО: одна кнопка «Текущий диалог · N», потому что тред на устройство
 * был один (`chat_thread_id === ADDR`). Теперь тредов несколько, и список
 * берётся из локальной базы — той же, что переживает F5.
 *
 * ПУСТОÉ И ПУСТОЙ ТРЕД — РАЗНЫЕ ВЕЩИ. Если в базе нет ни одного треда,
 * показываем «пока пусто»; если тред есть, но в нём нет сообщений —
 * он не попадает в список вовсе (иначе после каждого «Новый диалог»
 * в истории висели бы пустые записи). */
/* Счётчик документов в шапке «Знаний» (2.29.5).
 * Считает по IndexedDB, а не по DOM: список рисует knowledge.js, и
 * выводить число из чужих элементов значило бы зависеть от её разметки. */
async function refreshKbCounter() {
  const el = $('kbCounter');
  if (!el) return;
  const kb = window.TarNetKnowledge;
  if (!kb || typeof kb.stats !== 'function') { el.textContent = '—'; return; }
  try {
    const s = await kb.stats();
    el.textContent = s.documents
      ? `${s.documents} док · ${s.chunks} фрагм`
      : 'пусто';
  } catch (_e) {
    el.textContent = '—';
  }
}

async function renderHistoryList() {
  const box = $('chatHistory');
  if (!box) return;
  let threads = [];
  try { threads = await memListThreads(); } catch (_e) { threads = []; }
  /* Тред, который сейчас открыт, но ещё пуст, не показываем: он появится
   * в списке после первого сообщения. */
  const rows = [];
  for (const t of threads) {
    const msgs = await memMessagesOf(t.threadId).catch(() => []);
    if (!msgs.length) continue;
    rows.push({ thread: t, count: msgs.length });
  }
  if (!rows.length) {
    box.innerHTML = '<div class="chat-history-empty">пока пусто</div>';
    return;
  }
  box.innerHTML = '';
  for (const { thread, count } of rows) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'chat-history-item' + (thread.threadId === activeThreadId ? ' active' : '');
    const label = document.createElement('span');
    label.className = 'chat-history-title';
    label.textContent = thread.title || 'Новый диалог';
    const n = document.createElement('span');
    n.className = 'chat-history-count';
    n.textContent = String(count);
    item.appendChild(label);
    item.appendChild(n);
    item.addEventListener('click', () => { loadThread(thread.threadId); });
    box.appendChild(item);
  }
}

/* ---------- Режимы в омнибоксе ----------
 * Пилюля сама тир не подставляет — тир по-прежнему определяется ВЫБРАННОЙ
 * МОДЕЛЬЮ (тест 32.2). Но пилюля обязана привести выбор модели в соответствие
 * с тем, что она обещает: «Свой ключ» обещает облако, «Рой» — сеть.
 *
 * История дефекта (28.10): пилюля только открывала раздел. Человек с ключом
 * нажимал «Свой ключ», возвращался в чат, а в селекте оставалась локальная
 * модель — запрос уходил воркеру, и вместо ответа провайдера приходило
 * «Ollama недоступна (fetch failed)». Ключ при этом был исправен.
 * Меняем МОДЕЛЬ, а не тир: тир остаётся производным от модели. */
function firstModelIdByTier(wantCloud) {
  for (const [id, info] of MODEL_INFO) {
    if (wantCloud ? info.tier === 6 : info.tier !== 6) return id;
  }
  return '';
}
document.querySelectorAll('.pill').forEach((pill) => {
  pill.addEventListener('click', () => {
    document.querySelectorAll('.pill').forEach((p) => p.classList.toggle('active', p === pill));
    const mode = pill.dataset.mode;
    if (mode === 'byok') {
      /* Ключ есть → сразу переключаем на облачную модель и возвращаем в чат:
       * идти в настройки, когда всё уже настроено, — лишний шаг, из-за
       * которого человек и отправлял запрос, не заметив локальной модели. */
      const selB = $('model');
      const cloudId = firstModelIdByTier(true);
      if (byokKey() && cloudId && selB) {
        selB.value = cloudId;
        syncContourToModel();
        updateShield();
        goToTab('chat');
        const prov = MODEL_INFO.get(cloudId)?.provider || '';
        $('chatHint').textContent = `Свой ключ: запрос уйдёт провайдеру ${prov}, воркеры не используются.`;
        return;
      }
      /* Ключа нет или облачных моделей под него не видно — только туда, где
       * ключ вводится: без него сервер отклонит tier 6 с 401. */
      goToTab('devices');
      $('byokKey')?.focus();
      return;
    }
    if (mode === 'agent') {
      goToTab('agents');
      return;
    }
    /* Рой: локальная модель обязательна. Оставшись на облачной, запрос ушёл
     * бы провайдеру, то есть «Рой» не сделал бы того, что обещает. */
    const selP = $('model');
    if (selP && MODEL_INFO.get(selP.value)?.tier === 6) {
      selP.value = firstModelIdByTier(false);
      syncContourToModel();
      updateShield();
      $('chatHint').textContent = 'Рой: запрос обработает воркер сети, промпт не покидает её.';
    }
    goToTab('chat');
  });
});

/* ---------- Индикатор PII ----------
 * Подпись зависит от выбранной модели, потому что защита разная:
 *   локальная — промпт не покидает сеть вовсе, PII-фильтр не запускается;
 *   облачная  — промпт уходит провайдеру, и классификатор обязан отработать.
 * Одна зелёная плашка на оба случая утверждала бы больше, чем есть. */
function updateShield() {
  const el = $('piiShield');
  if (!el) return;
  const id = $('model')?.value;
  const cloud = id ? MODEL_INFO.get(id)?.tier === 6 : false;
  el.textContent = cloud ? '🛡️ PII-фильтр перед отправкой' : '🛡️ Промпт не уходит наружу';
  el.title = cloud
    ? 'Классификатор PII срабатывает до выхода промпта во внешний API'
    : 'Локальные модели обрабатывают промпт внутри сети TarNet';
}
$('model')?.addEventListener('change', updateShield);
updateShield();

/* ---------- Тоггл дистилляции ----------
 * Это тот же флаг согласия, что галочка в разделе устройств, а не второй
 * переключатель: два независимых флага на одно разрешение разошлись бы, и
 * человек не знал бы, какой из них настоящий. */
const distill = $('distillToggle');
if (distill) {
  distill.addEventListener('change', () => {
    const box = $('consentBox');
    if (!box) return;
    box.checked = distill.checked;
    saveConsent(distill.checked);
  });
}

/* ---------- Панель артефактов ---------- */

function openDrawer(pane) {
  const d = $('artifactDrawer');
  if (!d) return;
  d.hidden = false;
  d.classList.add('open');
  document.querySelector('.app-shell')?.classList.add('drawer-open');
  if (pane) selectDrawerPane(pane);
}
function closeDrawer() {
  const d = $('artifactDrawer');
  if (!d) return;
  d.classList.remove('open');
  d.hidden = true;
  document.querySelector('.app-shell')?.classList.remove('drawer-open');
}
function selectDrawerPane(name) {
  document.querySelectorAll('.drawer-tab').forEach((t) => {
    const on = t.dataset.drawer === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
  });
  if ($('artifactPane')) $('artifactPane').hidden = name !== 'artifact';
  if ($('inspectorPane')) $('inspectorPane').hidden = name !== 'inspector';
}
document.querySelectorAll('.drawer-tab').forEach((t) => {
  t.addEventListener('click', () => selectDrawerPane(t.dataset.drawer));
});
$('artifactToggle')?.addEventListener('click', () => {
  const d = $('artifactDrawer');
  if (d && !d.hidden) closeDrawer(); else openDrawer('artifact');
});
$('artifactClose')?.addEventListener('click', closeDrawer);

/* Артефакт = блок кода из ответа. Кнопка «В Canvas» появляется только у
   блоков длиннее 15 строк: для двухстрочного примера панель на 420px
   отнимала бы место у диалога без пользы. */
function showArtifact(code, lang) {
  const pane = $('artifactPane');
  if (!pane) return;
  pane.innerHTML = '';

  const actions = document.createElement('div');
  actions.className = 'artifact-actions';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn small';
  copyBtn.textContent = 'Копировать';
  copyBtn.addEventListener('click', async () => {
    try { await copyText(code); copyBtn.textContent = '✓ Скопировано'; }
    catch (_e) { copyBtn.textContent = 'Не удалось'; }
    setTimeout(() => { copyBtn.textContent = 'Копировать'; }, 1600);
  });

  const dlBtn = document.createElement('button');
  dlBtn.type = 'button';
  dlBtn.className = 'ghost small';
  dlBtn.textContent = 'Скачать файл';
  dlBtn.addEventListener('click', () => {
    const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `synapse-artifact.${lang || 'txt'}`;
    a.click();
    URL.revokeObjectURL(url);
  });

  actions.appendChild(copyBtn);
  actions.appendChild(dlBtn);
  pane.appendChild(actions);

  const pre = document.createElement('pre');
  pre.className = 'cmd';
  const codeEl = document.createElement('code');
  codeEl.textContent = code;
  pre.appendChild(codeEl);
  pane.appendChild(pre);

  if (typeof hljs !== 'undefined' && lang) {
    try { hljs.highlightElement(codeEl); } catch (_e) { /* язык не поддержан */ }
  }
  openDrawer('artifact');
}

/* Кнопка «В Canvas» добавляется наблюдателем, а не правкой decorateCode:
   тот уже вызывается из renderBot и из истории, и вторая точка вызова
   ломала бы порядок «сначала разметка, потом подсветка». */
const canvasObserver = new MutationObserver((records) => {
  for (const rec of records) {
    for (const node of rec.addedNodes) {
      if (node.nodeType !== 1) continue;
      const pres = node.matches?.('pre') ? [node] : [...(node.querySelectorAll?.('pre') || [])];
      for (const pre of pres) {
        if (pre.dataset.canvasReady === '1') continue;
        const codeEl = pre.querySelector('code');
        const code = (codeEl || pre).textContent || '';
        if (code.split('\n').length <= 15) continue;
        pre.dataset.canvasReady = '1';
        const lang = [...(codeEl?.classList || [])].find((c) => c.startsWith('language-'))?.slice(9) || '';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'code-copy code-canvas';
        btn.textContent = 'В Canvas';
        btn.style.right = '96px';
        btn.addEventListener('click', (ev) => {
          ev.preventDefault();
          showArtifact(code, lang);
        });
        (pre.parentElement && pre.parentElement.classList.contains('code-wrap') ? pre.parentElement : pre).appendChild(btn);
      }
    }
  }
});
if ($('chatLog')) {
  canvasObserver.observe($('chatLog'), { childList: true, subtree: true });
}

/* ---------- Трасса под ответом ----------
 * Строится ТОЛЬКО из полей ответа. Каждое поле здесь либо пришло с сервера,
 * либо измерено на клиенте вокруг запроса. Ни одного декоративного числа. */
function traceBox(res, ms) {
  const det = document.createElement('details');
  det.className = 'swarm-trace-box';

  const isFallback = res.source === 'deterministic_fallback' || res.emulated === true;
  const isCloud = !isFallback && Boolean(res.provider);
  const modelName = res.model || res.model_id || '—';

  /* Заголовок отвечает на вопрос «что со мной сейчас произошло», без
     обещаний о криптографии, которой в этом пути не было. */
  let head;
  if (isCloud) head = `🔑 Внешний API (${esc(res.provider)}) · ${esc(modelName)} · ${ms} мс`;
  /* «Модель не подключена» ничего не объясняет: человек только что включил
   * ПК и ждёт модель. Называем причину, которую сервер и так прислал
   * (`no_workers`), а не общую фразу про несуществующую настройку. */
  else if (isFallback) head = res.fallback_reason === 'no_workers'
    ? `🧪 Демо-ответ — в сети нет активных воркеров · ${ms} мс`
    : `🧪 Демо-ответ — модель не ответила · ${ms} мс`;
  else head = `🖥 Локальный воркер · ${esc(modelName)} · ${ms} мс`;

  const sum = document.createElement('summary');
  sum.innerHTML = `<span>${head}</span>`;
  det.appendChild(sum);

  const body = document.createElement('div');
  body.className = 'trace-body';

  /* Цепочка узлов. Для облака в ней есть PII-фильтр: классификатор
     вызывается на этой ветке обязательно (server.js, перед callExternal).
     Для локального пути фильтра нет — и в цепочке его тоже нет. */
  const chain = document.createElement('div');
  chain.className = 'trace-chain';
  const node = (text, cls = '') => `<span class="trace-node ${cls}">${esc(text)}</span>`;
  const arrow = '<span class="trace-arrow">➔</span>';
  if (isCloud) {
    chain.innerHTML = node('📱 Клиент') + arrow + node('🛡️ PII-фильтр') + arrow + node(`☁️ ${res.provider}`, 'worker');
  } else if (isFallback) {
    chain.innerHTML = node('📱 Клиент') + arrow + node('🧪 шаблон сервера', 'worker');
  } else {
    chain.innerHTML = node('📱 Клиент') + arrow + node(`🧠 Воркер ${short(res.workerAddress || '')}`, 'worker');
  }
  body.appendChild(chain);

  /* Откуда TAR, если модель не работала.
   *
   * Без этого абзаца человек видит «демо-ответ», потом чек — и делает
   * вывод, что платят за воздух либо что его обманывают. На самом деле
   * заглушка не выпускает чек сразу: её работа копится в pending_work и
   * суммируется с следующей работой того же воркера, пока не наберётся
   * порог тира. Числа берём из ответа: 40 и 50 — факт этого запроса, а не
   * константа, которую надо переписывать при смене тира (у nano порог 500).
   *
   * Номера чеков в этот текст не подставляются намеренно: он не выдан в
   * момент ответа, и вписать его значило бы показать номер, которого в
   * базе ещё нет. */
  if (isFallback) {
    const note = document.createElement('div');
    note.className = 'trace-note';
    const pend = res.pending_work ?? res.breakdown?.cwu ?? null;
    const thr = res.threshold ?? null;
    const acc = pend !== null && thr !== null
      ? ` Сейчас накоплено ${esc(pend)} из ${esc(thr)} токенов до чека.`
      : pend !== null
        ? ` Сейчас накоплено ${esc(pend)} токенов до чека.`
        : '';
    note.innerHTML = 'Ответ сгенерирован заглушкой: в сети нет активных воркеров с моделью, '
      + 'поэтому задачу некому выполнить. Заглушка выдаёт текст и копит работу '
      + 'на счётчике — чек за неё выпускается только после порога и помечается '
      + 'как «демо: порог обойдён». Начисленные TAR видны в карточке ниже.' + acc;
    body.appendChild(note);
  }

  const row = (label, value) => {
    const el = document.createElement('div');
    el.className = 'trace-row';
    el.innerHTML = `<span>${esc(label)}</span><b>${esc(value)}</b>`;
    return el;
  };

  /* routing.mode приходит с сервера ('weighted'); в демо-ответе он тоже
     есть, поэтому показываем как есть, а не прячем. */
  if (res.routing && res.routing.mode) body.appendChild(row('маршрут', res.routing.mode));
  /* Private Swarm. Три состояния, а не два: не просили (поля нет), просили и
   * вышло, просили и НЕ вышло. Последнее обязано быть видно: молчание клиент
   * прочитает как «параллель была», а её не было. */
  if (res.swarm) {
    if (res.swarm.enabled === true) {
      const won = short(res.swarm.winnerWorker || '');
      const lost = Number(res.swarm.cancelled || 0);
      body.appendChild(row('swarm', `два узла параллельно · победил ${won}${lost ? `, снято ${lost}` : ''}`));
    } else {
      const why = res.swarm.reason === 'need_two_workers'
        ? 'нужны два воркера в сети'
        : res.swarm.reason === 'all_swarm_arms_failed'
          ? 'обе ветки не ответили'
          : res.swarm.reason === 'no_workers'
            ? 'воркеров нет в сети'
            : (res.swarm.reason || 'не состоялся');
      const el = row('swarm', why);
      el.querySelector('b')?.classList.add('trace-warn');
      body.appendChild(el);
    }
  }
  if (res.model_tier != null) body.appendChild(row('уровень', String(res.model_tier)));
  if (res.tokensGenerated != null) body.appendChild(row('токенов', String(res.tokensGenerated)));
  if (res.workerAddress) body.appendChild(row('воркер', short(res.workerAddress)));
  if (isCloud && res.payment && res.payment.amountTar != null) {
    body.appendChild(row('списано', `${fmt(res.payment.amountTar)} TAR`));
  }
  if (res.fallback_reason) {
    const why = FALLBACK_REASONS[res.fallback_reason] || res.fallback_reason;
    const el = row('причина', why);
    el.querySelector('b')?.classList.add('trace-warn');
    body.appendChild(el);
  }
  /* Ответ Ollama дословно. Отдельная строка, а не суффикс к переводу кода:
   * код — это словарь действий, текст — факт с конкретного ПК. Смешав их,
   * через месяц не отличить одно от другого. */
  if (res.errorDetail) {
    const el = row('ответ Ollama', res.errorDetail);
    el.querySelector('b')?.classList.add('trace-warn');
    body.appendChild(el);
  }

  det.appendChild(body);
  return det;
}

/* ---------- Синхронизация сайдбара ----------
 * Читает уже отрисованные значения. Дублировать запросы к /balance ради
 * второй цифры на том же экране — лишний трафик и второй источник истины. */
const P2P_TEXT = {
  offline: 'P2P офлайн',
  unknown: 'P2P: нет данных',
};
let p2pChecked = false;

/* Два числа, а не одно.
 *
 * Раньше строка показывала только узлы и красила их зелёным, когда их было
 * больше нуля. При этом /inference отвечал `no_workers`: узлы — это рельсы,
 * а работу везут воркеры с моделью, и одно не следует из другого. Владелец
 * выключил ПК, увидел «P2P в сети · 3 узла» и справедливо не понял, почему
 * сеть есть, а работать некому.
 *
 * `routeNodes` здесь НЕ используется намеренно. Это демо-меш на 127.0.0.1
 * (server.js: «три процесса в одной машине сетью не являются»): считать его
 * узлами сети значило бы показать «3 узла» там, где реальное соединение
 * одно. Берём `bridge.connections` — счётчик живых соединений libp2p.
 * `null`, а не 0, когда мост не ответил: «не знаю» и «ноль» — разные факты. */
let p2pNodes = null;

/* Последний /health. Источник `active_workers` для сайдбара: свой запрос
 * ради второй цифры на том же экране — лишний трафик и второй источник
 * истины. Обновляется тем же опросом, что и баннер. */
let lastHealth = null;

/* Предыдущее число активных воркеров из того же /health.
 *
 * Нужно ровно для одного: заметить переход «воркеров не было → появились»
 * (и обратно) и перерисовать селект моделей. Список моделей собирается из
 * /models × /worker/status и на старте мог быть пустым — если воркер
 * подключился уже после открытия страницы, человек видел «нет доступных
 * моделей» до перезагрузки вкладки.
 *
 * Сравнивать с НУЛЁМ, а не с прошлым числом: перезагрузка на каждом 5-секундном
 * тике — это два лишних запроса 12 раз в минуту на вкладку и выжженный лимит.
 * null — «ещё не наблюдали»: стартовый loadModels() уже прошёл, и первое
 * показание сменой не считается. */
let lastWorkerCount = null;

/* Защита от наложения перерисовок: refreshWorkerBanner() зовётся и по таймеру,
 * и на visibilitychange, и после привязки/отвязки ПК. Второй loadModels()
 * поверх незавершённого первого — это те же запросы дважды, без пользы. */
let modelsRefreshPending = false;

/* Перерисовка из уже полученных значений. Вынесена отдельно, потому что
 * два числа приходят разными путями (мост и /health) в разное время:
 * перерисовывать по факту прихода каждого — единственный способ не
 * показать устаревшее «воркеров: 1» после того, как ПК выключили. */
function paintNetworkStatus() {
  const dot = $('p2pDot');
  const text = $('p2pText');
  const wEl = $('workerText');
  if (!dot || !text) return;

  const workers = lastHealth ? Number(lastHealth.active_workers ?? 0) : null;

  /* Зелёный — только когда есть кому работать. Транспорт без воркеров
   * янтарный: сеть не упала, но и задачу сейчас не примет. Серый — когда
   * про соединения не знаем: обещать «всё хорошо» без данных нельзя. */
  if (p2pNodes === null) {
    dot.className = 'dot';
    text.textContent = P2P_TEXT.unknown;
  } else if (p2pNodes === 0) {
    dot.className = 'dot off';
    text.textContent = P2P_TEXT.offline;
  } else {
    dot.className = workers > 0 ? 'dot on' : 'dot warn';
    text.textContent = `P2P: узлов ${p2pNodes}`;
  }

  if (wEl) {
    wEl.textContent = workers === null
      ? '· воркеров: ?'
      : `· воркеров: ${workers}`;
    /* Отдельным цветом только ноль: «воркеров: 0» — это и есть ответ на
     * вопрос «почему no_workers», и он должен читаться, а не теряться в
     * сером тексте рядом с числом узлов. */
    wEl.style.color = workers === 0 ? 'var(--accent-amber)' : '';
  }
}

async function syncP2P() {
  try {
    const s = await call('/p2p/status');
    p2pNodes = s && s.ok && s.bridge && typeof s.bridge.connections === 'number'
      ? s.bridge.connections
      : null;
  } catch (_e) {
    p2pNodes = null;
  }
  paintNetworkStatus();
  p2pChecked = true;
}

function syncSidebar() {
  const addrEl = $('sidebarAddr');
  if (addrEl && ADDR) addrEl.textContent = short(ADDR);

  const balEl = $('sidebarBalance');
  const src = $('balanceVal');
  if (balEl && src) balEl.textContent = src.textContent;

  /* Кнопка faucet в сайдбаре появляется только на пустом балансе: на
     ненулевом она предлагала бы эмиссию тому, кому она не нужна. */
  const pill = $('sidebarFaucet');
  const btn = $('faucetBtn');
  if (pill && btn) {
    const zero = String(src?.textContent || '').trim().startsWith('0.');
    pill.hidden = !(zero && !btn.disabled);
  }
}
setInterval(syncSidebar, 1500);

$('sidebarFaucet')?.addEventListener('click', async () => {
  await claimFaucet();
  syncSidebar();
});

$('copyWallet')?.addEventListener('click', async () => {
  if (!ADDR) return;
  try {
    await copyText(ADDR);
    $('sidebarAddr').textContent = '✓ скопировано';
    setTimeout(() => syncSidebar(), 1400);
  } catch (_e) {
    /* Копирование запрещено — адрес виден в строке, человек выделит сам. */
  }
});

/* Активный .tab после клика в сайдбаре: на телефоне панель должна
   закрываться сама, иначе она закрывает только что открытый раздел. */
document.querySelectorAll('.tab').forEach((t) => {
  t.addEventListener('click', () => { if (window.innerWidth < 1024) closeSidebar(); });
});

bindBento(document);
renderHistoryList();
syncP2P();

/* ---------- Старт ---------- */
(async () => {
  /* Регистрация service worker: без неё Chrome на Android не считает PWA
   * устанавливаемым приложением, а только ярлыком в браузере. Регистрируем
   * после загрузки, чтобы установка SW не задерживала первый рендер.
   *
   * Так как start_url и scope — /app/, SW тоже живёт в /app/sw.js: файл в
   * корне перехватывал бы все запросы приложения, включая /inference. */
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/app/sw.js', { scope: '/app/' }).catch((e) => {
        /* Офлайн-режим отключается, но чат работает: молча терять причину
         * нельзя, поэтому пишем в консоль. */
        console.warn('service worker не зарегистрирован:', e.message);
      });

      /* ПЕРЕЗАПУСК ПРИ СМЕНЕ ОБОЛОЧКИ.
       *
       * SW ставится с `skipWaiting` + `clients.claim`, но уже загруженный
       * документ не перезапускается сам: в памяти остаётся СТАРЫЙ app.js, а
       * новый лежит в кэше. Именно так 2.29.30 «была выложена» — `curl`
       * отдавал новый файл, sha256 совпадал, — а браузер продолжал слать
       * `/inference` без подписи и получать 401 CLIENT_SIGNATURE_REQUIRED.
       * Выглядело это как «фикс не внедрён», хотя он был в файле.
       *
       * Перезапускаем ОДИН раз и только если контроллер уже был: на самой
       * первой установке `clients.claim` тоже шлёт controllerchange, и
       * перезагрузка там была бы лишней. Флаг закрывает цикл, если браузер
       * пришлёт событие повторно. */
      const hadController = Boolean(navigator.serviceWorker.controller);
      let reloadedForShell = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController || reloadedForShell) return;
        reloadedForShell = true;
        window.location.reload();
      });
    });
  }

  /* Личность и ключ подписи — ДО первого рендера. Без адреса запрос
   * /balance/ ушёл бы на пустую строку и вернул 404 на глазах у человека. */
  const freshAddr = await ensureIdentity();
  if (freshAddr) {
    ADDR = freshAddr;
  } else {
    /* WebCrypto Ed25519 нет: работаем как читалка на демо-адресе. Не молчим —
     * причина нужна тем, кто будет разбирать «почему не привязывается». */
    ADDR = legacyDeviceAddress();
    console.warn('ключ подписи недоступен: привязка устройства будет отвергнута');
  }

  $('walletAddr').textContent = `кошелёк: ${ADDR}`;
  /* Карточка переноса называет получателя явно, до нажатия: человек должен
   * видеть, куда уйдёт сумма со старого адреса. */
  if ($('migrateTo')) $('migrateTo').textContent = ADDR;
  /* Старый адрес не стираем молча: человек видел его на экране и мог
   * переписать баланс. Показываем один раз как справку. */
  if (LEGACY_ADDR && LEGACY_ADDR !== ADDR) {
    console.info(`прежний демо-адрес ${LEGACY_ADDR} заменён ключевым ${ADDR}`);
  }
  renderWorkerHelp();
  startBannerPolling();
  /* Реестр провайдеров — ДО loadModels, и это единственное место, где
   * последовательность важнее скорости.
   *
   * loadModels фильтрует облачные модели по списку провайдеров, а этот
   * список строится из реестра. Если реестр ещё пуст, отрабатывает
   * встроенный минимум префиксов, и вместо id провайдеров возвращаются
   * сами префиксы (`sk-`, `AIza`) — фильтр не совпадёт ни с одной моделью,
   * и облачный каталог окажется пустым при рабочем ключе.
   *
   * Цена — один лишний round-trip на старте к статичному /config. */
  await loadProviderRegistry();
  /* Модели и адаптеры грузим параллельно: это два независимых запроса,
   * а последовательное ожидание добавляло к старту лишний round-trip. */
  await Promise.all([loadAdapters(), loadModels()]);
  refreshBalance();
  loadConsent();
  /* История грузится ПОСЛЕ первого рендера и не блокирует его: если она
   * недоступна, чат всё равно рабочий — просто пустой. */
  restoreLastThread().then((n) => {
    if (n > 0) console.info(`история: восстановлено ${n} сообщений`);
  });
})();
