#!/usr/bin/env node
"use strict";

/* ===== TarNet / Synapse — dPoUW v2.1 =====
 *
 * Экономика: Deterministic Proof-of-Useful-Work.
 * Каждая подтверждённая единица работы даёт точное начисление.
 * Вероятностных выплат нет: сумма зависит только от объёма работы,
 * коэффициента тарифа и флага качества.
 *
 * Начисления off-chain и мгновенны. On-chain уходит только итоговый
 * накопительный чек — при выводе или раз в SETTLEMENT_INTERVAL_SEC. */

const express = require('express');
const cors = require('cors');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');
const fs = require('fs');

const {
  CONFIG, TIER6, FAUCET, TIER_WEIGHTS, normalizeTier, round,
  PROVIDER_REGISTRY,
} = require('./config');
const { classifyDomain, selectModel, selectSwarmModels } = require('./model-router');
const { CWUCalculator, RewardEngine, verifyQuality, epochEmission, epochIndex, omega } = require('./economics');
const { CumulativeLedger, receiptPayload, epochState, releasedFor, bumpEpoch } = require('./ledger');
const { getGenesisHash, verifyWorkerDagChain } = require('./dag-chain');
const workerBox = require('./worker-box');
const LLM = require('./llm-adapter');
/* Каталог моделей для установщика (2.31.8): детект железа → рекомендации.
 * Один модуль на сервер и приёмку, чтобы лестница «железо → модель» не
 * разъехалась между двумя копиями правил. */
const { installCatalog } = require('./install-catalog');
/* Conversation Memory (2.29.1). Один модуль на сервер и воркер: форму
 * истории и оценку токенов нельзя держать в двух копиях — они разойдутся
 * ровно на том поле, которое сверяется хешем промпта. */
const conversation = require('./conversation');
/* Фаза 2.5: консервативный PII-классификатор (regex + ONNX NER для имён).
 * Заменяет голый regex в llm-adapter на гибрид: замер показал, что NER-модель
 * bert-base-NER не видит телефонов и email, поэтому regex остаётся обязательным. */
const { PIIClassifier } = require('./pii-classifier');
const benchmarkGate = require('./benchmark-gate');
const onion = require('./onion');
const { startDemoMesh, describeMesh } = require('./p2p-demo');
/* Фаза 3, шаг 1: мост к libp2p-узлу (p2p-node/bridge.js).
 * Модуль на голом `net` и не бросает: отсутствие моста — штатное состояние,
 * backend-api не должен зависеть от p2p ни при старте, ни в работе. */
const p2pBridge = require('./p2p-bridge-client');
/* Решение «кому отдавать задачу» — отдельным модулем, чтобы проверялось
 * тестом, а не глазами. См. комментарий в `dispatch-gate.js`. */
const dispatchGate = require('./dispatch-gate');

/* ===== Секрет spot-check (2.29.24) =====
 *
 * Им подписывается выбор работы для слепой проверки: bucket =
 * HMAC-SHA256(SPOT_CHECK_SECRET, taskId) % 100. Воркер получает taskId и
 * собственный ответ ДО расчёта, поэтому seed не может выводиться только из
 * них — иначе он предскажет bucket и подсунет дешёвую модель на работах вне
 * выборки. Секрет живёт только в этом процессе и в ответы не попадает.
 *
 * Никакого захардкоженного дефолта: если TARNET_SPOT_CHECK_SECRET не задан,
 * берётся 32 случайных байта на старте. Это значит, что перезапуск сервиса
 * пересобирает выборку — и это честно: предсказуемый секрет не секрет.
 * Для юнит-проверок секрет можно задать окружением (фиксированный ключ). */
const SPOT_CHECK_SECRET = process.env.TARNET_SPOT_CHECK_SECRET || crypto.randomBytes(32);

/* Capabilities Discovery как ФАКТ СЕТИ, а не как догадка о чужой машине
 * (2.26.0, Блок 1.3).
 *
 * ЗАЧЕМ КЭШ. /health — самый частый эндпоинт: его опрашивают мониторинг,
 * verify.sh и сам воркер при старте. Ходить в сокет моста на каждый вызов
 * значило бы связать доступность HTTP со скоростью libp2p: пока мост
 * занят DHT-поиском, /health отвечал бы секундами. Кэш на 15 с отвязывает
 * два разных здоровья — HTTP и p2p.
 *
 * ЗАЧЕМ ТАЙМАУТ 300 мс. Мост может молчать (завис, перегружен). Ждать
 * дольше — значит отвечать на health-check дольше, чем мониторинг считает
 * отказом. Не успели — возвращаем null: «не знаю» честнее, чем медленный
 * ответ, который будет прочитан как «сервер умер».
 *
 * ЗНАЧЕНИЕ — ДВА НЕЗАВИСИМЫХ ФАКТА, снятых одним запросом в сокет:
 *
 *   channels — авторизованные живые каналы задач (`worker_addresses`).
 *              Именно по ним диспетчер реально доставляет задачу
 *              (`dispatchTaskOverP2p` → `p2pTaskChannels`).
 *   records  — живые записи в DHT (`worker_records.live`, `expiresAt > now`).
 *              Это «объявился в сети», а не «готов считать».
 *
 * ПОЧЕМУ ИХ НЕЛЬЗЯ СЛИТЬ. Счётчик по записям отвечает «объявлен ли воркер»,
 * по каналам — «можно ли ему доставить прямо сейчас». Запись без канала дала
 * бы ровно тот дефект, ради которого поле вводится, только в другую сторону:
 * /health сказал бы «воркер жив», а задача не ушла бы никуда. Поэтому
 * `active_p2p_workers` считается по КАНАЛАМ, а записи отдаются РЯДОМ —
 * по паре видно «объявился, но не принимает».
 *
 * responded:false — это НЕ нули. Мост молчит или недоступен, и «воркеров
 * нет» отличимо от «транспорт лежит» только так. Наружу уходят те же null. */
let _p2pCache = { at: 0, value: null };
async function p2pStatusFact() {
  const TTL_MS = 15000;
  const now = Date.now();
  if (now - _p2pCache.at < TTL_MS) return _p2pCache.value;

  let value = {
    responded: false, channels: null, records: null, capabilities: null, model_families: null,
  };
  try {
    const r = await p2pBridge.send({ action: 'status' }, { timeoutMs: 300 });
    if (r && r.ok === true) {
      /* Поля могут отсутствовать у моста старой версии. Тогда именно null:
       * «версия не отдаёт» — это не «ноль воркеров». */
      const wa = Array.isArray(r.worker_addresses) ? r.worker_addresses : null;
      const wr = r.worker_records;
      value = {
        responded: true,
        channels: wa ? wa.length : null,
        records: wr && typeof wr.live === 'number' ? wr.live : null,
        capabilities: wr && typeof wr.with_capabilities === 'number' ? wr.with_capabilities : null,
        model_families: wr && Array.isArray(wr.model_families) ? wr.model_families : null,
      };
    }
  } catch (_e) { /* responded:false — состояние НЕИЗВЕСТНО, а не «пусто» */ }

  /* ВОРКЕРЫ НА WS (2.30.0).
   *
   * `worker_addresses` у моста — это только пиры libp2p с открытым каналом
   * задач. Воркер на ПК держит сокет `/p2p/worker` и в мост не виден вовсе.
   * Пока их не считали, /health на VPS с живым воркером отдавал
   * `active_p2p_workers: 0`, и `p2pPrecondition` в браузере отказывал ещё
   * ДО попытки соединения — та самая «молчаливая дверь», только с другой
   * стороны.
   *
   * Почему СЛОЖЕНИЕ, а не «взять большее»: это разные узлы и разные пути
   * доставки, и «сколько могут принять» — сумма, а не максимум.
   * Считаем только живые сокеты: `snapshot().workers` уже отбрасывает
   * удалённые из Map при закрытии. */
  const wsCount = (() => {
    try { return wsInbound.snapshot().workers.length; } catch (_e) { return 0; }
  })();
  if (wsCount > 0) {
    value.channels = (value.channels === null ? 0 : value.channels) + wsCount;
    /* Если мост молчит, но WS-воркеры есть — состояние известно частично:
     * сказать `null` значило бы «не знаю», хотя воркер точно есть. */
    value.responded = true;
    value.ws_channels = wsCount;
  } else {
    value.ws_channels = 0;
  }
  _p2pCache = { at: now, value };
  return value;
}

/* Четыре P2P-факта в одной форме для /health, /worker/status и /summary.
 *
 * ЗАЧЕМ ОТДЕЛЬНАЯ ФУНКЦИЯ. Три эндпоинта отвечают на один вопрос «есть ли
 * кому считать по P2P». Если имена или семантика полей разойдутся хоть на
 * одном, мониторинг и PWA увидят разное состояние одной системы — тот самый
 * дефект «два пути», что стоил нам двух вечеров.
 *
 * `null` вместо `0`: мост не ответил — это «не знаю», а не «воркеров нет». */
function p2pWorkersFields(p2p) {
  const known = Boolean(p2p && p2p.responded);
  return {
    active_p2p_workers: known ? p2p.channels : null,
    p2p_worker_records: known ? p2p.records : null,
    p2p_model_families: known && Array.isArray(p2p.model_families) ? p2p.model_families : null,
    p2p_transport_known: known,
    /* Вклад сокетов ОТДАЁТСЯ наружу, а не только считается.
     *
     * Дефект, поймавший себя на проде 2.30.0: `p2pStatusFact` складывал
     * `ws_channels`, а эта функция его не переносила — поле вычислялось и
     * выбрасывалось, поэтому `/health` его не содержал вовсе, и по ответу
     * нельзя было отличить «воркеров нет» от «считаем, но не показываем».
     * Ровно тот же класс, что §Б.128: факт известен системе и теряется на
     * пути к тому месту, где его читают. */
    ws_channels: p2p && Number.isFinite(p2p.ws_channels) ? p2p.ws_channels : 0,
  };
}
/* 2.22.7: архив p2p-node для установщика. Модуль чистый (fs + zlib, без сети
 * и без БД), поэтому проверяется обычными юнит-тестами — архив можно собрать
 * и распаковать, не поднимая сервер. */
const p2pBundle = require('./p2p-bundle');
/* Право на задачу и его проверка (2.29.36). Тот же модуль, что у воркера:
 * приёмка P2P-постоплаты (`POST /p2p/settle`) обязана проверять грант ТЕМ ЖЕ
 * кодом, что и `task-handler.js`, иначе два «проверяльщика» разойдутся на
 * первой правке, и расхождение будет выглядеть как «воркер принял, сервер
 * отверг». `require` ESM-модуля работает на Node 24 (проверено). */
const taskGrant = require('./p2p-node/task-grant.js');
/* Фаза 2: TarNet ID, оффлайн-синхронизация чатов, Knowledge Loop.
 * Спека-источник — v2.2.2 (v2.2.1 отозвана: недетерминированные ключи + wrtc). */
const tarIdentity = require('./identity');
const jcs = require('./jcs');
/* Выбор лучшего из двух ответов роя (2.19.1). Модуль чистый: ни БД, ни сети —
 * поэтому проверяется обычными юнит-тестами, без поднятия сервера. */
const swarmSynth = require('./swarm-synthesis');
/* Выбор адресата и пары для роя — одно правило на WS и на P2P.
 * Здесь дважды ломался рой: сначала `taskClient.send` брал первый живой
 * канал, потом `dispatchTaskOverP2p` брал `channels[0]`, игнорируя адрес
 * руки. Вынесено в модуль, чтобы проверялось обычным `node`, без моста. */
const channelPick = require('./p2p-channel-pick');
const chatSync = require('./chat-sync');
const knowledgeLoop = require('./knowledge-loop');
/* Волна 4: лимиты агента, резерв и цикл Think→Act→Observe.
 * Модуль чистый (без БД): сервер передаёт ему снимок лимитов и каталог
 * инструментов, а запись денег остаётся здесь, рядом с debit/credit. */
const agentRuntime = require('./agent-runtime');
/* Волна 5: входящий WebSocket-мультиплексинг воркеров.
 * Модуль не знает про БД и Express: сервер передаёт ему get/run/all и
 * обработчик результата. Так не возникает циклического require. */
const { createWsInbound } = require('./ws-inbound');

// ===== Configuration =====
const PORT = process.env.PORT || 3001;
const DB_PATH = process.env.TARNET_DB || path.join(__dirname, 'tarnet.db');
/* Снимок ДО открытия базы. SQLite создаёт заголовок 4096 байт при первом
 * открытии, поэтому проверка "размер === 0" ПОСЛЕ старта не срабатывает
 * никогда: пустой файл к моменту ответа /health уже не пустой. Замер здесь —
 * единственное место, где видно исходное состояние.
 *
 * ОТСУТСТВИЕ ФАЙЛА — это тоже пустая база, и раньше именно этот случай молчал:
 * fs.statSync на несуществующем пути бросает ENOENT, catch возвращал false, и
 * /health не показывал warning. А свежая установка — это ровно "файла ещё нет":
 * самый частый случай оставался без сигнала. Поймано приёмкой живым HTTP
 * (оба варианта: 0-байтный файл и отсутствующий), а не чтением кода. */
const DB_WAS_EMPTY_AT_START = (() => {
  try { return fs.statSync(DB_PATH).size === 0; }
  catch (e) { return e && e.code === 'ENOENT'; }
})();

const TIERS = Object.keys(TIER_WEIGHTS);
const BASE_MODEL = 'base-model';
const TREASURY_ADDRESS = '0x' + 'f'.repeat(40);
const SCHEMA_VERSION = '2.1.0-dpouw';

/* Версия СБОРКИ — то, чего раньше не было и из-за чего деплой приходилось
 * проверять только через `git rev-parse HEAD` на сервере.
 *
 * SCHEMA_VERSION выше — версия схемы dPoUW, она меняется при изменении
 * формата чеков/полей и НЕ отражает, какой код задеплоен. Это разные вещи,
 * и путать их — значит снова искать в /health несуществующее поле.
 *
 * Значение по умолчанию берётся из package.json (единственный источник),
 * BUILD_VERSION позволяет переопределить при упаковке без правки файла. */
const BUILD_VERSION = process.env.BUILD_VERSION || '2.31.8'
  || (() => { try { return require('./package.json').version; } catch (_e) { return 'unknown'; } })();

/* Один экземпляр на процесс: модель (если включена) загружается лениво один раз
 * и переиспользуется всеми запросами. */
const piiClassifier = new PIIClassifier();

/* ===== Секреты и криптография =====
 * Мастер-ключ лежит в файле с правами 0600 — не в БД и не в git.
 * Приватные ключи кошельков шифруются AES-256-GCM перед записью в SQLite. */
const SECRETS_DIR = process.env.TARNET_SECRETS_DIR || path.join(__dirname, '.secrets');

function loadOrCreateSecret(name, bytes = 32) {
  fs.mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
  const file = path.join(SECRETS_DIR, name);
  try {
    return fs.readFileSync(file);
  } catch (_e) {
    const buf = crypto.randomBytes(bytes);
    fs.writeFileSync(file, buf, { mode: 0o600 });
    return buf;
  }
}

const MASTER_KEY = loadOrCreateSecret('master.key');

function encryptSecret(plaintext) {
  if (typeof plaintext !== 'string' || !plaintext.length) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', MASTER_KEY, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
}

/* Детерминированное шифрование для файлов, содержимое которых служит
 * идентификатором версии.
 *
 * ПОЧЕМУ НЕ encryptSecret(): там случайный IV, и на одном и том же наборе
 * данных каждый прогон давал бы новый шифротекст. JSONL-датасет хешируется
 * в adapterHash, поэтому случайный IV превращал бы один датасет в новую
 * версию адаптера при каждом запуске и наполнял бы adapter_versions
 * дублями, которые нечем отличить друг от друга (это же записано в
 * mock_train.py как причина хешировать содержимое, а не время).
 *
 * IV здесь выведен из открытого текста через HMAC-SHA256 под мастер-ключом
 * (схема synthetic IV). Для GCM это безопасно, пока один IV не встречается
 * у двух РАЗНЫХ текстов: совпадение IV означает совпадение текста, то есть
 * повторное шифрование того же значения, а не повторное использование nonce
 * на новом сообщении. Примитив остаётся AES-256-GCM.
 *
 * Цена предсказуемости честная и её надо знать: одинаковые prompt/response
 * в двух записях дают одинаковый шифротекст, то есть файл выдаёт факт
 * повтора. Для датасета это приемлемо; для произвольных секретов — нет,
 * там остаётся encryptSecret(). */
function encryptTextDeterministic(plaintext, opts = {}) {
  if (typeof plaintext !== 'string' || !plaintext.length) return null;
  const iv = crypto.createHmac('sha256', MASTER_KEY)
    .update(plaintext, 'utf8').digest().subarray(0, 12);
  const cipher = crypto.createCipheriv('aes-256-gcm', MASTER_KEY, iv);

  /* AAD (2.26.0, Блок 7.3).
   *
   * ЗАЧЕМ. Без AAD шифротекст поля `prompt` можно переставить в поле
   * `response` (или в чужую строку) — тег подойдёт, потому что он подтверждает
   * только «эти байты не менялись», но не «это байты ИМЕННО ЭТОГО поля».
   * Датасет обучается на перепутанных парах, и никакая проверка не сработает.
   *
   * ПОЧЕМУ В AAD ИДЁТ `promptHash`, А НЕ id СТРОКИ В БД. AAD обязан
   * воспроизводиться при проверке. id в файле не лежит, а `promptHash` — есть,
   * открыто и стабильно. AAD, который нельзя пересчитать из самого артефакта,
   * сделал бы файл непроверяемым.
   *
   * ПОЧЕМУ ВЕРСИЯ v2, А НЕ ПРАВКА v1. Уже записанные файлы и строки БД
   * зашифрованы без AAD; смена формата на месте превратила бы их в
   * нерасшифровываемый мусор. v2 читается рядом со старым v1. */
  const aad = opts.aad ? Buffer.from(String(opts.aad), 'utf8') : null;
  if (aad) cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag().toString('base64');

  return aad
    ? `enc:v2:${iv.toString('base64')}:${tag}:${ct.toString('base64')}`
    : `enc:v1:${iv.toString('base64')}:${tag}:${ct.toString('base64')}`;
}

function decryptSecret(blob, opts = {}) {
  if (typeof blob !== 'string' || !blob.length) return null;
  if (!blob.startsWith('enc:v1:') && !blob.startsWith('enc:v2:')) return blob;
  const parts = blob.split(':');
  if (parts.length !== 5) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', MASTER_KEY, Buffer.from(parts[2], 'base64'));
    /* AAD ставится ТОЛЬКО для v2: у v1 его не было, и вызов setAAD на нём
     * изменил бы тег — то есть старые записи перестали бы читаться.
     *
     * ВАЖНО: `blob.split(':')` даёт ['enc','v2',iv,tag,ct] — версия лежит
     * в parts[1], а НЕ в parts[0]. Проверка `parts[0] === 'enc:v2'` никогда
     * не срабатывала бы, и любая v2-запись молча возвращала бы null,
     * то есть датасет выглядел бы повреждённым. */
    if (parts[1] === 'v2') {
      if (!opts.aad) return null;
      decipher.setAAD(Buffer.from(String(opts.aad), 'utf8'));
    }
    decipher.setAuthTag(Buffer.from(parts[3], 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(parts[4], 'base64')), decipher.final()]).toString('utf8');
  } catch (_e) {
    return null;
  }
}

/* ===== Ed25519 =====
 * Адрес = 0x + sha256(SPKI-DER публичного ключа)[0..40].
 * Подпись = Ed25519 над канонической строкой (null algorithm). */
function generateWallet() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const address = '0x' + crypto.createHash('sha256').update(der).digest('hex').slice(0, 40);
  return { address, publicKeyPem, privateKeyPem };
}

function signPayload(payload, privateKeyPem) {
  const key = crypto.createPrivateKey(privateKeyPem);
  return crypto.sign(null, Buffer.from(payload, 'utf8'), key).toString('base64');
}

function verifyPayload(payload, signatureB64, publicKeyPem) {
  try {
    if (!signatureB64 || !publicKeyPem) return false;
    const key = crypto.createPublicKey(publicKeyPem);
    return crypto.verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(signatureB64, 'base64'));
  } catch (_e) {
    return false;
  }
}

/* ===== client_signature (закрытый пункт аудита) =====
 * Раньше подпись клиента принималась, но не проверялась — то есть её
 * наличие ничего не гарантировало. Теперь, если client_signature передан,
 * он ОБЯЗАН сойтись по Ed25519 с публичным ключом клиента из wallets, иначе
 * запрос отвергается с 400.
 *
 * Канонический payload фиксирован и не зависит от порядка полей в JSON:
 *   clientAddress:workerAddress:tokens:tier:actionId
 * actionId пустой — значит пустая строка, а не пропуск разделителя. */

/* Диагностика отказа подписи (2.31.1).
 *
 * ПОЧЕМУ ЭТО ОТДЕЛЬНАЯ ФУНКЦИЯ, А НЕ СТРОКА У КАЖДОГО `return`. Причина
 * «client_signature rejected» без полей неотличима от гадания: каноническая
 * строка обязана совпасть с серверной БАЙТ В БАЙТ, и расхождение ОДНОГО
 * поля — регистр адреса, `tier` числом вместо строки, чужой `nonce` — даёт
 * ровно тот же текст ответа. Один хелпер держит формат лога единым, а
 * дублирование по шести `return` разошлось бы на первой правке.
 *
 * Секрета здесь нет: адреса публичны, подпись — не ключ, `promptHash` — хеш,
 * а не текст промпта. Приватный ключ в лог не попадает никогда. */
function warnSignatureReject(where, body, detail) {
  try {
    const sig = String(body?.client_signature ?? body?.clientSignature ?? '');
    console.warn('[client_signature] отказ (%s): %s', where, detail.reason);
    console.warn('[client_signature]   clientAddress=%s workerAddress=%s tier=%s',
      body?.clientAddress ?? '(не назван)',
      body?.workerAddress ?? '(пусто)',
      body?.tier ?? '(не задан)');
    console.warn('[client_signature]   nonce=%s timestamp=%s',
      body?.nonce ?? '(нет)', body?.timestamp ?? '(нет)');
    console.warn('[client_signature]   canonical_payload=%s',
      detail.payload ?? '(не построен)');
    console.warn('[client_signature]   signature_received=%s…%s (len %d)',
      sig.slice(0, 16), sig.slice(-8), sig.length);
  } catch (_e) { /* диагностика не должна ломать запрос */ }
}

function clientSignPayload({ clientAddress, workerAddress, tokens, tier, actionId }) {
  return [clientAddress, workerAddress, String(tokens), String(tier), actionId || ''].join(':');
}

/* Возвращает {ok, reason}. ok=true также когда подписи нет: это
 * необязательный, но проверяемый механизм. */
function checkClientSignature(body, { workerAddress, tokens, tier }) {
  const sig = body?.client_signature ?? body?.clientSignature;
  if (!sig) return { ok: true, present: false };

  const clientAddress = typeof body.clientAddress === 'string' ? body.clientAddress : null;
  if (!clientAddress) {
    const r = { ok: false, present: true, reason: 'client_signature requires clientAddress' };
    warnSignatureReject('checkClientSignature', body, r);
    return r;
  }
  const w = get('SELECT publicKeyPem FROM wallets WHERE address = ?', [clientAddress]);
  if (!w || !w.publicKeyPem) {
    const r = { ok: false, present: true, reason: 'unknown clientAddress — no public key on file' };
    warnSignatureReject('checkClientSignature', body, r);
    return r;
  }

  const payload = clientSignPayload({
    clientAddress, workerAddress, tokens, tier, actionId: body.actionId,
  });
  const valid = verifyPayload(payload, String(sig), w.publicKeyPem);
  if (!valid) {
    /* Собираем каноническую строку сервера — её сравнивают с клиентской из
     * лога браузера. Ожидаемый адрес и подпись уже печатает хелпер. */
    warnSignatureReject('checkClientSignature', body, {
      reason: 'signature does not match the canonical payload',
      payload,
    });
  }
  return {
    ok: valid,
    present: true,
    valid,
    payload,
    reason: valid ? 'signature verified' : 'signature does not match the canonical payload',
  };
}

/* Окно, в котором подписанный запрос ещё принимается (2.29.30).
 *
 * ПОЧЕМУ 5 МИНУТ В ОБЕ СТОРОНЫ, А НЕ ТОЛЬКО «НЕ СТАРШЕ». Часы клиента и
 * сервера расходятся, и односторонняя проверка «ts >= now - 5min» на
 * машине, чьи часы убежали вперёд, отбивала бы все запросы подряд без
 * внятной причины. Симметричное окно одинаково наказывает и устаревший, и
 * «пришедший из будущего» запрос, а запас в 5 минут покрывает реальный
 * дрейф часов без ручной синхронизации. */
const INFERENCE_SIGNATURE_WINDOW_MS = 5 * 60 * 1000;

/* Строгая нормализация промпта (2.29.30). Хеш обязан считаться над ОДНИМ
 * И ТЕМ ЖЕ байтовым представлением на клиенте и на сервере.
 *
 * ЧТО ИМЕННО НОРМАЛИЗУЕТСЯ И ПОЧЕМУ ТОЛЬКО ЭТО. Только перевод строки:
 * браузер из textarea отдаёт `\r\n` (Windows) или `\r` (старый Mac), а
 * сервер видит уже `\n` или наоборот — в зависимости от того, кто где
 * нормализовал. Приведение `\r\n` и `\r` к `\n` — единственная замена,
 * которая обязана совпасть, потому что её делает и HTTP-слой, и браузер,
 * и каждый по-своему.
 *
 * ЧЕГО НЕ ДЕЛАЕТСЯ: НИКАКОГО `trim()`. Обрезка пробелов меняет длину
 * текста, и если клиент хеширует до неё, а сервер после (или наоборот),
 * подпись расходится на любом промпте с ведущим/хвостовым пробелом —
 * то есть на каждом вставленном из буфера. Хеш считается над текстом,
 * который реально уходит в модель; `trim` допустим только ДО формирования
 * `body.prompt`, но не между подписью и проверкой. */
function normalizePromptForHash(prompt) {
  return String(prompt ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/* Для /inference число токенов заранее неизвестно — его даёт модель.
 * Поэтому канонический payload другой, и это задокументировано, а не
 * подразумевается: подписывается хеш промпта, а не сам текст.
 *   clientAddress:workerAddress:tier:sha256(prompt):nonce:timestamp
 * Значение tokens подставить невозможно, иначе подпись проверялась бы
 * после оплаты, то есть уже бесполезно.
 *
 * nonce и timestamp входят в строку, а не лежат рядом с подписью: иначе
 * перехваченный запрос переигрывался бы правкой этих двух полей в теле,
 * не трогая саму подпись. */
function checkInferenceSignature(body, { workerAddress, tier, consumeNonce = true }) {
  const sig = body?.client_signature ?? body?.clientSignature;
  if (!sig) return { ok: true, present: false };

  const clientAddress = typeof body.clientAddress === 'string' ? body.clientAddress : null;
  if (!clientAddress) {
    const r = { ok: false, present: true, reason: 'client_signature requires clientAddress' };
    warnSignatureReject('checkInferenceSignature', body, r);
    return r;
  }
  const w = get('SELECT publicKeyPem FROM wallets WHERE address = ?', [clientAddress]);
  if (!w || !w.publicKeyPem) {
    const r = { ok: false, present: true, reason: 'unknown clientAddress — no public key on file' };
    warnSignatureReject('checkInferenceSignature', body, r);
    return r;
  }

  /* Без nonce и timestamp подпись не проверяется вовсе: старый клиент,
   * приславший четырёхчастную строку, получил бы «signature does not match»
   * вместо понятного «обновите приложение». Отказ с кодом честнее. */
  const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : '';
  const tsRaw = body.timestamp != null ? Number(body.timestamp) : NaN;
  if (!nonce || !Number.isFinite(tsRaw)) {
    const r = {
      ok: false, present: true, reason: 'client_signature requires nonce and timestamp',
      code: 'SIGNATURE_FIELDS_MISSING',
    };
    warnSignatureReject('checkInferenceSignature', body, r);
    return r;
  }

  /* Окно проверяется ДО подписи: просроченный запрос незачем проверять
   * криптографией, а главное — незачем гасить его nonce. Иначе протухший
   * запрос успевал бы «сжечь» nonce, которым клиент ещё хотел пользоваться. */
  const skew = Math.abs(Date.now() - tsRaw);
  if (skew > INFERENCE_SIGNATURE_WINDOW_MS) {
    const r = {
      ok: false, present: true, reason: 'signed request is outside the 5 minute window',
      code: 'SIGNATURE_EXPIRED', skewMs: skew,
    };
    warnSignatureReject('checkInferenceSignature', body, r);
    return r;
  }

  const promptHash = crypto.createHash('sha256')
    .update(normalizePromptForHash(body.prompt), 'utf8').digest('hex');
  const payload = [clientAddress, workerAddress || '', String(tier), promptHash, nonce, String(tsRaw)].join(':');
  const valid = verifyPayload(payload, String(sig), w.publicKeyPem);
  if (!valid) {
    /* Самая частая причина «client_signature rejected»: строка клиента
     * разошлась с серверной хотя бы в одном поле. Печатаем обе — причину
     * видно по первой же попытке, а не по серии догадок. */
    warnSignatureReject('checkInferenceSignature', body, {
      reason: 'signature does not match the canonical payload',
      payload,
    });
    return {
      ok: false, present: true, valid: false, payload,
      reason: 'signature does not match the canonical payload',
      code: 'SIGNATURE_MISMATCH',
    };
  }

  /* Гасим nonce ТОЛЬКО после того, как подпись сошлась: иначе подделанный
   * запрос с чужим nonce мог бы «сжечь» его и сорвать настоящий вызов
   * (дешёвый отказ в обслуживании). Атомарность даёт PRIMARY KEY. */
  if (consumeNonce) {
    try {
      run('INSERT INTO inference_nonces (nonce, usedAt) VALUES (?, ?)', [nonce, Date.now()]);
    } catch (_e) {
      const r = {
        ok: false, present: true, valid: true, payload,
        reason: 'nonce already used — запрос повторён', code: 'NONCE_REUSED',
      };
      warnSignatureReject('checkInferenceSignature', body, r);
      return r;
    }
    sweepInferenceNonces();
  }

  return {
    ok: true, present: true, valid: true, payload, nonce, timestamp: tsRaw,
    reason: 'signature verified',
  };
}

/* Чистка старых nonce. Без неё таблица растёт вечно: каждый вызов
 * добавляет строку, а нужна она только 5 минут. Вызывается лениво из
 * проверки подписи (раз в N вызовов), а не таймером: лишний интервал
 * ради одной таблицы — лишняя точка отказа при старте. */
let _nonceSweepAt = 0;
function sweepInferenceNonces(now = Date.now()) {
  if (now - _nonceSweepAt < 60 * 1000) return;
  _nonceSweepAt = now;
  try {
    run('DELETE FROM inference_nonces WHERE usedAt < ?', [now - INFERENCE_SIGNATURE_WINDOW_MS]);
  } catch (_e) { /* чистка не критична для работы */ }
}

/* Ключ шлюза, которым подписываются чеки. Детерминированно выводится из
 * мастер-ключа, поэтому стабилен между перезапусками без отдельной записи:
 * потеря файла шлюза не ломает историю подписей. */
function deriveGatewayKey() {
  const seed = crypto.hkdfSync('sha256', MASTER_KEY, Buffer.alloc(0), 'tarnet-gateway-signing', 32);
  // PKCS8-обёртка для Ed25519 seed: 302e020100300506032b657004220420 || seed
  const der = Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.from(seed),
  ]);
  const privateKey = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const publicKey = crypto.createPublicKey(privateKey);
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const address = '0x' + crypto.createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 40);
  return { address, publicKeyPem, privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

const GATEWAY = deriveGatewayKey();

// ===== Database =====
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
/* Затираем удалённые данные нулями, а не оставляем их в свободных страницах.
 * Без этого очистка колонки (response = NULL) не убирает текст с диска: старая
 * версия страницы остаётся в файле и находится поиском по строкам. */
db.exec('PRAGMA secure_delete = ON;');
db.exec('PRAGMA foreign_keys = ON;');

/* ===== Чекпоинт WAL при старте =====
 *
 * WAL не уменьшается сам: контрольная точка по умолчанию срабатывает на
 * 1000 страниц, но файл при этом НЕ усекается, поэтому после серии
 * рестартов `-wal` остаётся большим и копится. Замер на проде 05.11.2026:
 * база 2.2 МБ, а `tarnet.db-wal` — 675 КБ, то есть треть размера базы
 * лежала в журнале. Резервная копия «одного файла .db» при таком раскладе
 * теряет последние транзакции — их видно только через WAL.
 *
 * TRUNCATE, а не PASSIVE: PASSIVE переписывает страницы в базу, но файл
 * оставляет прежнего размера. Нам нужно именно усечение, иначе следующая
 * проверка снова покажет те же байты и «ничего не изменилось».
 *
 * Сразу после открытия мы единственное соединение в процессе, поэтому
 * busy быть не должно; если всё же вернулся busy (старый процесс ещё
 * дописывает), это НЕ повод не стартовать: журнал валиден, checkpoint
 * сделает следующий запуск. Поэтому ошибка только логируется.
 */
try {
  /* Размер журнала ДО, а не `log` из ответа: TRUNCATE обнуляет счётчик
   * в самом вызове, и `log` приходит нулём даже когда журнал был на
   * 4 МБ (проверено). По `log` нельзя ни отчитаться, ни доказать, что
   * чекпоинт был нужен — остаётся замер файла. */
  const walPath = `${DB_PATH}-wal`;
  let walBefore = 0;
  try { walBefore = fs.statSync(walPath).size; } catch (_e) { /* журнала нет — WAL пуст */ }

  const ck = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  const busy = ck && Number(ck.busy) === 1;

  let walAfter = 0;
  try { walAfter = fs.statSync(walPath).size; } catch (_e) { /* усечён до нуля */ }

  if (busy) {
    console.log(
      `🗄️  WAL: checkpoint не завершён (busy) — журнал ${walBefore} Б остался, ` +
      `сделает следующий старт`
    );
  } else if (walBefore > 0) {
    console.log(
      `🗄️  WAL: checkpoint при старте, журнал ${walBefore} → ${walAfter} Б ` +
      `(освобождено ${Math.max(0, walBefore - walAfter)})`
    );
  }
} catch (e) {
  console.log(`🗄️  WAL: checkpoint при старте не удался — ${e.message}`);
}

db.exec(`
CREATE TABLE IF NOT EXISTS wallets (
  address TEXT PRIMARY KEY,
  publicKeyPem TEXT,
  privateKeyPem TEXT,
  createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS nodes (
  address TEXT PRIMARY KEY,
  stake REAL,
  reputation REAL,
  isTeeAttested INTEGER,
  routingWeight REAL,
  createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS adapters (
  adapterId TEXT PRIMARY KEY,
  authorAddress TEXT NOT NULL,
  baseModel TEXT,
  royaltyRate REAL NOT NULL DEFAULT 0.05,
  createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS work_receipts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workerAddress TEXT NOT NULL,
  cwu REAL NOT NULL,
  tier TEXT NOT NULL,
  feeGrossTar REAL NOT NULL DEFAULT 0,
  feeRewardTar REAL NOT NULL DEFAULT 0,
  blockRewardTar REAL NOT NULL DEFAULT 0,
  rewardTar REAL NOT NULL DEFAULT 0,
  burnTar REAL NOT NULL DEFAULT 0,
  treasuryTar REAL NOT NULL DEFAULT 0,
  royaltyTar REAL NOT NULL DEFAULT 0,
  cumulativeTotal REAL NOT NULL DEFAULT 0,
  epoch INTEGER NOT NULL DEFAULT 0,
  omega REAL DEFAULT 0,
  share REAL DEFAULT 0,
  adapterId TEXT,
  actionId TEXT,
  timestamp INTEGER,
  prevSignature TEXT,
  signature TEXT,
  signatureAlg TEXT DEFAULT 'ed25519',
  createdAt TEXT,
  batchedFrom TEXT
);
/* Накопление коротких работ. Ключ включает tier и adapterId, а не только
 * адрес воркера: CWU = tokens × κ_tier × γ, поэтому сливать в один чек
 * работы разных тиров нельзя — 45 токенов nano и 5 токенов expert дают
 * не 50 эквивалентных токенов, а разные деньги. Смешение занизило бы
 * или завысило выплату в κ раз. */
CREATE TABLE IF NOT EXISTS pending_work (
  workerAddress TEXT NOT NULL,
  tier TEXT NOT NULL,
  adapterId TEXT NOT NULL DEFAULT '',
  tokens REAL NOT NULL DEFAULT 0,
  actions TEXT NOT NULL DEFAULT '[]',
  updatedAt INTEGER NOT NULL,
  PRIMARY KEY (workerAddress, tier, adapterId)
);
CREATE TABLE IF NOT EXISTS epoch_state (
  epoch INTEGER PRIMARY KEY,
  emissionTar REAL NOT NULL DEFAULT 0,
  releasedTar REAL NOT NULL DEFAULT 0,
  distributedTar REAL NOT NULL DEFAULT 0,
  denominator REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS onchain_settlements (
  id TEXT PRIMARY KEY,
  workerAddress TEXT NOT NULL,
  receiptSeq INTEGER NOT NULL,
  amountTar REAL NOT NULL,
  txHash TEXT NOT NULL,
  status TEXT NOT NULL,
  createdAt TEXT,
  simulated INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS balances (
  address TEXT PRIMARY KEY,
  balanceTar REAL NOT NULL DEFAULT 0,
  stakedTar REAL NOT NULL DEFAULT 0,
  reservedTar REAL NOT NULL DEFAULT 0,
  updatedAt TEXT
);
/* Состояние казны и оракула курса. Одна строка (id = 1): значения
 * дописываются, а не плодятся. reserveUsdc и оракул — задел под оплату
 * в фиате [SPEC Phase 2.5]; текущая экономика их не использует. */
CREATE TABLE IF NOT EXISTS treasury_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  reserveUsdc REAL NOT NULL DEFAULT 0,
  lastOracleRate REAL,
  lastOracleUpdate INTEGER,
  updatedAt TEXT
);
CREATE TABLE IF NOT EXISTS ledger_txs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  txHash TEXT UNIQUE,
  actionId TEXT,
  kind TEXT,
  fromAddress TEXT,
  toAddress TEXT,
  amountTar REAL,
  createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS inferenceLogs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workerAddress TEXT,
  tokensGenerated INTEGER,
  adapterId TEXT,
  source TEXT,
  emulated INTEGER,
  resultJson TEXT,
  createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
/* Очередь задач для настоящих воркеров (домашний ПК владельца).
 * Статусы: pending -> claimed -> done | failed | expired.
 * Задача живёт WORKER_TASK_TTL_MS; иначе /inference висел бы вечно
 * в ожидании воркера, которого нет. */
/* Промпт НЕ хранится открытым текстом: в очереди лежит только
 * encryptedPayload, ключ живёт в памяти процесса (taskKeys) и умирает
 * вместе с задачей. Колонки prompt здесь нет намеренно — иначе её
 * когда-нибудь снова начнут заполнять. */
CREATE TABLE IF NOT EXISTS worker_tasks (
  taskId TEXT PRIMARY KEY,
  encryptedPayload TEXT,
  model TEXT,
  tier TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  workerAddress TEXT,
  response TEXT,
  tokensGenerated INTEGER,
  usageJson TEXT,
  claimedAt INTEGER,
  finishedAt INTEGER,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  intendedWorker TEXT
);
CREATE INDEX IF NOT EXISTS idx_worker_tasks_status ON worker_tasks (status, createdAt);
/* Присутствие воркера — отдельно от задач.
 * Без этой таблицы режим worker не мог включиться в принципе: активность
 * определялась по claimedAt, то есть по факту ВЫДАЧИ задачи, а задача
 * создавалась только если воркер уже считался активным. Замкнутый круг.
 * Теперь воркер жив, пока опрашивает /worker/poll. */
CREATE TABLE IF NOT EXISTS worker_presence (
  workerAddress TEXT PRIMARY KEY,
  model TEXT,
  lastSeenAt INTEGER NOT NULL,
  polls INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_worker_presence_seen ON worker_presence (lastSeenAt);
/* Привязка ed25519-ключа к адресу воркера для входящего WS (TOFU).
 * Без этой таблицы handshake доказывал бы только «кто-то знает какой-то
 * ключ»: второй человек с тем же адресом подключился бы «за» первого и
 * получал его задачи. Здесь первый успешный handshake фиксирует ключ, и
 * смена ключа для того же адреса отвергается (ADDRESS_KEY_MISMATCH).
 * Это именно TOFU, а не вывод адреса из ключа: у старых воркеров адрес —
 * randomBytes(20), пары у него не было никогда. */
CREATE TABLE IF NOT EXISTS ws_worker_auth (
  workerAddress TEXT PRIMARY KEY,
  pubkeyHex TEXT NOT NULL,
  firstSeenAt INTEGER NOT NULL,
  lastSeenAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_receipts_worker ON work_receipts (workerAddress, seq);
CREATE INDEX IF NOT EXISTS idx_receipts_epoch ON work_receipts (epoch);
/* Заявки на аттестацию железа. Таблица есть, потому что заявку надо ГДЕ-ТО
 * хранить: эндпоинт, который принимает доказательство и тут же его забывает,
 * неотличим от эндпоинта, который ничего не проверяет.
 *
 * status намеренно не имеет значения 'approved': аппаратной аттестации нет,
 * и одобрять нечем. Строка живёт в 'pending' как честная запись «заявка есть,
 * решение не принято». Появление 'approved' стало бы признаком того, что
 * кто-то выдал expert без проверки. */
CREATE TABLE IF NOT EXISTS node_attestations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workerAddress TEXT NOT NULL,
  requestedTier TEXT NOT NULL,
  method TEXT NOT NULL,
  evidenceJson TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attest_address ON node_attestations (workerAddress, createdAt);
`);

// ===== Migrations (идемпотентно) =====
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
ensureColumn('wallets', 'publicKeyPem', 'publicKeyPem TEXT');
ensureColumn('wallets', 'privateKeyPem', 'privateKeyPem TEXT');
ensureColumn('inferenceLogs', 'source', 'source TEXT');
ensureColumn('inferenceLogs', 'emulated', 'emulated INTEGER DEFAULT 0');
ensureColumn('ledger_txs', 'actionId', 'actionId TEXT');
/* Чем ответил воркер: настоящей моделью или своим шаблоном. Без этой колонки
 * /inference не может отличить model_unavailable от честного live-ответа и
 * выдаёт шаблон воркера за работу модели. */
ensureColumn('worker_tasks', 'source', 'source TEXT');
/* Адрес воркера, которому задача НАЗНАЧЕНА.
 *
 * Без этой колонки задача не привязана ни к кому: /worker/poll отдавал любую
 * pending-строку первому спросившему — вместе с ключом расшифровки. Проверено
 * на копии БД: чужой адрес забрал задачу и прочитал промпт целиком, а честный
 * воркер после этого получил пустую очередь.
 *
 * NULL — задача осиротела (воркер потерян, requeue) или создана до миграции.
 * Такую может взять любой: иначе она просто истечёт, а клиент получит таймаут
 * при живых воркерах. */
ensureColumn('worker_tasks', 'intendedWorker', 'intendedWorker TEXT');
/* Список моделей, реально установленных на ПК воркера.
 *
 * Хранится JSON-строкой, а не отдельной таблицей: это снимок последнего
 * пульса, а не история. Отдельная таблица дала бы мусор из прошлых запусков,
 * который пришлось бы чистить по TTL, — а нужен ровно один ответ на вопрос
 * «что сейчас есть на этом ПК».
 *
 * `installed_models` может быть NULL (старый воркер списка не прислал).
 * NULL и `[]` — разные вещи: NULL значит «воркер не умеет сообщать»,
 * `[]` — «прислал, и там пусто». Без этого различия PWA советовала бы
 * «запустите Ollama» воркерам, которые её и не спрашивали. */
ensureColumn('worker_presence', 'installed_models', 'installed_models TEXT');
ensureColumn('worker_presence', 'ollama_online', 'ollama_online INTEGER');
/* Облачный бэкенд воркера: 'groq' | 'openrouter' | '' — нет.
 *
 * Без этого поля сервер видел воркер с ключом и без Ollama как «модели нет»:
 * отчёт о присутствии говорил только про Ollama, а воркер в это время отвечал
 * живой моделью из облака. NULL — старая версия воркера про облако не
 * сообщает; '' — сообщает, что облака нет. Это разные ответы на вопрос
 * «почему fallback», поэтому и хранятся раздельно. */
ensureColumn('worker_presence', 'cloud_backend', 'cloud_backend TEXT');
ensureColumn('worker_presence', 'max_concurrent', 'max_concurrent INTEGER');

/* NULL и `[]` обязаны остаться разными снаружи: NULL — воркер не присылал
 * список, `[]` — прислал пустой. Битый JSON в базе читается как NULL:
 * повреждённое значение не должно выдавать себя за «моделей нет». */

/* max_concurrent: число моделей, которые воркер может загрузить параллельно
 * (предел OLLAMA_MAX_LOADED_MODELS). NULL — воркер не сообщает о лимите,
 * 0 — лимит не установлен (отключено), N > 0 — лимит установлен.
 * Без этого поля поведение выборки воркера под задачу не определено: PWA
 * не сможет понять, включён ли лимит параллельной загрузки. */
function parseInstalledModels(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter(m => typeof m === 'string') : null;
  } catch (_e) { return null; }
}
/* Причина заглушки, если воркер её назвал (OLLAMA_NOT_RUNNING и т.п.).
 * Без этой колонки код терялся на /worker/submit, и PWA показывал
 * «модель не загружена» вместо «запустите Ollama». */
ensureColumn('worker_tasks', 'error', 'error TEXT');
/* Сколько раз задача возвращалась в очередь после потери воркера.
 *
 * Колонка, а не вычисление по claimedAt: при перезапуске сервера и
 * повторных claim'ах история теряется, а счётчик должен пережить всё.
 * Именно он не даёт бесконечно пересылать одну задачу, если какой-то узел
 * берёт её и молча умирает каждую попытку. */
ensureColumn('worker_tasks', 'requeues', 'requeues INTEGER DEFAULT 0');
/* Дословный текст ошибки от Ollama («llama-server binary not found»),
 * а не только её код. Код говорит, ЧТО сломалось, текст — ЧЕМ это лечить.
 * Одно поле кода на живом ПК оказалось достаточно, чтобы человек пошёл
 * искать причину руками, хотя она была в теле ответа Ollama. */
ensureColumn('worker_tasks', 'errorDetail', 'errorDetail TEXT');
/* Потолок генерации, который сервер назвал воркеру ВМЕСТЕ с задачей.
 *
 * Хранится отдельной колонкой, потому что до 2.19.2 его знал только воркер:
 * maxTokens ехал внутри зашифрованного тела задачи, а строка `worker_tasks`
 * его не помнила. На приёме результата сверить было не с чем, и воркер мог
 * объявить любое число `usage.completion_tokens` — от него напрямую
 * считается награда. Потолок, который некому проверить, — не потолок. */
ensureColumn('worker_tasks', 'maxTokens', 'maxTokens INTEGER');

/* ===== Целостность промпта (2.23.3) =====
 *
 * ЗАЧЕМ ЗДЕСЬ ХЕШ, ЕСЛИ ТЕЛО ЗАДАЧИ УЖЕ ЗАШИФРОВАНО. Шифрование защищает
 * перехват по дороге, но не отвечает на вопрос «на каком тексте воркер
 * реально считал». Сохраняем sha256 промпта, который сервер отправил, и
 * сверяем с тем, что воркер вернул вместе с результатом. Это ловит подмену
 * или порчу промпта между записью задачи и исполнением.
 *
 * ЧЕГО ЭТО НЕ ЛОВИТ (и не должно выдаваться за это): воркер может посчитать
 * правильный промпт и прислать выдуманный ответ, либо просто соврать про
 * хеш. Подпись результата покрывает задачу, токены и хеш ОТВЕТА; хеш
 * промпта в неё не входит, поэтому это проверка целостности, а не
 * аттестация вычисления. Полноценная верификация — Фаза 3.
 *
 * NULL в promptHash — задача из очереди, созданная до 2.23.3: сверять
 * нечего, и такая работа получает promptHashVerified = NULL (не «прошла»
 * и не «провалила»). */
ensureColumn('worker_tasks', 'promptHash', 'promptHash TEXT');
ensureColumn('worker_tasks', 'promptHashVerified', 'promptHashVerified INTEGER');
/* Чем задача реально ушла воркеру (2.29.27, Этап 10 п. 5).
 *
 * ПОЧЕМУ КОЛОНКА, А НЕ ВЫВОД ПО ХОДУ. Транспортов три (`ws`, `p2p`, `poll`),
 * и до этой правки ни один из них не оставлял следа в строке задачи. Отчёт
 * «работает по WebRTC» или «доставлено каналом» держался бы на логе, которого
 * у отчёта нет. Теперь транспорт — факт в БД, и он переживает перезапуск.
 *
 * ПОЧЕМУ NULL — ЧЕСТНОЕ ЗНАЧЕНИЕ. Старые строки его не имеют, и подставлять
 * туда `http` значило бы утверждать, как шла доставка, которую никто не
 * записывал. */
ensureColumn('worker_tasks', 'dispatchedVia', 'dispatchedVia TEXT');
/* Задача подписана клиентом ПОД конкретного воркера (2.29.30).
 *
 * Зачем отдельный флаг, если есть `intendedWorker`. Он говорит «кому
 * предназначена», а этот — «можно ли переназначить». Разница видна ровно
 * в одном сценарии и стоит денег: клиент подписал строку
 * `addr:worker:tier:hash:nonce:ts`, и подпись верна только для ЭТОГО
 * адреса. Если воркер отвалился и задача молча уехала другому, сервер
 * сверит подпись с новым адресом и получит 400 — но уже после того, как
 * человек прождал таймаут. Хуже того, до этой правки `onWorkerLost`
 * обнулял `intendedWorker`, и подпись заведомо не совпадала бы.
 *
 * Поэтому такие задачи НЕ возвращаются в общий пул: они падают сразу и с
 * причиной `SIGNED_WORKER_LOST`, а клиент подписывает заново под живого
 * воркера. Молчаливая подмена адресата запрещена — это и есть пункт
 * «честно показать ошибку, а не подсунуть воркеру Б». */
ensureColumn('worker_tasks', 'signedBound', 'signedBound INTEGER DEFAULT 0');

/* ===== P1.1b: вызовы инструментов от модели =====
 *
 * ЗАЧЕМ ОТДЕЛЬНАЯ КОЛОНКА, А НЕ ПОЛЕ В ОТВЕТЕ. Вызовы нужны ДВУМ
 * читателям и в разное время: сервер читает их сразу при выдаче задачи
 * в цикл агента, а `verify.sh`/аудит — потом, когда ключа сессии уже
 * нет в памяти. Положить их в `response` значило бы смешать текст
 * ответа с протоколом вызова: ответ шифруется, а вызовы — служебные
 * метаданные, из которых промпта не восстановить.
 *
 * NULL — задача старше механизма или модель не просила инструментов.
 * Пустой массив и NULL различаются намеренно: NULL значит «не было
 * канала», `[]` — «канал был, вызовов не было». */
ensureColumn('worker_tasks', 'toolCallsJson', 'toolCallsJson TEXT');

/* ===== Миграция: source при эмуляции (2.26.7) =====
 *
 * До 2.26.7 при фолбэке менялся только `emulated`, а `source` оставался
 * 'live_llm'. Итог: 80 строк «живой LLM» при 43 настоящих — любая сводка
 * GROUP BY source завышала живую генерацию на 86%.
 *
 * Меняется ТОЛЬКО source: `emulated` и так верен (37 = 37), и переписывать
 * его значило бы «исправить» правильное поле. Идемпотентно — повтор находит 0. */
/* ===== Миграция: TEE-флаг без аттестации (2.26.7) =====
 *
 * Правка приёма закрыла ЗАПИСЬ ложного флага, но не пересчитала уже лежащие
 * строки: на проде после деплоя оставались 53 узла с isTeeAttested=1 при
 * ОДНОЙ аттестации в статусе pending. pickWorker для tier='expert' выбирает
 * пул именно по этому флагу, поэтому старая ложь продолжала давать привилегию.
 *
 * Снимаем флаг у всех, у кого НЕТ одобренной аттестации. Это не «обнулить
 * всё»: узел с approved-строкой флаг сохраняет. Идемпотентно. */
(function migrateTeeFlagToAttestations() {
  const cleared = db.prepare(
    `UPDATE nodes SET isTeeAttested = 0
      WHERE isTeeAttested = 1
        AND address NOT IN (SELECT workerAddress FROM node_attestations WHERE status = 'approved')`,
  ).run();
  if (cleared.changes > 0) {
    console.log(`🩹 nodes: ${cleared.changes} узлов снят isTeeAttested — одобренной аттестации нет`);
  }
})();

(function migrateSourceOnEmulation() {
  const fixed = db.prepare(
    `UPDATE inferenceLogs SET source = 'deterministic_fallback'
      WHERE source = 'live_llm' AND emulated = 1`,
  ).run();
  if (fixed.changes > 0) {
    console.log(`🩹 inferenceLogs: ${fixed.changes} строк live_llm с emulated=1 → deterministic_fallback`);
  }
})();

/* ===== Миграция: burn-строки без fromAddress =====
 *
 * recordBurn до этой правки писал адрес плательщика (или воркера) в
 * fromAddress строки `burn`, хотя деньги с него второй раз не уходили:
 * комиссия уже списана строкой `spend`. Из-за этого любой расчёт движения
 * средств по адресу как SUM(toAddress) − SUM(fromAddress) завышал расход
 * ровно на сумму сжигания — на живой записи 4f6270d5-23db-4e19-98f3-
 * af7dbf7223f2 расчётный баланс был 0.009689 против фактических 0.009889.
 *
 * Тут зачищаются уже записанные строки: fromAddress = NULL. Только это
 * поле и меняется — balances по адресу сжигания и сами суммы остаются, иначе
 * мы бы переписали историю движения денег вместо исправления атрибуции.
 *
 * Идемпотентно по условию: повторный запуск находит 0 строк. */
(function migrateBurnAttribution() {
  const fixed = db.prepare(
    `UPDATE ledger_txs SET fromAddress = NULL
      WHERE kind = 'burn' AND fromAddress IS NOT NULL`,
  ).run();
  if (fixed.changes > 0) {
    console.log(`🔥 ledger_txs: ${fixed.changes} burn-строк без двойного списания (fromAddress → NULL)`);
  }
})();

/* ===== Миграция: cashback-строки без ложного списания с казны =====
 *
 * Тот же дефект атрибуции, что у burn, только в другой строке. `credit`
 * возвращал кэшбэк плательщику, но в `fromAddress` писал TREASURY_ADDRESS —
 * как будто казна эти деньги отдала со своего баланса. Фактически кэшбэк
 * начисляется из уже списанной с плательщика комиссии, и баланс казны не
 * уменьшается ни на копейку.
 *
 * Поймано 29.10 на проде: treasuryAudit.holds был false с delta 0.0006 —
 * ровно сумма шести tier6-кэшбэков, которые «списались с казны» только на
 * бумаге. Начислено 0.186313 + казна-как-воркер 0.006762 = 0.193075, что
 * точно совпадало с фактическим балансом — лишний член был один.
 *
 * Меняем только fromAddress: суммы, balances и toAddress не переписаны. */
(function migrateCashbackAttribution() {
  const fixed = db.prepare(
    `UPDATE ledger_txs SET fromAddress = NULL
      WHERE kind = 'cashback' AND fromAddress IS NOT NULL`,
  ).run();
  if (fixed.changes > 0) {
    console.log(`💸 ledger_txs: ${fixed.changes} cashback-строк без ложного списания с казны (fromAddress → NULL)`);
  }
})();

/* ===== Device Pairing: привязка ПК к аккаунту TarNet ID =====
 *
 * ЗАЧЕМ ОТДЕЛЬНАЯ ТАБЛИЦА, А НЕ tar_id.device_id. Колонка `device_id` уже
 * занята и содержит идентификатор, выведенный из мастер-энтропии. Туда
 * нельзя положить адрес кошелька ПК: два разных смысла в одной колонке
 * сломали бы проверку «это точно моё устройство». Здесь связь — отдельная
 * сущность с датой, и её видно в одном месте.
 *
 * АУТЕНТИФИКАЦИЯ (закрыто 28.10): привязка требует Ed25519-подписи владельца
 * над канонической строкой `<scope>:<owner>:<device>:<nonce>`. Публичный ключ
 * берётся из `wallets` по адресу владельца, nonce одноразовый (таблица
 * `device_link_nonces`, TTL 10 минут). Поэтому «знаю адрес» больше не значит
 * «могу привязать»: без приватного ключа подпись не собрать, а без подписи
 * запрос отвергается с 403 DEVICE_NOT_OWNED.
 *
 * ЧЕГО ЭТО НЕ ДОКАЗЫВАЕТ: владение самим устройством. Владелец доказывает,
 * что он владелец аккаунта, и заявляет устройство. Проверить, что ПК его,
 * нельзя — у ПК свой кошелёк, и его ключа у аккаунта нет. Это ограничение
 * модели, а не недоделка, и молчать о нём было бы хуже.
 */
db.exec(`
CREATE TABLE IF NOT EXISTS device_links (
  ownerAddress  TEXT NOT NULL,
  deviceAddress TEXT NOT NULL,
  createdAt     TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (ownerAddress, deviceAddress)
);
CREATE INDEX IF NOT EXISTS idx_device_links_device ON device_links (deviceAddress);

/* Одноразовые nonce для подписи привязки. Отдельная таблица, а не колонка в
 * device_links: nonce живёт минуты и к самой привязке не относится; держать
 * его в строке привязки значило бы переписывать её на каждый повтор. */
CREATE TABLE IF NOT EXISTS device_link_nonces (
  nonce         TEXT PRIMARY KEY,
  scope         TEXT NOT NULL,
  ownerAddress  TEXT NOT NULL,
  usedAt        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_link_nonces_usedAt ON device_link_nonces (usedAt);

/* Одноразовые nonce для подписи /inference (2.29.30, защита от replay).
 *
 * ПОЧЕМУ ОТДЕЛЬНАЯ ТАБЛИЦА, А НЕ КОЛОНКА. nonce живёт минуты и к самому
 * вызову не относится: держать его в inferenceLogs значило бы писать строку
 * ради поля, которое к моменту чтения уже просрочено.
 *
 * ПОЧЕМУ PRIMARY KEY, А НЕ ПРОВЕРКА «есть ли строка». Проверка «сначала
 * SELECT, потом INSERT» оставляет окно между двумя параллельными запросами:
 * оба видят пусто и оба проходят. PRIMARY KEY делает погашение атомарным —
 * второй INSERT падает на constraint, и это единственный способ не пропустить
 * повтор, когда один и тот же подписанный запрос пришёл дважды одновременно. */
CREATE TABLE IF NOT EXISTS inference_nonces (
  nonce   TEXT PRIMARY KEY,
  usedAt  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inference_nonces_usedAt ON inference_nonces (usedAt);

/* Короткие коды привязки (2.18.0). Зачем отдельная таблица, если уже есть
 * подпись владельца: подпись требует знать адрес ПК, а человек, глядя на
 * окно воркера, видит адрес и всё равно ошибается в одном символе из 40.
 * Код из шести цифр переносит «что привязать» из головы человека в машину.
 *
 * Почему код НЕ заменяет подпись, а дополняет её. Код — это МАНДАТ
 * владельца: он выпускается только по Ed25519-подписи владельца (scope
 * 'link-code') и живёт 5 минут. Привязку закрывает ПОДПИСЬ ПК своим ключом
 * (ws_worker_auth): перехвативший код не может привязать свой компьютер к
 * чужому аккаунту, потому что не подпишет от имени того ПК, а подписать
 * от имени своего — значит привязать свой ПК, то есть потратить код. Система
 * без второй подписи превратила бы шесть цифр в единственный секрет, а
 * 10^6 вариантов перебираются.
 *
 * attempts — счётчик промахов по ЖИВОМУ коду. Гасить его обязательно: без
 * него перебор кода упирался бы только в rate-limit по IP, а тот обходится
 * сменой адреса. После LINK_CODE_MAX_ATTEMPTS код уничтожается, и владелец
 * выпускает новый. */
CREATE TABLE IF NOT EXISTS device_link_codes (
  code          TEXT PRIMARY KEY,
  ownerAddress  TEXT NOT NULL,
  createdAt     INTEGER NOT NULL,
  expiresAt     INTEGER NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  consumedAt    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_device_link_codes_owner ON device_link_codes (ownerAddress);

/* Челленджи привязки по JCS-подписи (2.19.0).
 *
 * Зачем рядом с кодами, а не вместо них. Код из шести цифр — это 10^6
 * вариантов и мандат, который человек ПЕРЕНОСИТ глазами; он остаётся для
 * случая «стою у чужого ПК». Челлендж решает другую задачу: браузер и ПК
 * обмениваются одноразовым nonce, который подписывается ключом ПК вместе с
 * адресами обеих сторон. Перебрать тут нечего — подпись либо сходится с
 * ключом ПК, либо нет, а nonce живёт 5 минут и гасится атомарно.
 *
 * ПОЧЕМУ nonce И challengeId РАЗНЫЕ. challengeId — это имя строки, по нему
 * ищут; nonce — это то, что попадает в подпись. Если бы в подпись шёл
 * challengeId, то подсмотренный идентификатор давал бы право на подпись,
 * а с nonce нужно ещё и видеть сам челлендж.
 *
 * consumedAt — атомарное гашение. Повторная отправка той же подписи — это
 * replay: подпись верна, но мандат уже исполнен. Отказ 409, а не 403:
 * ключ правильный, а запрос уже был.
 *
 * ownerAddress — кому привязываем (браузер), deviceAddress — кто
 * подписывает (ПК). Обе стороны в строке челленджа, потому что подпись
 * ПК подтверждает ИМЕННО пару, а не «какой-нибудь владелец». */
CREATE TABLE IF NOT EXISTS device_link_challenges (
  challengeId   TEXT PRIMARY KEY,
  nonce         TEXT NOT NULL,
  ownerAddress  TEXT NOT NULL,
  deviceAddress TEXT,
  createdAt     INTEGER NOT NULL,
  expiresAt     INTEGER NOT NULL,
  consumedAt    INTEGER,
  attempts      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_device_link_challenges_owner ON device_link_challenges (ownerAddress);
CREATE INDEX IF NOT EXISTS idx_device_link_challenges_exp ON device_link_challenges (expiresAt);

/* Клейм старого баланса. PK по старому адресу — это и есть защита от
 * повторного клейма: второй INSERT упадёт на PRIMARY KEY, а не перенесёт
 * остаток дважды. Храним ещё и сумму: если перенос когда-нибудь придётся
 * разбирать, в строке видно, сколько было и куда ушло. */
CREATE TABLE IF NOT EXISTS balance_migrations (
  oldAddress  TEXT PRIMARY KEY,
  newAddress  TEXT NOT NULL,
  amountTar   REAL NOT NULL,
  txHash      TEXT,
  claimedAt   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_balance_migrations_new ON balance_migrations (newAddress);
`);

/* ===== Tier 6: журнал вызовов внешних провайдеров =====
 * ПОЧЕМУ ОТДЕЛЬНАЯ ТАБЛИЦА, А НЕ work_receipts: у внешнего API нет
 * локального воркера, и синтетический адрес раздул бы COUNT(DISTINCT
 * workerAddress) в /summary — то есть сломал бы ровно ту метрику, по
 * которой принимается тест ПК (workers > 77). Кроме того /health
 * conservation суммирует work_receipts; подмешать туда чужую строку
 * значило бы изменить смысл уже опубликованных 704 чеков.
 *
 * Схема зеркалит поля леджера, чтобы инвариант считался одной формулой
 * для обеих таблиц. */
db.exec(`CREATE TABLE IF NOT EXISTS tier6_calls (
  id TEXT PRIMARY KEY,
  clientAddress TEXT,
  provider TEXT NOT NULL,
  modelId TEXT,
  tokensUsed INTEGER NOT NULL DEFAULT 0,
  feeGrossTar REAL NOT NULL DEFAULT 0,
  blockRewardTar REAL NOT NULL DEFAULT 0,
  cashbackTar REAL NOT NULL DEFAULT 0,
  burnTar REAL NOT NULL DEFAULT 0,
  treasuryTar REAL NOT NULL DEFAULT 0,
  fundedBy TEXT NOT NULL DEFAULT 'client',
  trainingAllowed INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT
)`);

/* ===== Tier 6: защита от double-spend и резерв с TTL =====
 * `tier6_receipts` — журнал погашенных чеков. PK на receiptId, а не
 * UNIQUE-индекс: повторная вставка обязана падать, а не тихо игнорироваться.
 *
 * ОТСТУПЛЕНИЕ ОТ СПЕКИ GEMINI: там `userId … REFERENCES tar_id(userId)`.
 * В этом коде у `tar_id` первичный ключ — `address`, колонки `userId` нет
 * вовсе. Ссылка на несуществующую колонку не создалась бы ни на одной
 * базе, поэтому здесь `clientAddress`, а FK не ставим: чек может прийти
 * от кошелька, который ещё не зарегистрировал TarNet ID, и отшивать его
 * из-за отсутствия строки в реестре — значит терять уже оплаченный вызов. */
db.exec(`CREATE TABLE IF NOT EXISTS tier6_receipts (
  receiptId TEXT PRIMARY KEY,
  clientAddress TEXT NOT NULL,
  usedAt TEXT NOT NULL
)`);
/* `callerAddress` (2.12.5) — кто ВЫЗВАЛ, отдельно от того, кто заплатил.
 * Разделение обязательно: при оплате с кошелька владельца `clientAddress`
 * хранит плательщика, и повторная отправка того же clientRequestId с
 * устройства сравнивалась бы с чужим адресом — клиент получал бы 403
 * RECEIPT_FOREIGN вместо честного 400 «чек уже погашен». У строк до 2.12.5
 * колонка NULL: там вызвавший и плательщик совпадали. */
ensureColumn('tier6_receipts', 'callerAddress', 'callerAddress TEXT');

/* Журнал резервов: деньги, уже обещанные под вызов, но ещё не списанные.
 * `balances.reservedTar` показывает СУММУ, а тут лежит срок жизни каждой
 * брони — без него TTL нечем проверить. */
db.exec(`CREATE TABLE IF NOT EXISTS tier6_reserves (
  receiptId TEXT PRIMARY KEY,
  clientAddress TEXT NOT NULL,
  amountTar REAL NOT NULL CHECK (amountTar >= 0),
  state TEXT NOT NULL DEFAULT 'held' CHECK (state IN ('held','settled','released')),
  createdAt TEXT NOT NULL,
  expiresAt INTEGER NOT NULL
)`);

/* ===== Faucet: журнал разовых выдач =====
 * Ключ — сам адрес: ONCE_PER_ADDRESS требует, чтобы повторная попытка
 * упиралась в PK, а не проходила проверку «а не выдавали ли раньше?»
 * отдельным SELECT: две одновременные заявки прошли бы обе.
 * amountTar хранится, а не берётся из конфига при чтении: сумма может
 * измениться, а аудит должен видеть, сколько реально выдали тогда.
 *
 * `ipHash` (с 2.12.3) — потолок выдач с одного IP. PK на address сам
 * по себе обходится генерацией кошельков, так что одного адреса мало.
 * NULL у старых строк: у выдач до 2.12.3 IP никто не сохранял, и
 * приписать его задним числом нечем. Такие строки в лимит не идут —
 * это честнее, чем угадывать. */
db.exec(`CREATE TABLE IF NOT EXISTS faucet_claims (
  address TEXT PRIMARY KEY,
  amountTar REAL NOT NULL CHECK (amountTar > 0),
  claimedAt TEXT NOT NULL,
  ipHash TEXT
)`);

/* Миграция для баз, созданных до 2.12.3: колонки ipHash там нет.
 * ALTER TABLE ADD COLUMN — не пересборка: данные выдачи сохраняются,
 * а старые строки просто получают NULL. */
{
  const cols = db.prepare('PRAGMA table_info(faucet_claims)').all().map(c => c.name);
  if (cols.length && !cols.includes('ipHash')) {
    db.exec('ALTER TABLE faucet_claims ADD COLUMN ipHash TEXT');
  }
}
db.exec('CREATE INDEX IF NOT EXISTS idx_faucet_ip ON faucet_claims (ipHash)');

/* ===== Фаза 2.5: «Ключ как воркер» — ТОЛЬКО СХЕМА =====
 * Логики нет намеренно: ни selectPoolKey, ни decryptKey, ни
 * routeAndExecuteTier6. Таблицы созданы, чтобы форма данных была
 * зафиксирована до кода и чтобы следующий шаг не переделывал миграцию.
 *
 * ЗАЧЕМ: чужие ключи провайдеров как ресурс сети. Владелец ключа отдаёт
 * его в общий пул и получает долю с вызовов. Ключ при этом остаётся
 * зашифрованным на диске — в открытом виде он не лежит никогда.
 *
 * ТРИ ОТСТУПЛЕНИЯ ОТ СПЕКИ GEMINI, каждое вынужденное:
 *
 * 1. `userId` → `userAddress`. У `tar_id` первичный ключ — `address`,
 *    колонки `userId` нет ни в одной таблице. Ссылка на несуществующую
 *    колонку не создалась бы ни на одной базе. FK не ставим по той же
 *    причине, что и в tier6_receipts: ключ может принадлежать кошельку,
 *    который ещё не зарегистрировал TarNet ID, и терять его из-за
 *    отсутствия строки в реестре бессмысленно.
 *
 * 2. Добавлен `authTag`. AES-256-GCM без тега аутентификации не
 *    расшифровывается вообще: `encryptedKey` + `iv` дают шифротекст,
 *    который невозможно проверить, а `cipher.final()` без тега падает.
 *    Спека из трёх колонок (`encryptedKey`, `iv` и всё) неспособна
 *    вернуть ключ обратно — схема была бы мёртвой с первого дня.
 *
 * 3. `key_limits.resetAt` разбит на два. В спеке одно поле на два разных
 *    окна (суточное в USD и часовое в запросах). Один `resetAt` не может
 *    одновременно сбрасывать и то, и другое: при сбросе часового окна
 *    обнулялся бы и суточный счётчик, и `maxPerDayUsd` переставал бы
 *    что-либо ограничивать. Два поля — `hourResetAt`, `dayResetAt`. */
db.exec(`CREATE TABLE IF NOT EXISTS user_keys (
  keyId TEXT PRIMARY KEY,
  userAddress TEXT NOT NULL,
  provider TEXT NOT NULL,
  encryptedKey TEXT NOT NULL,
  iv TEXT NOT NULL,
  authTag TEXT,
  isAvailableForNetwork INTEGER NOT NULL DEFAULT 0 CHECK (isAvailableForNetwork IN (0,1)),
  createdAt TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_user_keys_owner ON user_keys (userAddress)');
db.exec('CREATE INDEX IF NOT EXISTS idx_user_keys_pool ON user_keys (isAvailableForNetwork, provider)');

db.exec(`CREATE TABLE IF NOT EXISTS key_limits (
  keyId TEXT PRIMARY KEY,
  maxPerDayUsd REAL NOT NULL DEFAULT 0 CHECK (maxPerDayUsd >= 0),
  maxRequestsPerHour INTEGER NOT NULL DEFAULT 0 CHECK (maxRequestsPerHour >= 0),
  spentTodayUsd REAL NOT NULL DEFAULT 0 CHECK (spentTodayUsd >= 0),
  requestsThisHour INTEGER NOT NULL DEFAULT 0 CHECK (requestsThisHour >= 0),
  hourResetAt INTEGER,
  dayResetAt INTEGER
)`);

db.exec(`CREATE TABLE IF NOT EXISTS key_usage (
  usageId TEXT PRIMARY KEY,
  keyId TEXT NOT NULL,
  requesterId TEXT,
  modelId TEXT,
  tokensUsed INTEGER NOT NULL DEFAULT 0,
  costUsd REAL NOT NULL DEFAULT 0,
  rewardTar REAL NOT NULL DEFAULT 0,
  "timestamp" TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_key_usage_key ON key_usage (keyId, "timestamp")');
db.exec('CREATE INDEX IF NOT EXISTS idx_key_usage_requester ON key_usage (requesterId)');

/* ===== Миграция очереди воркера на шифрование промптов =====
 * Старая схема лежала с колонкой prompt NOT NULL: переименованием колонки
 * её не убрать, поэтому таблица пересобирается один раз. Сначала из всех
 * строк стирается открытый текст (это работает даже если пересборка
 * почему-то не пройдёт), потом колонка физически исчезает. */
function migrateWorkerTasksEncryption() {
  const cols = db.prepare('PRAGMA table_info(worker_tasks)').all().map(c => c.name);
  if (!cols.length) return;
  const hadPrompt = cols.includes('prompt');
  if (hadPrompt) {
    /* Сначала затираем plaintext: если следующий шаг упадёт, открытых
     * промптов на диске уже не будет. */
    db.exec("UPDATE worker_tasks SET prompt = '' WHERE prompt IS NOT NULL AND prompt <> ''");
  }
  if (!cols.includes('encryptedPayload')) {
    db.exec('ALTER TABLE worker_tasks ADD COLUMN encryptedPayload TEXT');
  }
  if (!hadPrompt) return;
  db.exec(`
    BEGIN;
    CREATE TABLE worker_tasks_rebuilt (
      taskId TEXT PRIMARY KEY,
      encryptedPayload TEXT,
      model TEXT,
      tier TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      workerAddress TEXT,
      response TEXT,
      tokensGenerated INTEGER,
      usageJson TEXT,
      source TEXT,
      claimedAt INTEGER,
      finishedAt INTEGER,
      createdAt INTEGER NOT NULL,
      expiresAt INTEGER NOT NULL
    );
    INSERT INTO worker_tasks_rebuilt
      (taskId, encryptedPayload, model, tier, status, workerAddress, response,
       tokensGenerated, usageJson, source, claimedAt, finishedAt, createdAt, expiresAt)
      SELECT taskId, encryptedPayload, model, tier, status, workerAddress, response,
             tokensGenerated, usageJson, source, claimedAt, finishedAt, createdAt, expiresAt
      FROM worker_tasks;
    DROP TABLE worker_tasks;
    ALTER TABLE worker_tasks_rebuilt RENAME TO worker_tasks;
    CREATE INDEX IF NOT EXISTS idx_worker_tasks_status ON worker_tasks (status, createdAt);
    COMMIT;`);
}
migrateWorkerTasksEncryption();
/* Заблокировано под ожидающие запросы Tier 6 [SPEC Phase 3]: в текущей
 * экономике всегда 0, но колонка обязана существовать до первой записи,
 * иначе резервирование пришлось бы делать миграцией на живой базе. */
ensureColumn('balances', 'reservedTar', 'reservedTar REAL NOT NULL DEFAULT 0');
/* Признак имитации он-чейна. txHash у нас — randomBytes(32), а не транзакция
 * в сети, и статус `confirmed` без этой колонки читается как «подтверждено
 * блокчейном». Значение по умолчанию 1 честно помечает и старые записи: они
 * все созданы тем же локальным генератором хеша. */
ensureColumn('onchain_settlements', 'simulated', 'simulated INTEGER NOT NULL DEFAULT 1');
/* Строка состояния казны должна существовать сразу: /health читает её
 * на каждом запросе, и null вместо нуля выглядел бы как отсутствие данных. */
db.prepare('INSERT OR IGNORE INTO treasury_state (id) VALUES (1)').run();

/* ===== Фаза 2: TarNet ID, оффлайн-чаты, LoRA-дельты =====
 * Всё на IF NOT EXISTS, поэтому отдельная миграция на стенде не нужна:
 * существующая база получает новые таблицы при первом же старте.
 *
 * Адрес TarNet ID считается той же формулой, что у кошельков
 * (0x + sha256(SPKI-DER)[0..40]), поэтому аккаунт живёт в общей таблице
 * balances и /balance/:address работает без правок старого кода. */
db.exec(`
CREATE TABLE IF NOT EXISTS tar_id (
  address TEXT PRIMARY KEY,
  pubkey TEXT NOT NULL,
  device_id TEXT,
  createdAt TEXT NOT NULL,
  lastSeenAt TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tar_id_pubkey ON tar_id (pubkey);

CREATE TABLE IF NOT EXISTS lora_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  adapter_hash TEXT NOT NULL,
  author_address TEXT,
  name TEXT,
  rows INTEGER,
  cols INTEGER,
  nnz INTEGER,
  byte_size INTEGER,
  density REAL,
  payload TEXT,
  gate_approved INTEGER DEFAULT 0,
  gate_reason TEXT,
  createdAt TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lora_hash ON lora_submissions (adapter_hash);

/* Каталог моделей — фундамент Auto-Router (Волна 2) и Tier 6.
 * Пока это ТОЛЬКО справочник: /inference его не читает, маршрутизация
 * по-прежнему идёт через llm-adapter. Таблица описывает, ЧТО существует
 * в сети и на каких условиях, чтобы роутер было к чему прицепить. */
CREATE TABLE IF NOT EXISTS model_registry (
  modelId TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  tier INTEGER NOT NULL CHECK(tier BETWEEN 1 AND 6),
  contextWindow INTEGER NOT NULL,
  costPer1M REAL DEFAULT 0.0,
  reserveRequiredUsd REAL DEFAULT 0.0,
  rpmLimit INTEGER DEFAULT -1,
  rpdLimit INTEGER DEFAULT -1,
  strengths TEXT,
  minRamGb INTEGER DEFAULT 0,
  isFree INTEGER DEFAULT 0,
  isAvailable INTEGER DEFAULT 1,
  license TEXT NOT NULL,
  allowsTraining INTEGER DEFAULT 0,
  tosUrl TEXT,
  lastChecked TEXT DEFAULT CURRENT_TIMESTAMP
);

/* opt-in на использование запросов для дистилляции.
 * По умолчанию ВЫКЛЮЧЕНО: строка появляется только когда пользователь
 * явно поставил галочку. Отсутствие строки трактуется как отказ. */
CREATE TABLE IF NOT EXISTS user_consent (
  userId TEXT PRIMARY KEY,
  is_opt_in INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

/* ===== Волна 7: Knowledge Loop, схема (Фаза 2.5) =====
 *
 * ПОЧЕМУ TEXT, А НЕ VARCHAR(64) ИЗ ДИРЕКТИВЫ: в SQLite длина в VARCHAR не
 * проверяется. Заявленная длина без CHECK — документация, которая не
 * работает. Формат закреплён CHECK'ом ниже там, где он важен.
 *
 * ПОЧЕМУ promptText МОЖЕТ БЫТЬ NULL: при отзыве согласия текст стирается,
 * но rating/response/домен остаются. Строка перестаёт быть обучающим
 * примером (её отфильтрует JOIN по user_consent), но счётчики и история
 * не рассыпаются.
 */
CREATE TABLE IF NOT EXISTS distillation_buffer (
  id TEXT PRIMARY KEY,
  promptHash TEXT NOT NULL,
  promptText TEXT,
  response TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK(rating IN (-1, 1)),
  modelId TEXT NOT NULL,
  domain TEXT NOT NULL DEFAULT 'general',
  userId TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  usedInTraining INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(modelId) REFERENCES model_registry(modelId)
);

/* Индекс под единственный реальный запрос: «неиспользованные пары домена».
 * Порядок колонок совпадает с порядком в WHERE — (domain, usedInTraining). */
CREATE INDEX IF NOT EXISTS idx_distill_domain_unused
  ON distillation_buffer(domain, usedInTraining);


/* Версии LoRA-адаптеров.
 *
 * status: 'pending' — версия зарегистрирована, 'pending_gpu' — ждёт GPU,
 * 'accepted'/'rejected' — решение комитета Benchmark Gate.
 *
 * ПОЧЕМУ CHECK НА status: опечатка 'acepted' иначе тихо создала бы
 * адаптер, который не подходит ни под один фильтр и не виден ни в одном
 * отчёте — он просто перестал бы существовать для системы. */
CREATE TABLE IF NOT EXISTS adapter_versions (
  adapterHash TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  baseModel TEXT NOT NULL,
  evalScore REAL DEFAULT 0.0,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending', 'pending_gpu', 'accepted', 'rejected')),
  signedByCommittee TEXT NOT NULL DEFAULT '[]',
  /* committee — JSON-массив адресов, вытянутых жребием. Нужен, чтобы
   * повторный запуск Benchmark Gate не блокировал стейк второй раз:
   * состав комитета фиксируется в момент жребия, а не пересчитывается. */
  committee TEXT,
  createdAt TEXT DEFAULT CURRENT_TIMESTAMP
);

/* История голосов. Первичный ключ — runId: один валидатор может прислать
 * голос дважды (ретрай), и это не должно считаться двумя голосами в
 * кворуме. Дедупликация по (adapterHash, validatorId) — UNIQUE ниже. */
CREATE TABLE IF NOT EXISTS benchmark_runs (
  runId TEXT PRIMARY KEY,
  adapterHash TEXT NOT NULL,
  validatorId TEXT NOT NULL,
  score REAL NOT NULL,
  timestamp TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(adapterHash) REFERENCES adapter_versions(adapterHash)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_benchmark_one_vote_per_validator
  ON benchmark_runs(adapterHash, validatorId);

/* ===== Agent Foundation (Волна 3) =====
 *
 * Почему TEXT, а не VARCHAR(64) из директивы: в SQLite длина в VARCHAR не
 * проверяется вовсе — колонка примет 1000 символов так же охотно, как 64.
 * Заявленная длина без CHECK — это документация, которая не работает.
 * Поэтому формат agentId закреплён CHECK'ом: ровно 64 символа, только
 * нижний hex. Проверка на "нет символов вне 0-9a-f" заодно отсекает
 * заглавные буквы — иначе один ключ жил бы в двух видах и «тот же агент»
 * находился бы через раз.
 *
 * Почему ссылка на tar_id: агент принадлежит аккаунту TarNet ID, а не сырому
 * адресу. FK не даст создать агента для незарегистрированного владельца —
 * иначе в реестре появятся сироты, которых некому запускать.
 */
CREATE TABLE IF NOT EXISTS agent_registry (
  agentId TEXT PRIMARY KEY
    CHECK (length(agentId) = 64 AND agentId NOT GLOB '*[^0-9a-f]*'),
  userId TEXT NOT NULL REFERENCES tar_id(address),
  role TEXT NOT NULL DEFAULT 'general'
    CHECK (role IN ('coder', 'researcher', 'general')),
  allowedTools TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'revoked')),
  createdAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_registry_user ON agent_registry (userId);

/* Лимиты трат живут отдельной таблицей, а не колонками в реестре: политика
 * меняется чаще, чем личность агента, и её правка не должна переписывать
 * строку реестра (и трогать createdAt).
 *
 * REAL, а не DECIMAL(10,6): DECIMAL в SQLite — это NUMERIC-сродство, то есть
 * те же числа с плавающей точкой. Обещать «6 знаков» типом нельзя; вся
 * денежная модель стенда уже на REAL, и вводить один «правильный» тип в одной
 * таблице — создавать иллюзию точности. Ограничение «не меньше нуля» — CHECK,
 * он хотя бы реально проверяется. */
CREATE TABLE IF NOT EXISTS agent_wallets (
  agentId TEXT PRIMARY KEY REFERENCES agent_registry(agentId) ON DELETE CASCADE,
  maxPerTaskTokens INTEGER NOT NULL DEFAULT 5000 CHECK (maxPerTaskTokens >= 0),
  dailyLimitTokens INTEGER NOT NULL DEFAULT 50000 CHECK (dailyLimitTokens >= 0),
  humanApprovalThresholdTokens INTEGER NOT NULL DEFAULT 2000
    CHECK (humanApprovalThresholdTokens >= 0),
  allowlistTools TEXT,
  updatedAt TEXT NOT NULL
);

/* Каталог инструментов. costPerCallTar = 0 значит «бесплатный вызов»,
 * а не «цена не определена»: calculator честно ничего не стоит. */
CREATE TABLE IF NOT EXISTS tool_registry (
  toolId TEXT PRIMARY KEY CHECK (length(toolId) BETWEEN 1 AND 64),
  name TEXT NOT NULL,
  description TEXT,
  costPerCallTar REAL NOT NULL DEFAULT 0 CHECK (costPerCallTar >= 0),
  schema TEXT,
  isAvailable INTEGER NOT NULL DEFAULT 1 CHECK (isAvailable IN (0, 1)),
  createdAt TEXT NOT NULL
);

/* ===== Волна 4: учёт расхода агента =====
 *
 * ПОЧЕМУ ОТДЕЛЬНАЯ ТАБЛИЦА, А НЕ СУММА ПО ledger_txs:
 *   1. В ledger_txs нет agentId — атрибутировать расход агенту через actionId
 *      нельзя, это клиентский ключ дедупликации, его присылает кто угодно;
 *   2. запись в ledger_txs появляется ТОЛЬКО на выпуске чека, а чек — только
 *      при переходе pending_work через порог (nano ≈ 1000 токенов). Мелкие
 *      вызовы не видны вообще, и подсчёт по леджеру занижал бы расход.
 * Счётчик по дню хранится явно: SELECT по этой таблице дешевле сканирования
 * леджера на каждый /inference, и он не зависит от порогов чека. */
CREATE TABLE IF NOT EXISTS agent_spend (
  agentId TEXT NOT NULL REFERENCES agent_registry(agentId) ON DELETE CASCADE,
  day TEXT NOT NULL,
  spentTokens INTEGER NOT NULL DEFAULT 0 CHECK (spentTokens >= 0),
  spentTar REAL NOT NULL DEFAULT 0 CHECK (spentTar >= 0),
  calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  toolCalls INTEGER NOT NULL DEFAULT 0 CHECK (toolCalls >= 0),
  PRIMARY KEY (agentId, day)
);

/* ===== P1.1b: аудит вызовов инструментов =====
 *
 * ЗАЧЕМ ОТДЕЛЬНАЯ ТАБЛИЦА, А НЕ СЧЁТЧИК В agent_spend. Счётчик отвечает
 * на «сколько», но не на «что именно и с каким исходом». Вопросы, которые
 * задаются на разборе («почему агент не посчитал», «сколько раз отказала
 * политика», «какой инструмент тормозит») требуют построчного следа.
 *
 * ЗАЧЕМ source. 'model' — вызов породила модель; 'policy' — отказ до
 * исполнения. Смешав их в одну кучу, нельзя отличить «модель не умеет»
 * (важный вывод P1.1b) от «модель умеет, но ей запретили настройки».
 *
 * ЧЕГО ЗДЕСЬ НЕТ: текста промпта. Аргументы хранятся — без них нельзя
 * доказать, ЧТО было посчитано, — но текст ответа модели в эту таблицу
 * не попадает. */
CREATE TABLE IF NOT EXISTS agent_tool_calls (
  callId TEXT PRIMARY KEY,
  agentId TEXT NOT NULL,
  actionId TEXT,
  toolId TEXT,
  argsJson TEXT,
  ok INTEGER NOT NULL DEFAULT 0 CHECK (ok IN (0, 1)),
  reason TEXT,
  costTar REAL NOT NULL DEFAULT 0 CHECK (costTar >= 0),
  tookMs INTEGER,
  source TEXT NOT NULL DEFAULT 'model' CHECK (source IN ('model', 'declared', 'policy')),
  createdAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_agent ON agent_tool_calls (agentId, createdAt);
CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_action ON agent_tool_calls (actionId);

/* Резерв под незавершённую задачу.
 * Зачем: между постановкой задачи и выпуском чека проходит время, и без
 * резерва пять параллельных задач по maxTokens прошли бы дневной лимит
 * каждая по отдельности. state='held' — деньги заняты, 'settled' — списаны,
 * 'released' — работа не была выполнена (γ=0), деньги не двигались.
 * UNIQUE (agentId, actionId) — повтор с тем же ключом не резервирует дважды. */
CREATE TABLE IF NOT EXISTS agent_reservations (
  reservationId TEXT PRIMARY KEY,
  agentId TEXT NOT NULL REFERENCES agent_registry(agentId) ON DELETE CASCADE,
  actionId TEXT NOT NULL,
  reservedTokens INTEGER NOT NULL CHECK (reservedTokens >= 0),
  reservedTar REAL NOT NULL CHECK (reservedTar >= 0),
  state TEXT NOT NULL DEFAULT 'held' CHECK (state IN ('held', 'settled', 'released')),
  createdAt TEXT NOT NULL,
  resolvedAt TEXT,
  UNIQUE (agentId, actionId)
);

/* Подтверждение человеком (HITL).
 * payloadHash обязателен: без него можно одобрить дешёвый промпт, а
 * отправить дорогой — сумма привязана к содержимому, а не к намерению.
 * decidedBy — адрес владельца из tar_id, а не agentId: агент не должен
 * одобрять сам себя, иначе HITL — формальность. */
CREATE TABLE IF NOT EXISTS approvals (
  approvalId TEXT PRIMARY KEY,
  agentId TEXT NOT NULL REFERENCES agent_registry(agentId) ON DELETE CASCADE,
  ownerAddress TEXT NOT NULL,
  actionId TEXT NOT NULL,
  payloadHash TEXT NOT NULL,
  requestedTokens INTEGER NOT NULL CHECK (requestedTokens >= 0),
  projectedTar REAL NOT NULL CHECK (projectedTar >= 0),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  createdAt TEXT NOT NULL,
  expiresAt INTEGER NOT NULL,
  decidedAt TEXT,
  decidedBy TEXT
);
`);

/* Сид каталога инструментов.
 * INSERT OR IGNORE по той же причине, что и у моделей: оператор может вручную
 * выключить инструмент (isAvailable=0), и старт сервера не должен возвращать
 * его в строй. Цены — из директивы; проверяются тестом, а не на глаз. */
(function seedToolRegistry() {
  const now = new Date().toISOString();
  const rows = [
    ['web_search', 'Веб-поиск', 'Поиск в интернете, возвращает сниппеты с источниками', 0.0005, null],
    ['python_executor', 'Python', 'Запуск кода на изолированном клиенте воркера', 0.00025, null],
    ['calculator', 'Калькулятор', 'Арифметика без выхода в сеть', 0.0, null],
    /* P1.1a: второй безопасный инструмент. Цена ноль — это чтение своей же
     * базы, а не работа воркера; брать за него деньги значило бы удорожать
     * ответ на вопрос «сколько чеков», который сервер знает бесплатно. */
    ['ledger_query', 'Запрос к леджеру',
      'Read-only чтение /summary, /health, /epoch, /receipt/:id без выхода в сеть', 0.0, null],
  ];
  const stmt = db.prepare(`INSERT OR IGNORE INTO tool_registry
    (toolId, name, description, costPerCallTar, schema, isAvailable, createdAt)
    VALUES (?, ?, ?, ?, ?, 1, ?)`);
  for (const [id, name, desc, cost, sch] of rows) stmt.run(id, name, desc, cost, sch, now);
})();

/* ===== Волна 4: цены инструментов в 20 раз ниже =====
 * Сид выше работает только на пустой базе (INSERT OR IGNORE). На боевой БД
 * строки уже есть со старыми ценами 0.01 / 0.005, и без этой миграции
 * GET /tools продолжил бы отдавать переоценённые числа: один web_search
 * стоил 50 000 токенов инференса.
 *
 * UPDATE с условием «цена ещё старая» — нарочно: если оператор выставил
 * свою цену, миграция её не тронет. Повторный запуск тоже ничего не меняет. */
(function migrateToolPricesWave4() {
  const updates = [
    ['web_search', 0.01, 0.0005],
    ['python_executor', 0.005, 0.00025],
  ];
  const stmt = db.prepare(
    'UPDATE tool_registry SET costPerCallTar = ? WHERE toolId = ? AND costPerCallTar = ?');
  for (const [id, oldPrice, newPrice] of updates) stmt.run(newPrice, id, oldPrice);
})();

/* ===== Волна 4: лимиты агента из TAR в токены =====
 * CREATE TABLE IF NOT EXISTS выше на существующей базе не делает ничего,
 * поэтому старые колонки *_Tar остались бы на месте вместе с REAL-типом.
 *
 * ПОЧЕМУ ПЕРЕСБОРКА, А НЕ RENAME COLUMN: у старых колонок есть CHECK
 * (>= 0), а имя ограничения в SQLite не переименовывается. После RENAME
 * ограничение продолжило бы ссылаться на несуществующую колонку — база
 * стала бы невалидной.
 *
 * КАК ПЕРЕСЧИТЫВАЮТСЯ СТАРЫЕ ЗНАЧЕНИЯ. 1 TAR = 1e8 cwu, поэтому старый
 * дефолт 1 TAR означал 100 000 000 токенов — то есть не ограничивал ничего.
 * Пересчитывать его 1:1 значило бы законсервировать ту же декоративность:
 *   • значение, равное старому дефолту (1 / 10 / 5), заменяется новым
 *     токеновым дефолтом из директивы (5000 / 50000 / 2000);
 *   • осознанно выставленное значение переводится в токеновый эквивалент,
 *     чтобы его денежный смысл не потерялся. */
(function migrateAgentWalletsToTokens() {
  const cols = db.prepare('PRAGMA table_info(agent_wallets)').all().map(c => c.name);
  if (!cols.length) return;                      // таблицы ещё нет — её создал CREATE выше
  if (!cols.includes('maxPerTaskTar')) return;   // уже в токенах, миграция не нужна

  const perCwu = CONFIG.PRICE_USD_PER_1M_TOKENS / 1e6 / CONFIG.USD_PER_TAR;

  /* SQL считает пересчёт сам: тянуть строки в JS и писать обратно — это
   * лишний шанс потерять updatedAt и order по агентам. */
  const caseFor = (oldCol, oldDefault, newDefault) =>
    `CASE WHEN ABS(COALESCE(${oldCol}, 0) - ${oldDefault}) < 1e-9` +
    ` THEN ${newDefault} ELSE CAST(ROUND(COALESCE(${oldCol}, 0) / ${perCwu}) AS INTEGER) END`;

  db.exec(`
    BEGIN;
    CREATE TABLE agent_wallets_wave4 (
      agentId TEXT PRIMARY KEY REFERENCES agent_registry(agentId) ON DELETE CASCADE,
      maxPerTaskTokens INTEGER NOT NULL DEFAULT ${CONFIG.AGENT_MAX_PER_TASK_TOKENS}
        CHECK (maxPerTaskTokens >= 0),
      dailyLimitTokens INTEGER NOT NULL DEFAULT ${CONFIG.AGENT_DAILY_LIMIT_TOKENS}
        CHECK (dailyLimitTokens >= 0),
      humanApprovalThresholdTokens INTEGER NOT NULL
        DEFAULT ${CONFIG.AGENT_APPROVAL_THRESHOLD_TOKENS}
        CHECK (humanApprovalThresholdTokens >= 0),
      allowlistTools TEXT,
      updatedAt TEXT NOT NULL
    );
    INSERT INTO agent_wallets_wave4
      (agentId, maxPerTaskTokens, dailyLimitTokens,
       humanApprovalThresholdTokens, allowlistTools, updatedAt)
    SELECT agentId,
           ${caseFor('maxPerTaskTar', 1.0, CONFIG.AGENT_MAX_PER_TASK_TOKENS)},
           ${caseFor('dailyLimitTar', 10.0, CONFIG.AGENT_DAILY_LIMIT_TOKENS)},
           ${caseFor('humanApprovalThresholdTar', 5.0, CONFIG.AGENT_APPROVAL_THRESHOLD_TOKENS)},
           allowlistTools, updatedAt
      FROM agent_wallets;
    DROP TABLE agent_wallets;
    ALTER TABLE agent_wallets_wave4 RENAME TO agent_wallets;
    COMMIT;`);
})();

/* Сид каталога. INSERT OR IGNORE, а не REPLACE: если запись уже есть,
 * ручная правка оператора (например, isAvailable=0 после проверки лицензии)
 * не должна затираться при каждом старте. */
(function seedModelRegistry() {
  const rows = [
    ['deepseek-r1-distill-1.5b', 'local', 1, 32768, 0, 0, -1, -1, 'reasoning,distill', 2, 1, 1, 'mit', 1, null],
    /* Дефолтная модель воркера. Записана в каталог именно так, как её
     * объявляет Ollama (`qwen2.5-coder:1.5b`), а не через дефис: иначе
     * `POST /inference` с этой моделью отвечал 400 unknown_model, хотя
     * воркер считал ею же. Это НЕ алиас `qwen2.5-coder-7b` — другая модель
     * (1.5B против 7B), поэтому отдельная строка, а не синоним. */
    /* 0.5b — НЕ алиас 1.5b, а отдельная модель, и строка нужна именно
     * такой: на VPS (1 vCPU / 961 MB) drop-in `10-vps-nano.conf` ставит
     * `TARNET_MODEL=qwen2.5-coder:0.5b`, и воркер объявляет ЕЁ в
     * `/worker/status`. Пока строки не было, каталог `/models` предлагал
     * только 1.5b, а воркер матчится по точному id — задача с 1.5b
     * уходила в "модели нет на воркере", а 0.5b нельзя было выбрать в UI
     * вообще. Внешне это выглядело как "воркер есть, а P2P не работает". */
    ['qwen2.5-coder:0.5b', 'local', 1, 32768, 0, 0, -1, -1, 'code,agentic', 0.5, 1, 1, 'apache-2.0', 1, null],
    ['qwen2.5-coder:1.5b', 'local', 1, 32768, 0, 0, -1, -1, 'code,agentic', 1, 1, 1, 'apache-2.0', 1, null],
    ['qwen2.5-coder-7b', 'local', 2, 32768, 0, 0, -1, -1, 'code,agentic', 8, 1, 1, 'apache-2.0', 1, null],
    ['openrouter/qwen3-coder', 'openrouter', 6, 262144, 0, 0, 20, 200, 'code,long-context', 0, 1, 1, 'apache-2.0', 1, 'https://openrouter.ai/models'],
    ['openai/gpt-4o', 'openai', 6, 128000, 0.125, 2.5, 30, 500, 'general,vision', 0, 0, 1, 'proprietary', 0, 'https://openai.com/policies/terms-of-use'],
      /* ===== Волна 8: расширенный Tier 6 =====
       *
       * ПОЧЕМУ costPer1M=0 У ВСЕХ НОВЫХ СТРОК: это BYOK-модели, платит
       * владелец ключа напрямую провайдеру, не протокол. При costPer1M>0
       * срабатывает ворота USD-резерва (server.js:5752), и клиент без
       * депозита не получил бы вызов вообще. Ноль здесь означает
       * «протокол не берёт денег за доступ», а не «провайдер бесплатен».
       *
       * allowsTraining — решение по лицензии, а не удобство:
       *   MIT / Apache-2.0 → 1, проприетарные API → 0.
       * У Yandex/GigaChat стоит isAvailable=1, чтобы каталог /models был
       * полным, но вызов отвечает 501: адаптера нет (TIER6_NOT_IMPLEMENTED
       * в llm-adapter.js). Каталог ≠ работающий вызов, и это разделено
       * явно, чтобы не выдавать наличие строки за поддержку. */
      ['deepseek/deepseek-chat', 'deepseek', 6, 131072, 0, 0, 60, 10000, 'general,code,reasoning', 0, 1, 1, 'mit', 1, 'https://api-docs.deepseek.com/'],
      ['deepseek/deepseek-reasoner', 'deepseek', 6, 131072, 0, 0, 60, 10000, 'reasoning,math', 0, 1, 1, 'mit', 1, 'https://api-docs.deepseek.com/'],
      ['deepseek/deepseek-coder', 'deepseek', 6, 131072, 0, 0, 60, 10000, 'code', 0, 1, 1, 'mit', 1, 'https://api-docs.deepseek.com/'],
      ['yandex/yandexgpt-lite', 'yandex', 6, 8192, 0, 0, -1, -1, 'general', 0, 0, 1, 'proprietary', 0, 'https://yandex.cloud/ru/docs/legal/terms'],
      ['yandex/yandexgpt-pro', 'yandex', 6, 8192, 0, 0, -1, -1, 'general,reasoning', 0, 0, 1, 'proprietary', 0, 'https://yandex.cloud/ru/docs/legal/terms'],
      ['gigachat/gigachat-lite', 'gigachat', 6, 8192, 0, 0, -1, -1, 'general', 0, 0, 1, 'proprietary', 0, 'https://developers.sber.ru/docs/ru/gigachat/api/overview'],
      ['gigachat/gigachat-pro', 'gigachat', 6, 8192, 0, 0, -1, -1, 'general,reasoning', 0, 0, 1, 'proprietary', 0, 'https://developers.sber.ru/docs/ru/gigachat/api/overview'],
      ['together/llama-3.3-70b', 'together', 6, 131072, 0, 0, 60, 1000, 'general,reasoning', 0, 1, 1, 'llama-3.3-community', 0, 'https://www.together.ai/terms-of-service'],
      ['together/qwen-2.5-72b', 'together', 6, 32768, 0, 0, 60, 1000, 'general,code', 0, 1, 1, 'apache-2.0', 1, 'https://www.together.ai/terms-of-service'],
      ['fireworks/llama-3.3-70b', 'fireworks', 6, 131072, 0, 0, 60, 1000, 'general,reasoning', 0, 1, 1, 'llama-3.3-community', 0, 'https://fireworks.ai/terms-of-service'],
      ['fireworks/mixtral-8x22b', 'fireworks', 6, 65536, 0, 0, 60, 1000, 'general,code', 0, 1, 1, 'apache-2.0', 1, 'https://fireworks.ai/terms-of-service'],
      ['mistral/mistral-large', 'mistral', 6, 131072, 0, 0, 60, 1000, 'general,reasoning', 0, 1, 1, 'proprietary', 0, 'https://mistral.ai/terms/'],
      ['mistral/mistral-codestral', 'mistral', 6, 262144, 0, 0, 60, 1000, 'code', 0, 1, 1, 'proprietary', 0, 'https://mistral.ai/terms/'],
  ];
  const stmt = db.prepare(`INSERT OR IGNORE INTO model_registry
    (modelId, provider, tier, contextWindow, costPer1M, reserveRequiredUsd,
     rpmLimit, rpdLimit, strengths, minRamGb, isFree, isAvailable, license,
     allowsTraining, tosUrl)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of rows) stmt.run(...r);
})();

/* chat_messages + журнал синхронизации. Схема — по спеке v2.2.2 §4.1. */
chatSync.initChatSchema(db);
/* timestamp участвует в канонической строке подписи чека: без него
 * payload собирался с undefined и подпись не сходилась при проверке. */
ensureColumn('work_receipts', 'timestamp', 'timestamp INTEGER');
/* prevSignature связывает чек с предыдущим: без хранения этой колонки
 * проверка собирала payload с пустым звеном цепочки и подпись не сходилась. */
ensureColumn('work_receipts', 'prevSignature', 'prevSignature TEXT');
/* feeGrossTar — комиссия до вычета доли воркера. Нужна отдельно от
 * feeRewardTar: инвариант сохранения сверяется против gross, а не против
 * суммы, которую получил воркер. */
ensureColumn('work_receipts', 'feeGrossTar', 'feeGrossTar REAL NOT NULL DEFAULT 0');
/* batchedFrom — какие короткие работы слиты в этот чек. В подписываемый
 * payload не входит (формат зафиксирован), это метаданные объёма. */
ensureColumn('work_receipts', 'batchedFrom', 'batchedFrom TEXT');
/* demo — чек выпущен принудительно через /demo/flush-work, минуя порог.
 * Признак живёт в БД, а не только в ответе: иначе после перезагрузки страницы
 * такой чек выглядел бы обычным, и на демо снова стало бы непонятно,
 * откуда взялась выплата ниже порога. */
ensureColumn('work_receipts', 'demo', 'demo INTEGER NOT NULL DEFAULT 0');
/* domain — домен адаптера (code/math/medical). Нужен для проверки роялти
 * по доменам; публичная регистрация адаптеров — Фаза 2. */
ensureColumn('adapters', 'domain', 'domain TEXT');
/* deleted_at — soft delete. Физического удаления адаптеров в коде нет и не
 * должно быть: на адаптер ссылаются уже выплаченные чеки, и DELETE осиротил
 * бы роялти. Удалённый адаптер перестаёт принимать новые работы, история
 * остаётся целой. */
ensureColumn('adapters', 'deleted_at', 'deleted_at TEXT');
/* committee — состав комитета Benchmark Gate, вытянутый жребием (Волна 7).
 *
 * ПОЧЕМУ ensureColumn, А НЕ ТОЛЬКО CREATE TABLE: на стенде и на VPS таблица
 * adapter_versions создалась бы новым CREATE уже после того, как... нет —
 * она создаётся им же. Но колонка могла появиться позже самого CREATE в
 * процессе разработки, и тогда на уже поднятой базе её бы не было, а
 * CREATE TABLE IF NOT EXISTS молча ничего не делает с существующей
 * таблицей. Без этой строки идемпотентность жребия не работает. */
ensureColumn('adapter_versions', 'committee', 'committee TEXT');
/* rsaPublicKeyPem — публичный ключ узла для Onion Routing (Фаза 2).
 * Опционален: без него узел не может быть ретранслятором или воркером
 * луковой цепи, но обычная работа идёт по-прежнему. Колонка nullable
 * сознательно: делать её NOT NULL значило бы объявить все уже
 * зарегистрированные 43 узла неполноценными. */
ensureColumn('nodes', 'rsaPublicKeyPem', 'rsaPublicKeyPem TEXT');
/* nodes.tier — КЛАСС ЖЕЛЕЗА узла (nano/base/expert/heavy), а не κ работы.
 * Нужен выбору комитета: benchmark-gate.js допускает к валидации только
 * expert/heavy. DEFAULT 'base' сознательно: 133 уже зарегистрированных узла
 * нельзя объявить экспертными по умолчанию — это была бы выдача желаемого за
 * факт. Ниже — backfill ТОЛЬКО по доказательству: узел получает expert, если
 * реально выполнял expert-работу и имеет ненулевой стейк. */
ensureColumn('nodes', 'tier', "tier TEXT DEFAULT 'base'");
/* nodes.publicUrl — адрес, по которому узел ДОСТИЖИМ из интернета.
 *
 * Зачем отдельная колонка, если есть p2p-transport: реестр узлов и транспорт —
 * разные вещи. Транспорт знает адрес ТОЛЬКО своих узлов в этом процессе; узел
 * на другом хосте регистрируется через POST /node, и без сохранённого
 * publicUrl его адрес нигде не остаётся — в /p2p/status он выглядел бы как
 * запись без адреса, а маршрут через него собрать нельзя.
 *
 * Nullable сознательно: 43 уже зарегистрированных узла адреса не сообщали, и
 * NOT NULL объявил бы их неполноценными задним числом. Отсутствие адреса —
 * честный факт («не знаем, где он»), а не ошибка регистрации. */
ensureColumn('nodes', 'publicUrl', 'publicUrl TEXT');
{
  /* Почему backfill вообще нужен. Без него миграция делает все 133 узла
   * 'base', фильтр expert/heavy даёт ПУСТОЙ комитет, и submit-lora начинает
   * отвечать «0 кандидатов» — то есть деплой ломает то, что работало, ровно
   * перед демо. Источник истины — work_receipts.tier: он пишется на каждой
   * работе и не зависит от того, что клиент заявил о своём железе. */
  const backfilled = db.prepare(`
    UPDATE nodes SET tier = 'expert'
    WHERE (tier IS NULL OR tier = 'base')
      AND stake > 0
      AND address IN (SELECT workerAddress FROM work_receipts WHERE tier = 'expert')
  `).run();
  if (backfilled.changes > 0) {
    console.log(`🏷  nodes.tier backfill: ${backfilled.changes} узлов → expert (по факту expert-работ и стейку)`);
  }
}
/* adapterDeletedAt — снимок deleted_at адаптера в момент выпуска чека. Нужен,
 * чтобы чек оставался самодостаточным: состояние реестра может измениться
 * позже. В подписываемый payload не входит. */
ensureColumn('work_receipts', 'adapterDeletedAt', 'adapterDeletedAt TEXT');

/* ===== DAG-сцепка чеков: поля, бэкфилл, уникальные индексы =====
 * Спека Gemini предлагает ALTER TABLE receipts — такой таблицы нет (в коде
 * work_receipts), и UNIQUE INDEX сразу после ALTER не создаётся: у всех
 * существующих строк workerSeq=1 по умолчанию, а воркеров с 2+ чеками — 32.
 * Проверено на копии живой БД. Поэтому порядок такой: колонки → бэкфилл
 * детерминированной цепи → только потом UNIQUE INDEX.
 *
 * Чеки НЕ перевыпускаются: payloadVersion=1 остаётся у истории, её подписи
 * уже наложены на старую строку. Расширение подписываемой строки обнулило бы
 * все 682 подписи (проверено: было 682/682 валидных, стало бы 0/682). */
ensureColumn('work_receipts', 'workerSeq', 'workerSeq INTEGER');
ensureColumn('work_receipts', 'prevReceiptHash', 'prevReceiptHash TEXT');
ensureColumn('work_receipts', 'cumulativeCwu', 'cumulativeCwu REAL');
ensureColumn('work_receipts', 'cumulativeTar', 'cumulativeTar REAL');
ensureColumn('work_receipts', 'receiptHash', 'receiptHash TEXT');
ensureColumn('work_receipts', 'payloadVersion', 'payloadVersion INTEGER DEFAULT 1');
/* Привязка чека к праву (2.29.25): grant.taskId, если работа выполнена по
 * гранту. Nullable: обычная работа без гранта — законный путь. */
ensureColumn('work_receipts', 'grantTaskId', 'grantTaskId TEXT');
/* Каким транспортом работа дошла до начисления (2.29.36).
 *
 * ПОЧЕМУ НА ЧЕКЕ, А НЕ ТОЛЬКО НА worker_tasks. Плата P2P-постоплатой
 * закрывается маршрутом `POST /p2p/settle`, у которого строки в
 * `worker_tasks` НЕТ: грант собрал браузер и отправил по DataChannel мимо
 * сервера. Значит доказать «эта работа пришла по p2p» можно только на самом
 * чеке. Раньше это поле жило лишь в `worker_tasks.dispatchedVia`, и для
 * DataChannel-пути оно было недостижимо в принципе.
 *
 * NULL — честное значение для строк, выпущенных до этой версии и для путей
 * (`/work`, `/inference`), где транспорт не записывается. Подставлять туда
 * `http` значило бы утверждать то, чего никто не измерял. */
ensureColumn('work_receipts', 'dispatchedVia', 'dispatchedVia TEXT');
/* synthetic — чек создан синтетикой, а не реальным воркером (2.29.24).
 *
 * Поле нужно /summary: сумма всех чеков уже сейчас включает записи
 * /batch-test (демо-узлы `batch-node-*`), и по одному числу `receipts`
 * нельзя понять, сколько там живого труда. Разметка хранится в БД, а не
 * вычисляется на чтении: у настоящего воркера адрес неотличим от
 * демонстрационного по форме, и угадывать его на лету — тот же дефект,
 * что и любой другой вывод по внешнему виду. */
ensureColumn('work_receipts', 'synthetic', 'synthetic INTEGER NOT NULL DEFAULT 0');
/* Бэкфилл для чеков, выпущенных до появления колонки: demo=1 уже был
 * признаком демо-выпуска, а адреса батча детерминированы. Оба условия
 * проверяются один раз на старте и только для неразмеченных строк, поэтому
 * повторный запуск ничего не переписывает. */
{
  const batchAddrs = [];
  for (let i = 1; i <= 50; i++) {
    batchAddrs.push('0x' + crypto.createHash('sha256').update(`batch-node-${i}`).digest('hex').slice(0, 40));
  }
  const ph = batchAddrs.map(() => '?').join(',');
  run(`UPDATE work_receipts SET synthetic = 1
       WHERE synthetic = 0 AND (demo = 1 OR workerAddress IN (${ph}))`, batchAddrs);
}

/* Бэкфилл цепи для чеков, выпущенных до сцепки. Детерминирован: порядок — по
 * глобальному seq внутри воркера, старт — от генезис-хеша. Хеш исторического
 * чека считается по СТАРОЙ (v1) строке: она и подписывалась.
 *
 * Идемпотентность: обрабатываются только строки с workerSeq IS NULL, поэтому
 * повторный старт не переписывает уже сцепленные чеки. */
function backfillReceiptChain() {
  const rows = db.prepare(
    `SELECT seq, workerAddress, cwu, rewardTar, cumulativeTotal, burnTar, treasuryTar,
            royaltyTar, epoch, timestamp, prevSignature
       FROM work_receipts WHERE workerSeq IS NULL ORDER BY seq`,
  ).all();
  if (rows.length === 0) return 0;

  /* Последнее известное состояние цепи по каждому воркеру: если часть чеков
   * уже сцеплена, продолжаем от их головы, а не с нуля. */
  const heads = new Map();
  for (const h of db.prepare(
    `SELECT workerAddress, workerSeq, receiptHash, cumulativeCwu, cumulativeTar
       FROM work_receipts WHERE workerSeq IS NOT NULL`,
  ).all()) {
    heads.set(h.workerAddress, h);
  }

  const upd = db.prepare(
    `UPDATE work_receipts
        SET workerSeq = ?, prevReceiptHash = ?, cumulativeCwu = ?, cumulativeTar = ?,
            receiptHash = ?, payloadVersion = 1
      WHERE seq = ?`,
  );

  let touched = 0;
  for (const r of rows) {
    const head = heads.get(r.workerAddress);
    const workerSeq = head ? Number(head.workerSeq) + 1 : 1;
    const prevReceiptHash = head && head.receiptHash
      ? String(head.receiptHash)
      : getGenesisHash(r.workerAddress);
    const cumulativeCwu = round((head ? Number(head.cumulativeCwu || 0) : 0) + Number(r.cwu));
    const cumulativeTar = round((head ? Number(head.cumulativeTar || 0) : 0) + Number(r.rewardTar));

    /* Хеш по v1-строке: именно её подписывал шлюз. */
    const v1 = receiptPayload({
      seq: r.seq, workerAddress: r.workerAddress,
      cwu: Number(r.cwu), rewardTar: Number(r.rewardTar),
      cumulativeTotal: Number(r.cumulativeTotal),
      burnTar: Number(r.burnTar), treasuryTar: Number(r.treasuryTar),
      royaltyTar: Number(r.royaltyTar),
      epoch: r.epoch, timestamp: r.timestamp,
      prevSignature: r.prevSignature || '',
    });
    const receiptHash = crypto.createHash('sha256').update(v1, 'utf8').digest('hex');

    upd.run(workerSeq, prevReceiptHash, cumulativeCwu, cumulativeTar, receiptHash, r.seq);
    heads.set(r.workerAddress, { workerAddress: r.workerAddress, workerSeq, receiptHash, cumulativeCwu, cumulativeTar });
    touched++;
  }
  return touched;
}

const backfilled = backfillReceiptChain();

/* Уникальные индексы — на уровне движка, а не только на словах: два чека с
 * одним workerSeq или с одной ссылкой на предыдущий означали бы форк цепи
 * (double-spend). SQLite откажет во вставке сам. */
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_worker_seq ON work_receipts (workerAddress, workerSeq)');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_prev_hash ON work_receipts (workerAddress, prevReceiptHash)');

/* Счёт казны существует с самого старта, а не только после первого
 * начисления: иначе /balance/<treasury> отдаёт 404 на чистой базе. */
db.prepare(`INSERT INTO balances (address, balanceTar, stakedTar, updatedAt)
            VALUES (?, 0, 0, ?)
            ON CONFLICT(address) DO NOTHING`)
  .run(TREASURY_ADDRESS, new Date().toISOString());
/* Счёт сжигания тоже адресуем — для аудита суммы, выведенной из оборота. */
db.prepare(`INSERT INTO balances (address, balanceTar, stakedTar, updatedAt)
            VALUES (?, 0, 0, ?)
            ON CONFLICT(address) DO NOTHING`)
  .run(CONFIG.BURN_ADDRESS, new Date().toISOString());

/* ===== Фикстуры LoRA-адаптеров =====
 * Три адаптера по доменам (code / math / medical) — постоянные фикстуры стенда,
 * чтобы роялти 5% проверялось на разных доменах. Публичная регистрация
 * адаптеров — Фаза 2, поэтому таблица заполняется здесь, а не через API.
 * Адреса авторов детерминированы: одинаковый результат на любой машине. */
const ADAPTER_FIXTURES = [
  { adapterId: 'lora-coder-v1', domain: 'code' },
  { adapterId: 'lora-math-v1', domain: 'math' },
  { adapterId: 'lora-medical-v1', domain: 'medical' },
];

function fixtureAuthor(address0) {
  return '0x' + crypto.createHash('sha256')
    .update(`tarnet-fixture-author-${address0}`).digest('hex').slice(0, 40);
}

function seedAdapterFixtures() {
  const stmt = db.prepare(
    `INSERT INTO adapters (adapterId, authorAddress, baseModel, domain, royaltyRate)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(adapterId) DO UPDATE SET
       domain = excluded.domain,
       baseModel = excluded.baseModel`,
  );
  /* Счёт автора создаётся сразу, до первого роялти: иначе GET /balance/<author>
   * отдаёт 404, и клиент не может отличить «роялти ещё не было» от
   * «такого автора не существует». Автор берётся из таблицы после upsert:
   * у адаптера, зарегистрированного раньше, authorAddress уже не тот, что
   * вывел бы fixtureAuthor(), и перезаписывать его нельзя — на него уже
   * могли уйти роялти. */
  const balance = db.prepare(
    `INSERT INTO balances (address, balanceTar, stakedTar, updatedAt) VALUES (?, 0, 0, ?)
     ON CONFLICT(address) DO NOTHING`,
  );
  for (const f of ADAPTER_FIXTURES) {
    stmt.run(f.adapterId, fixtureAuthor(f.adapterId), 'qwen2.5-coder-7b', f.domain, CONFIG.LORA_ROYALTY_RATE);
  }
  for (const row of db.prepare('SELECT DISTINCT authorAddress FROM adapters').all()) {
    balance.run(row.authorAddress, new Date().toISOString());
  }
}
seedAdapterFixtures();

/* Перешифровка legacy-ключей: строки, записанные до шифрования, лежат
 * открытым текстом. При старте приводим их к формату enc:v1. */
function migratePlaintextKeys() {
  const rows = db.prepare("SELECT address, privateKeyPem FROM wallets WHERE privateKeyPem IS NOT NULL AND privateKeyPem NOT LIKE 'enc:v1:%'").all();
  for (const r of rows) {
    const enc = encryptSecret(r.privateKeyPem);
    if (enc) db.prepare('UPDATE wallets SET privateKeyPem = ? WHERE address = ?').run(enc, r.address);
  }
  return rows.length;
}
const reencrypted = migratePlaintextKeys();

/* ===== Шифрование промптов в буфере дистилляции (2.23.3) =====
 *
 * ПОЧЕМУ ЭТО НЕ КОСМЕТИКА. Манифест §3.1 обещал «зашифрованы AES-256-GCM»,
 * а код писал promptText открытым текстом. Обещание приватности без
 * механизма — худший вид расхождения: его нельзя заметить, пока база не
 * утечёт. Обещание было записано в документ раньше, чем в код.
 *
 * Теперь promptText И response в `distillation_buffer` лежат в формате
 * `enc:v1:...` (AES-256-GCM, ключ `master.key` из SECRETS_DIR).
 *
 * ЧЕГО ЭТО НЕ ДАЁТ. Ключ у сервера есть — иначе обучение невозможно.
 * Поэтому «мы не можем прочитать ваш промпт» остаётся ЛОЖЬЮ, и формулировка
 * запрещена наравне с прежним «промпты зашифрованы, а на деле нет». Верная:
 * «в базе он зашифрован, открытый текст существует только в памяти процесса
 * обучения».
 *
 * Строки, записанные до 2.23.3, перешифровываются при старте: иначе новая
 * запись была бы защищена, а старая лежала бы открытой, и «мы шифруем» было
 * бы верно только для половины таблицы. Идемпотентно по условию выборки:
 * повторный старт находит 0 строк. */
function migratePlaintextDistillation() {
  const rows = db.prepare(
    `SELECT id, promptText, response FROM distillation_buffer
      WHERE (promptText IS NOT NULL AND promptText NOT LIKE 'enc:v1:%')
         OR (response IS NOT NULL AND response NOT LIKE 'enc:v1:%')`,
  ).all();
  let n = 0;
  for (const r of rows) {
    const encPrompt = r.promptText === null || r.promptText === undefined
      ? null
      : (String(r.promptText).startsWith('enc:v1:') ? r.promptText : encryptSecret(r.promptText));
    const encResponse = String(r.response || '').startsWith('enc:v1:')
      ? r.response : encryptSecret(r.response);
    /* Ключ недоступен — оставляем строку как есть, но НЕ считаем её
     * перешифрованной: иначе лог соврал бы о количестве. */
    if ((r.promptText !== null && r.promptText !== undefined && encPrompt === null) || encResponse === null) {
      continue;
    }
    db.prepare('UPDATE distillation_buffer SET promptText = ?, response = ? WHERE id = ?')
      .run(encPrompt, encResponse, r.id);
    n++;
  }
  return n;
}

/* Буфер дистилляции: открытые строки → enc:v1. Идемпотентно по условию
 * выборки, повторный старт находит 0 строк. */
const reencryptedDistill = migratePlaintextDistillation();
if (reencryptedDistill > 0) {
  console.log(`🔐 distillation_buffer: ${reencryptedDistill} строк перешифрованы (promptText/response)`);
}

// ===== Helper Wrappers =====
function run(sql, params = []) {
  const stmt = db.prepare(sql);
  return params.length ? stmt.run(...params) : stmt.run();
}
function all(sql, params = []) {
  const stmt = db.prepare(sql);
  return params.length ? stmt.all(...params) : stmt.all();
}
function get(sql, params = []) {
  const stmt = db.prepare(sql);
  return params.length ? stmt.get(...params) : stmt.get();
}

/* Координатор Knowledge Loop (Волна 7).
 *
 * Собирается ЗДЕСЬ, а не рядом с прочими require: ему нужны обёртки
 * run/all/get, объявленные выше, а не голый db. Передать `db` напрямую
 * было бы можно, но тогда координатор вызывал бы prepare() в другом стиле,
 * чем весь остальной сервер, и различие проявилось бы только на ошибке.
 *
 * p2p НЕ передаётся: в этой сборке нет межузлового RPC общего вида
 * (p2p-transport умеет только sendOnion). Координатор честно сообщит
 * rpc.delivered = 0 и причину, вместо того чтобы отчитаться об отправке,
 * которой не было. */
const knowledgeCoordinator = new knowledgeLoop.KnowledgeLoopCoordinator({
  db: { run, all, get },
  /* Расшифровка живёт на сервере, а не в координаторе: ключ — `master.key`
   * из SECRETS_DIR, и второй копии этого знания быть не должно. Координатор
   * получает функцию и не знает, чем именно зашифровано. */
  decryptText: decryptSecret,
  /* Обратная сторона того же ключа: датасет на диске не должен лежать
   * открытым текстом. Ключ остаётся в server.js — координатор по-прежнему
   * не знает, чем именно зашифровано. */
  encryptText: encryptTextDeterministic,
});

/* Сумма всех резервов по счетам.
 *
 * ПОЧЕМУ ОТДЕЛЬНЫЙ ЗАПРОС, А НЕ ПОЛЕ В balances: резерв — это не баланс.
 * balanceTar — деньги, доступные к списанию; reservedTar — уже обещанные под
 * конкретные задачи. Складывать их в одно число нельзя: консервация тогда
 * посчитала бы забронированное дважды.
 *
 * ПОЧЕМУ SUM, А НЕ СЧЁТЧИК В ПАМЯТИ: счётчик в памяти разошёлся бы с базой
 * после рестарта или отката транзакции, и /health показывал бы не то, что
 * реально записано в БД. Один SELECT по индексу на запрос /health дешевле,
 * чем расхождение в аудиторском инварианте. */
function reservedTarTotal() {
  return Number(get('SELECT COALESCE(SUM(reservedTar), 0) AS s FROM balances')?.s ?? 0);
}

/* ===== Волна 4: учёт бюджета агента =====
 * День в UTC, а не в локальной зоне: лимит «в сутки» должен быть одинаковым
 * для всех узлов, иначе переезд сервера в другой пояс молча меняет окно. */
function agentDayKey(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10);
}

function agentSpendOf(agentId, day = agentDayKey()) {
  const r = get(`SELECT spentTokens, spentTar, calls, toolCalls
                   FROM agent_spend WHERE agentId = ? AND day = ?`, [agentId, day]);
  return r || { spentTokens: 0, spentTar: 0, calls: 0, toolCalls: 0 };
}

/* Заработок агента как ВОРКЕРА (Волна 6).
 *
 * ПОЧЕМУ ЧЕРЕЗ АДРЕС, А НЕ ЧЕРЕЗ agentId: чеки в work_receipts адресованы
 * кошельку (workerAddress), а agentId — это hex публичного ключа, не адрес.
 * Связь между ними детерминирована: адрес = sha256(SPKI || pubkey)[:40].
 * Считать по agentId напрямую было бы нечем — такой колонки в чеках нет.
 *
 * ЧЕСТНОЕ ОГРАНИЧЕНИЕ, которое нельзя замалчивать: агент зарабатывает
 * только если тот же ключ зарегистрирован как воркер и реально считает
 * задачи. Иначе сумма честно равна 0 — это не ошибка учёта, а отсутствие
 * работы. На 2026-10-24 у обоих агентов в боевой БД ровно 0 чеков.
 *
 * Считается по ВСЕМУ времени, а не за день: ROI — накопительная величина,
 * а расход рядом отдаётся и за день (spendToday), и накопительно (spentTar).
 */
function agentEarnedOf(agentId) {
  let address;
  try {
    address = tarIdentity.addressFromRawPubkey(Buffer.from(String(agentId), 'hex'));
  } catch (_e) {
    return { address: null, earnedTar: 0, receipts: 0 };
  }
  const r = get(`SELECT COUNT(*) AS c, COALESCE(SUM(rewardTar), 0) AS s
                   FROM work_receipts WHERE workerAddress = ?`, [address]);
  return {
    address,
    earnedTar: round(Number(r?.s) || 0),
    receipts: Number(r?.c) || 0,
  };
}

/* Сколько токенов уже занято незавершёнными задачами.
 * Без этой суммы пять параллельных задач по 5000 токенов прошли бы дневной
 * лимит 50 000 каждая по отдельности — лимит проверялся бы против нуля. */
function agentHeldTokens(agentId) {
  const r = get(`SELECT COALESCE(SUM(reservedTokens), 0) AS s
                   FROM agent_reservations
                  WHERE agentId = ? AND state = 'held'`, [agentId]);
  return Number(r?.s ?? 0);
}

/* Повтор с тем же actionId не должен удваивать резерв: ключ идемпотентности
 * клиента обязан работать и здесь, иначе ретрай сжигал бы лимит дважды. */
function reserveAgentTokens({ agentId, actionId, tokens, tar }) {
  const existing = get(`SELECT reservationId, reservedTokens, reservedTar, state
                          FROM agent_reservations
                         WHERE agentId = ? AND actionId = ?`, [agentId, actionId]);
  /* created: false — это ретрай. Важно для вызывающего: повторное начисление
   * на balances.reservedTar создало бы двойной резерв, который снимется
   * только один раз, и занятые деньги висели бы вечно. */
  if (existing) return { ...existing, created: false };

  const reservationId = 'rsv_' + crypto.randomBytes(12).toString('hex');
  run(`INSERT INTO agent_reservations
         (reservationId, agentId, actionId, reservedTokens, reservedTar, state, createdAt)
       VALUES (?, ?, ?, ?, ?, 'held', ?)`,
    [reservationId, agentId, actionId, tokens, tar, new Date().toISOString()]);
  return { reservationId, reservedTokens: tokens, reservedTar: tar, state: 'held', created: true };
}

/* Закрытие резерва и учёт расхода.
 *
 * ДВА РАЗНЫХ СЧЁТЧИКА, И ЭТО НЕ ДУБЛИРОВАНИЕ:
 *   • spentTokens — сколько токенов агент ИЗРАСХОДОВАЛ. Считается всегда,
 *     когда работа была, даже если чек ещё не выпущен (работа копится в
 *     pending_work до порога). Иначе дневной лимит обходился бы множеством
 *     мелких вызовов: каждый по отдельности ниже порога, а сумма — любая.
 *   • spentTar — сколько денег реально списано. Растёт только на settle:
 *     до выпуска чека денег ещё не списали, и прибавлять их к расходу
 *     значило бы показать списание, которого не было.
 *
 * γ=0 (работы не было) не считается ни там, ни там: провал качества не
 * должен отнимать лимит. */
function settleAgentReservation(reservationId, { agentId, tokens, tar, settled, worked = true }) {
  const now = new Date().toISOString();
  const state = settled ? 'settled' : 'released';

  /* Идемпотентность считается по факту перехода, а не по намерению:
   * повторный вызов с тем же actionId находит уже закрытый резерв и НЕ
   * добавляет расход второй раз. Без этой проверки ретрай клиента удваивал
   * бы счётчик, и агент «заканчивался» бы вдвое быстрее, чем тратил. */
  const moved = run(`UPDATE agent_reservations SET state = ?, resolvedAt = ?
                      WHERE reservationId = ? AND state = 'held'`, [state, now, reservationId]);
  const transitioned = Number(moved?.changes ?? 0) > 0;

  if (!transitioned) return { state, counted: false, reason: 'already_resolved' };
  if (!worked) return { state, counted: false };

  const day = agentDayKey();
  run(`INSERT INTO agent_spend (agentId, day, spentTokens, spentTar, calls, toolCalls)
       VALUES (?, ?, ?, ?, 1, 0)
       ON CONFLICT(agentId, day) DO UPDATE SET
         spentTokens = spentTokens + excluded.spentTokens,
         spentTar    = spentTar + excluded.spentTar,
         calls       = calls + 1`,
    [agentId, day,
      Math.max(0, Math.round(Number(tokens) || 0)),
      settled ? round(Number(tar) || 0) : 0]);

  return { state, counted: true, spend: agentSpendOf(agentId, day) };
}

/* Учёт вызовов инструментов. Отдельно от инференса: у них своя единица
 * (штуки, а не токены), и тест 21.6 проверяет именно число вызовов. */
function recordToolSpend({ agentId, calls, tar }) {
  if (!calls) return null;
  const day = agentDayKey();
  run(`INSERT INTO agent_spend (agentId, day, spentTokens, spentTar, calls, toolCalls)
       VALUES (?, ?, 0, ?, 0, ?)
       ON CONFLICT(agentId, day) DO UPDATE SET
         spentTar  = spentTar + excluded.spentTar,
         toolCalls = toolCalls + excluded.toolCalls`,
    [agentId, day, round(Number(tar) || 0), Math.max(0, Math.round(Number(calls) || 0))]);
  return agentSpendOf(agentId, day);
}

/* Строчный след одного вызова инструмента (P1.1b).
 *
 * ПОЧЕМУ НЕ БРОСАЕТ ПРИ ОШИБКЕ. Аудит — свидетельство, а не условие
 * работы: если запись не легла, ответ инструмента уже получен, и терять
 * его из-за сломанной телеметрии значило бы менять результат ради лога.
 * Отказ записи печатается в лог, но не выходит наружу.
 *
 * `argsJson` обрезается до 2000 символов: калькулятор ограничен 512, а
 * ledger_query — короткими полями, так что всё больше — уже аномалия,
 * и хранить её целиком незачем. */
function recordAgentToolCall({
  agentId, actionId = null, toolId = null, args = null,
  ok = false, reason = null, costTar = 0, tookMs = null, source = 'model',
}) {
  try {
    const argsJson = args === null || args === undefined ? null : JSON.stringify(args).slice(0, 2000);
    run(`INSERT INTO agent_tool_calls
           (callId, agentId, actionId, toolId, argsJson, ok, reason, costTar, tookMs, source, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['atc_' + crypto.randomBytes(8).toString('hex'), String(agentId), actionId,
        toolId === null ? null : String(toolId).slice(0, 64), argsJson,
        ok ? 1 : 0, reason === null ? null : String(reason).slice(0, 120),
        round(Number(costTar) || 0),
        Number.isFinite(Number(tookMs)) ? Math.max(0, Math.round(Number(tookMs))) : null,
        ['model', 'declared', 'policy'].includes(source) ? source : 'model',
        new Date().toISOString()]);
  } catch (e) {
    console.log(`[audit] вызов ${toolId} не записан: ${e.message}`);
  }
  return null;
}

/* Каноническая строка, которую подписывает ВЛАДЕЛЕЦ.
 * Промпт в неё не входит — только его хеш: подписывать килобайты текста
 * дорого, а payloadHash всё равно привязывает одобрение к содержимому. */
function approvalPayload({ approvalId, agentId, payloadHash, requestedTokens }) {
  return ['approve', 'v1', approvalId, agentId, payloadHash, String(requestedTokens)].join(':');
}

/* Создание запроса на подтверждение. Токенов не резервируем: пока человек не
 * ответил, траты не существует, и держать резерв значило бы блокировать
 * дневной лимит чужой нерешительностью. */
function createApproval({ agentId, ownerAddress, actionId, payloadHash, requestedTokens, projectedTar }) {
  const approvalId = 'apr_' + crypto.randomBytes(12).toString('hex');
  const now = new Date().toISOString();
  run(`INSERT INTO approvals
         (approvalId, agentId, ownerAddress, actionId, payloadHash,
          requestedTokens, projectedTar, status, createdAt, expiresAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    [approvalId, agentId, ownerAddress, actionId, payloadHash,
      requestedTokens, projectedTar, now, Date.now() + CONFIG.AGENT_APPROVAL_TTL_MS]);
  return { approvalId, requestedTokens, projectedTar, expiresAt: Date.now() + CONFIG.AGENT_APPROVAL_TTL_MS };
}

/* Истечение срока. Вызывается при попытке использовать подтверждение и при
 * чтении списка: отдельный таймер на каждое подтверждение — лишний ресурс,
 * а просроченное одобрение не должно срабатывать спустя сутки. */
function expireApprovalIfNeeded(row) {
  if (!row) return row;
  if (row.status === 'pending' && Date.now() > Number(row.expiresAt)) {
    run(`UPDATE approvals SET status = 'expired', decidedAt = ?
          WHERE approvalId = ? AND status = 'pending'`,
      [new Date().toISOString(), row.approvalId]);
    return { ...row, status: 'expired' };
  }
  return row;
}

/* ===== Агентский шлюз для Tier 6 (P0.3.2) =====
 *
 * ЗАЧЕМ ОТДЕЛЬНАЯ ФУНКЦИЯ. Ветка Tier 6 в /inference завершается своим
 * `return` РАНЬШЕ общего агентского шлюза (тот стоит после выбора воркера).
 * Из-за этого `agentId` в запросе с tier 6 не ограничивал ничего вообще.
 * Проверено живьём, а не по чтению кода: один и тот же агент с лимитом
 * 100 токенов получал `402 per_task_limit_exceeded` на tier base и
 * `401 AUTH_MISSING_KEY` на tier 6 — то есть до лимита дело не доходило.
 *
 * ПОЧЕМУ НЕ СКОПИРОВАТЬ БЛОК. Копия разошлась бы с оригиналом на первой же
 * правке лимитов, и Tier 6 снова стал бы дырой — молча, без красного теста.
 *
 * Возвращает `{ok:true, ctx}` либо `{ok:false, status, body}`: вызывающий
 * сам решает, как ответить, и не получает права проигнорировать отказ.
 */
function agentGateForTier6({ body, clientAddress, maxTokens, prompt, actionId }) {
  const agentIdRaw = typeof body.agentId === 'string' ? body.agentId.trim().toLowerCase() : '';
  if (!agentIdRaw) return { ok: true, ctx: null };

  if (!/^[0-9a-f]{64}$/.test(agentIdRaw)) {
    return {
      ok: false, status: 400,
      body: { error: 'agentId must be 64 hex chars', agentId: agentIdRaw.slice(0, 16) + '…' },
    };
  }

  const agentRow = get(`SELECT a.agentId, a.userId, a.status,
                               w.maxPerTaskTokens, w.dailyLimitTokens,
                               w.humanApprovalThresholdTokens
                          FROM agent_registry a
                          LEFT JOIN agent_wallets w ON w.agentId = a.agentId
                         WHERE a.agentId = ?`, [agentIdRaw]);
  if (!agentRow) {
    return { ok: false, status: 404, body: { error: 'unknown_agent', agentId: agentIdRaw, hint: 'POST /agents' } };
  }
  if (agentRow.status !== 'active') {
    return { ok: false, status: 403, body: { error: 'agent_not_active', status: agentRow.status, agentId: agentIdRaw } };
  }
  /* Та же причина отказа, что и на локальном пути: агент тратит бюджет
   * СВОЕГО владельца. Tier 6 без этого сравнения списывал бы комиссию с
   * любого присланного адреса, то есть оплата теряла бы владельца. */
  if (!clientAddress || clientAddress !== agentRow.userId) {
    return {
      ok: false, status: 403,
      body: {
        error: 'agent_owner_mismatch',
        note: 'agentId тратит бюджет своего владельца: clientAddress должен совпадать с userId агента',
        agentId: agentIdRaw,
        agentUserId: agentRow.userId,
        clientAddress: clientAddress || null,
      },
    };
  }

  const promptHash = crypto.createHash('sha256').update(String(prompt ?? ''), 'utf8').digest('hex');
  const approvalId = typeof body.approvalId === 'string' ? body.approvalId.trim() : '';
  let usedApproval = null;
  if (approvalId) {
    const ap = expireApprovalIfNeeded(get('SELECT * FROM approvals WHERE approvalId = ?', [approvalId]));
    if (!ap) return { ok: false, status: 404, body: { error: 'unknown_approvalId', approvalId } };
    if (ap.agentId !== agentIdRaw) {
      return { ok: false, status: 403, body: { error: 'approval_agent_mismatch', approvalId, agentId: ap.agentId } };
    }
    if (ap.status !== 'approved') {
      return { ok: false, status: 409, body: { error: 'approval_not_granted', status: ap.status, approvalId } };
    }
    if (ap.payloadHash !== promptHash) {
      return { ok: false, status: 409, body: { error: 'approval_payload_mismatch', note: 'одобрение выдано на другой промпт', approvalId } };
    }
    if (Number(ap.requestedTokens) !== maxTokens) {
      return {
        ok: false, status: 409,
        body: { error: 'approval_amount_mismatch', approvedTokens: Number(ap.requestedTokens), requestedTokens: maxTokens, approvalId },
      };
    }
    usedApproval = ap;
  }

  const limitsCheck = agentRuntime.checkTaskLimits({
    wallet: agentRow,
    maxTokens,
    spentTokensToday: Number(agentSpendOf(agentIdRaw).spentTokens || 0),
    heldTokens: agentHeldTokens(agentIdRaw),
  });

  if (!limitsCheck.ok) {
    return {
      ok: false,
      status: limitsCheck.reason === 'invalid_max_tokens' ? 400 : 402,
      body: {
        error: limitsCheck.reason,
        agentId: agentIdRaw,
        requestedTokens: limitsCheck.requestedTokens,
        limitTokens: limitsCheck.limitTokens,
        projectedTokens: limitsCheck.projectedTokens,
        note: limitsCheck.reason === 'daily_limit_exceeded'
          ? 'дневной лимит агента исчерпан: сумма считается с учётом уже занятых задач'
          : 'задача дороже лимита на одну задачу',
        tier: 6,
      },
    };
  }

  if (limitsCheck.needsApproval && !usedApproval) {
    const ap = createApproval({
      agentId: agentIdRaw,
      ownerAddress: agentRow.userId,
      actionId,
      payloadHash: promptHash,
      requestedTokens: maxTokens,
      projectedTar: limitsCheck.projectedTar,
    });
    /* 202, а не 402: ждём человека, а не пополнения. Ничего не списано. */
    return {
      ok: false, status: 202,
      body: {
        error: 'approval_required',
        note: 'сумма выше порога подтверждения: подпишите запрос ключом владельца',
        approvalId: ap.approvalId,
        status: 'pending_approval',
        agentId: agentIdRaw,
        requestedTokens: maxTokens,
        thresholdTokens: limitsCheck.thresholdTokens,
        projectedTar: ap.projectedTar,
        payloadHash: promptHash,
        expiresAt: ap.expiresAt,
        tier: 6,
        endpoints: { read: 'GET /agents/approvals?userId=…', decide: 'POST /agents/approve' },
      },
    };
  }

  /* Одобрение одноразовое — и на этом пути тоже, иначе одну подпись можно
   * предъявлять к каждой следующей задаче того же объёма. */
  if (usedApproval) {
    run(`UPDATE approvals SET status = 'expired', decidedAt = ?
          WHERE approvalId = ? AND status = 'approved'`,
      [new Date().toISOString(), usedApproval.approvalId]);
  }

  const reservation = reserveAgentTokens({
    agentId: agentIdRaw,
    actionId,
    tokens: maxTokens,
    tar: limitsCheck.projectedTar,
  });

  return {
    ok: true,
    ctx: {
      agentId: agentIdRaw,
      userId: agentRow.userId,
      maxTokens,
      actionId,
      promptHash,
      projectedTar: limitsCheck.projectedTar,
      reservationId: reservation.created ? reservation.reservationId : null,
    },
  };
}
/* Реентерабельная транзакция.
 * Вложенный BEGIN в SQLite запрещён, а батч хочет одну транзакцию на пачку,
 * тогда как recordWork сам оборачивает запись. Счётчик глубины делает
 * внутренние вызовы бесшовными: фиксирует только внешний уровень.
 * Зачем: 500 отдельных коммитов = 500 fsync ≈ 1 с блокировки, а одна
 * транзакция на пачку даёт единицы миллисекунд. */
let txDepth = 0;
function tx(fn) {
  if (txDepth > 0) { txDepth++; try { return fn(); } finally { txDepth--; } }
  db.exec('BEGIN IMMEDIATE');
  txDepth = 1;
  try {
    const out = fn();
    txDepth = 0;
    db.exec('COMMIT');
    return out;
  } catch (e) {
    txDepth = 0;
    db.exec('ROLLBACK');
    throw e;
  }
}

/* Начисление на баланс + запись в реестр. Ноль/отрицательное не пишем. */
function credit(address, amount, kind, actionId, fromAddress) {
  if (!address || !(Number(amount) > 0)) return null;
  const txHash = '0x' + crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  run(
    `INSERT INTO balances (address, balanceTar, stakedTar, updatedAt) VALUES (?, ?, 0, ?)
     ON CONFLICT(address) DO UPDATE SET balanceTar = balanceTar + excluded.balanceTar, updatedAt = excluded.updatedAt`,
    [address, round(amount), now],
  );
  run(
    'INSERT INTO ledger_txs (txHash, actionId, kind, fromAddress, toAddress, amountTar) VALUES (?, ?, ?, ?, ?, ?)',
    [txHash, actionId, kind, fromAddress || null, address, round(amount)],
  );
  return txHash;
}

/* Сжигание: баланса не создаёт (монеты выведены из оборота), но фиксируется
 * и в реестре, и отдельной строкой на адресе сжигания — для аудита суммы.
 *
 * ПОЧЕМУ fromAddress ВСЕГДА NULL. Сжигание не двигает деньги с чьего-либо
 * баланса: это доля уже списанной комиссии (строка `spend`), которую
 * протокол не отдаёт никому. Раньше здесь подставлялся адрес плательщика —
 * и любой расчёт движения средств по адресу (SUM(to) − SUM(from)) считал
 * burn вторым списанием с него: при комиссии 0.0005 и burn 0.0002 расход
 * выходил 0.0007 при фактических 0.0005. Поймано на живой записи
 * tier6_calls.id = 4f6270d5-23db-4e19-98f3-af7dbf7223f2 (28.10 17:03 MSK):
 * расчётный баланс 0.009689 против фактического 0.009889 в balances,
 * расхождение ровно −0.0002, то есть весь burn-оборот.
 *
 * toAddress остаётся адресом сжигания: по нему /summary отдаёт
 * burnAddressBalanceTar, и сумма выведенного из оборота должна быть видна
 * отдельной строкой баланса. */
function recordBurn(amount, actionId) {
  if (!(Number(amount) > 0)) return null;
  const txHash = '0x' + crypto.randomBytes(32).toString('hex');
  run(
    'INSERT INTO ledger_txs (txHash, actionId, kind, fromAddress, toAddress, amountTar) VALUES (?, ?, ?, ?, ?, ?)',
    [txHash, actionId, 'burn', null, CONFIG.BURN_ADDRESS, round(amount)],
  );
  run(
    `INSERT INTO balances (address, balanceTar, stakedTar, updatedAt) VALUES (?, ?, 0, ?)
     ON CONFLICT(address) DO UPDATE SET balanceTar = balanceTar + excluded.balanceTar, updatedAt = excluded.updatedAt`,
    [CONFIG.BURN_ADDRESS, round(amount), new Date().toISOString()],
  );
  return txHash;
}

/* Списание с баланса — вторая половина замкнутого контура.
 *
 * До неё платёж заказчика существовал только на бумаге: воркеру, казне и
 * сжиганию суммы *создавались* через credit(), а с самого заказчика не
 * уходило ничего. То есть один и тот же gross и начислялся, и не тратился.
 *
 * Возвращает результат, а не бросает исключение: демо-клиент без средств не
 * должен ломать запрос. Нехватка помечается `unpaid`, чтобы её было видно в
 * ответе, а баланс не ушёл в минус молча. */
function debit(address, amount, kind, actionId, toAddress) {
  const amt = round(amount);
  if (!address || !(amt > 0)) return { charged: false, reason: 'nothing_to_charge' };
  const row = get('SELECT balanceTar FROM balances WHERE address = ?', [address]);
  const have = Number(row?.balanceTar ?? 0);
  if (have < amt) {
    return { charged: false, reason: 'insufficient_balance', balanceTar: round(have), neededTar: amt };
  }
  const txHash = '0x' + crypto.randomBytes(32).toString('hex');
  run('UPDATE balances SET balanceTar = balanceTar - ?, updatedAt = ? WHERE address = ?',
    [amt, new Date().toISOString(), address]);
  run(
    'INSERT INTO ledger_txs (txHash, actionId, kind, fromAddress, toAddress, amountTar) VALUES (?, ?, ?, ?, ?, ?)',
    [txHash, actionId, kind, address, toAddress || TREASURY_ADDRESS, amt],
  );
  return { charged: true, txHash, amountTar: amt, balanceTar: round(have - amt) };
}

/* ===== Tier 6: резерв комиссии с TTL и гашение чеков =====
 *
 * Зачем резерв вообще: проверка «хватает ли баланса» и фактическое списание
 * разнесены во времени (между ними сетевой вызов провайдера). Без брони два
 * параллельных запроса с одним балансом прошли бы оба, и второй ушёл бы в
 * минус или в «эмиссию». `balances.reservedTar` уже существовал как мёртвое
 * поле — здесь он начинает работать.
 */

/* Снимает брони с истёкшим сроком. Вызывается на входе в Tier 6, а не по
 * таймеру: отдельный интервал в процессе — это ещё один ресурс, который
 * после падения сервера некому закрыть, а проверка на входе всегда актуальна
 * и ничего не стоит (индекс по state). */
function sweepExpiredTier6Reserves(now = Date.now()) {
  const expired = all(
    `SELECT receiptId, clientAddress, amountTar FROM tier6_reserves
      WHERE state = 'held' AND expiresAt <= ?`, [now],
  );
  if (!expired.length) return 0;
  tx(() => {
    for (const r of expired) {
      run(`UPDATE tier6_reserves SET state = 'released' WHERE receiptId = ?`, [r.receiptId]);
      run(`UPDATE balances SET reservedTar = MAX(0, reservedTar - ?), updatedAt = ?
            WHERE address = ?`, [r.amountTar, new Date().toISOString(), r.clientAddress]);
    }
  });
  return expired.length;
}

/* Бронь комиссии. Свободный остаток — balanceTar − reservedTar: считать от
 * одного balanceTar значило бы разрешать тратить уже обещанное. */
function reserveTier6Fee(receiptId, clientAddress, amountTar, ttlMs) {
  const amount = round(amountTar);
  if (!clientAddress || !(amount > 0)) return { ok: false, reason: 'no_client' };
  const row = get('SELECT balanceTar, reservedTar FROM balances WHERE address = ?', [clientAddress]);
  const have = Number(row?.balanceTar ?? 0);
  const held = Number(row?.reservedTar ?? 0);
  const free = round(have - held);
  if (free < amount) {
    return { ok: false, reason: 'insufficient_balance', availableTar: free, neededTar: amount };
  }
  const now = Date.now();
  const expiresAt = now + Number(ttlMs ?? TIER6.RESERVE_TTL_MS);
  try {
    tx(() => {
      run(`INSERT INTO tier6_reserves (receiptId, clientAddress, amountTar, state, createdAt, expiresAt)
           VALUES (?, ?, ?, 'held', ?, ?)`,
        [receiptId, clientAddress, amount, new Date(now).toISOString(), expiresAt]);
      run(`INSERT INTO balances (address, balanceTar, stakedTar, reservedTar, updatedAt)
           VALUES (?, 0, 0, ?, ?)
           ON CONFLICT(address) DO UPDATE SET reservedTar = reservedTar + excluded.reservedTar`,
        [clientAddress, amount, new Date(now).toISOString()]);
    });
  } catch (_e) {
    /* PK по receiptId: та же бронь дважды — не ошибка вызывающего, но и не
     * повод списать дважды. Пусть решает вызывающий код. */
    return { ok: false, reason: 'duplicate_receipt' };
  }
  return { ok: true, amountTar: amount, expiresAt };
}

/* ===== Tier 6: цепочка плательщиков =====
 *
 * 2.19.2 (аудит Manus, P0): владелец из `device_links` БОЛЬШЕ НЕ ПЛАТИТ.
 *
 * Что было. Комиссию списывал первый, у кого есть свободный остаток:
 * устройство, затем владелец аккаунта из `device_links`. Это означало, что
 * подпись владельца нужна один раз — при привязке ПК, — а дальше устройство
 * тратит баланс владельца на КАЖДЫЙ запрос Tier 6 без его участия. Привязка
 * превращалась в постоянный мандат на чужие деньги, хотя в интерфейсе она
 * выглядела как «мой ПК в списке».
 *
 * Что стало. Платит только сам вызвавший адрес. Нет средств — 402
 * INSUFFICIENT_FUNDS с адресом faucet'а. Fallback на владельца вернётся
 * только вместе с подписанными mandate: владелец заранее подписывает
 * лимит/срок/получателя, и сервер проверяет эту подпись на каждом списании,
 * а не на одном шаге привязки. До тех пор флага нет — включение обратно
 * одним `true` было бы той же дырой.
 *
 * ПОЧЕМУ НЕ ЛЮБОЙ АДРЕС: даже с отключённым fallback список владельцев
 * составляется только из существующей привязки, а не из тела запроса. */
const TIER6_OWNER_FALLBACK_ENABLED = false;

function tier6PayerChain(deviceAddress) {
  const raw = String(deviceAddress || '').trim();
  if (!raw) return [];
  if (!TIER6_OWNER_FALLBACK_ENABLED) return [raw];
  const deviceKey = raw.toLowerCase();
  const owners = all(
    `SELECT ownerAddress FROM device_links
      WHERE lower(deviceAddress) = ?
      ORDER BY createdAt ASC, ownerAddress ASC`, [deviceKey],
  ).map((r) => String(r.ownerAddress).trim().toLowerCase())
    .filter((a) => a && a !== deviceKey);
  /* Адрес устройства оставляем как пришёл: баланс мог быть записан в его
   * исходном регистре, и нормализация сломала бы поиск денег. */
  return [raw, ...owners];
}

/* Успех: бронь превращается в расход. Сначала снимаем reservedTar, потом
 * debit — иначе debit увидит деньги, но они всё ещё обещаны. */
function settleTier6Reserve(receiptId) {
  const r = get(`SELECT clientAddress, amountTar FROM tier6_reserves
                  WHERE receiptId = ? AND state = 'held'`, [receiptId]);
  if (!r) return { ok: false, reason: 'reserve_not_held' };
  run(`UPDATE tier6_reserves SET state = 'settled' WHERE receiptId = ?`, [receiptId]);
  run(`UPDATE balances SET reservedTar = MAX(0, reservedTar - ?), updatedAt = ?
        WHERE address = ?`, [r.amountTar, new Date().toISOString(), r.clientAddress]);
  /* clientAddress в ответе обязателен вызывающему: списывать надо с ТОГО,
   * с кого забронировано. Раньше возвращалась только сумма, и смена
   * плательщика (устройство → владелец) могла бы снять бронь с владельца,
   * а debit выполнить по устройству. */
  return { ok: true, amountTar: Number(r.amountTar), clientAddress: String(r.clientAddress) };
}

/* Неудача или TTL: деньги возвращаются в свободный остаток. Повторный
 * вызов безопасен — state проверяется, поэтому списать бронь дважды нельзя. */
function releaseTier6Reserve(receiptId, reason) {
  const r = get(`SELECT clientAddress, amountTar FROM tier6_reserves
                  WHERE receiptId = ? AND state = 'held'`, [receiptId]);
  if (!r) return { ok: false, reason: 'reserve_not_held', why: reason };
  tx(() => {
    run(`UPDATE tier6_reserves SET state = 'released' WHERE receiptId = ?`, [receiptId]);
    run(`UPDATE balances SET reservedTar = MAX(0, reservedTar - ?), updatedAt = ?
          WHERE address = ?`, [r.amountTar, new Date().toISOString(), r.clientAddress]);
  });
  return { ok: true, amountTar: Number(r.amountTar), why: reason };
}

/* Вес маршрутизации: √stake × reputation — анти-монополистический. */
function routingWeight(stake, reputation) {
  return omega(stake, reputation);
}

/* Адреса, которые недавно подавали признак жизни (опрос или WS-кадр).
 *
 * Нужно ровно затем, чтобы выбор не уходил мёртвому адресу из истории
 * `nodes`. Смотри `dispatch-gate.filterToLive` и комментарий к `pickWorker`.
 * Окно то же, что у `hasActiveWorker`: один признак жизни — одно окно,
 * иначе «живой» для выбора и «живой» для гейта значили бы разное. */
function liveWorkerAddresses() {
  try {
    const cutoff = Date.now() - WORKER_ACTIVE_WINDOW_MS;
    return all('SELECT DISTINCT workerAddress FROM worker_presence WHERE lastSeenAt >= ?', [cutoff])
      .map((r) => String(r.workerAddress || '').toLowerCase())
      .filter(Boolean);
  } catch (_e) {
    return [];
  }
}

/* Детерминированный выбор воркера: взвешенный round-robin по золотому
 * сечению. Даёт равномерное распределение без Math.random(), поэтому
 * повторный прогон с теми же данными воспроизводим.
 *
 * ВЫБИРАТЬ НАДО СРЕДИ ЖИВЫХ, а не среди всех, кто когда-либо
 * регистрировался. 11.11.2026 в `nodes` было 152 строки с суммарным весом
 * 389.7, а живой воркер — один с весом 1.58. Взвешенный выбор по всей
 * таблице попадал в него с вероятностью 0.4%: задача привязывалась в
 * `intendedWorker` к мёртвому адресу, P2P отвечал `no_channel` (канала у
 * мёртвого нет), а `/worker/poll` такую строку не выдаёт вовсе — он берёт
 * только свой адрес или `NULL`. Задача истекала, не дойдя ни до кого, и
 * со стороны это выглядело как «сервер игнорирует открытый канал».
 *
 * Веса не отменяются — сужается только множество кандидатов. Если живых
 * нет, пул остаётся прежним: без признака жизни выбирать по-старому честнее,
 * чем не выбирать никого. */
let routingCounter = 0;
/* Подбор воркера под запрошенную модель.
 *
 * Клиент выбирает модель из списка установленных на узлах сети; если
 * несколько узлов живы, задача обязана уйти тому, у кого эта модель есть.
 * Иначе воркер молча подставляет свою OLLAMA_MODEL или отвечает ollama
 * HTTP 404 — и выбор в интерфейсе ничего не значит. Мягко: если модель не
 * объявил никто (старый воркер без installedModels), пул остаётся прежним,
 * а причину назовёт сам воркер/llm-путь. */
function workerHasModel(addr, model) {
  if (!model) return null;
  try {
    const row = get('SELECT installed_models FROM worker_presence WHERE LOWER(workerAddress) = LOWER(?) LIMIT 1', [addr]);
    const list = parseInstalledModels(row && row.installed_models);
    if (!Array.isArray(list)) return null;
    const norm = (s) => String(s || '').toLowerCase().replace(/[:\-_.]/g, '');
    const want = norm(model);
    return list.some((m) => norm(m) === want);
  } catch (_e) { return null; }
}

function pickWorker(tier, liveSet = null, model = null) {
  const live = liveSet === null ? liveWorkerAddresses() : liveSet;
  const sql = tier === 'expert'
    ? 'SELECT address, routingWeight, isTeeAttested FROM nodes WHERE routingWeight > 0 AND isTeeAttested = 1'
    : 'SELECT address, routingWeight, isTeeAttested FROM nodes WHERE routingWeight > 0';
  let pool = dispatchGate.filterToLive(all(`${sql} ORDER BY address`), live);
  let fallback = false;
  if (!pool.length) {
    pool = dispatchGate.filterToLive(
      all('SELECT address, routingWeight, isTeeAttested FROM nodes WHERE routingWeight > 0 ORDER BY address'),
      live,
    );
    fallback = true;
  }
  if (!pool.length) return null;
  if (model) {
    /* Только если кто-то модель объявил: у старого воркера списка нет, и
     * считать это отказом значило бы отбросить единственный живой узел. */
    const verdicts = pool.map((n) => workerHasModel(n.address, model));
    if (verdicts.some((v) => v === true)) {
      pool = pool.filter((n, i) => verdicts[i] === true);
    }
  }
  const total = pool.reduce((acc, n) => acc + n.routingWeight, 0);
  const offset = ((routingCounter++ * 0.6180339887498949) % 1) * total;
  let acc = 0;
  for (const n of pool) {
    acc += n.routingWeight;
    if (offset <= acc) return { ...n, teeFallback: fallback };
  }
  return { ...pool[pool.length - 1], teeFallback: fallback };
}

// ===== Adapters =====
function adapterAuthor(adapterId) {
  if (!adapterId || adapterId === BASE_MODEL) return null;
  const row = get('SELECT authorAddress, royaltyRate, deleted_at FROM adapters WHERE adapterId = ?', [adapterId]);
  if (!row) return null;
  return {
    address: row.authorAddress,
    rate: Number(row.royaltyRate),
    /* Soft delete: адаптер удалён, но строка и роялти остаются. Новые работы
     * на него не принимаются, уже выплаченное не откатывается. */
    deletedAt: row.deleted_at || null,
  };
}

// ===== Ledger =====
/* Обёртка с spread-параметрами: node:sqlite требует spread, а модули
 * economics/ledger рассчитаны на обычный интерфейс { run, get, all, tx }. */
const dbx = { run, get, all, tx };

const ledger = new CumulativeLedger({
  db: dbx,
  signFn: (payload) => signPayload(payload, GATEWAY.privateKeyPem),
  verifyFn: verifyPayload,
  publicKeyPem: GATEWAY.publicKeyPem,
});

/* Минимум токенов, при котором round(DECIMALS) уже даёт ненулевые деньги.
 * gross = tokens × κ × PRICE / 1e6 / USD_PER_TAR, а шаг округления равен
 * 0.5 × 10^-DECIMALS. Отсюда tokens × κ ≥ 0.5 × 10^-DECIMALS × 1e6 ×
 * USD_PER_TAR / PRICE = 50 при текущих константах. Делим на κ, потому что
 * сумма зависит от тира: base (κ = 1.0) — 50 токенов, expert (κ = 4.0) —
 * 13, nano (κ = 0.1) — 500. */
function tokensForNonzeroPayout(tier) {
  const kappa = TIER_WEIGHTS[tier];
  const half = 0.5 * Math.pow(10, -CONFIG.DECIMALS);
  const need = (half * 1e6 * CONFIG.USD_PER_TAR) / (CONFIG.PRICE_USD_PER_1M_TOKENS * kappa);
  return Math.ceil(need);
}

/* Порог выпуска чека в токенах. MIN_RECEIPT_TOKENS — нижняя граница из
 * конфига (50), её нельзя опускать. Для тиров с κ < 1 она не гарантирует
 * ненулевой выплаты, поэтому берётся максимум из двух значений: иначе
 * nano-тир выпускал бы чеки с rewardTar = 0. */
function receiptThreshold(tier) {
  return Math.max(CONFIG.MIN_RECEIPT_TOKENS, tokensForNonzeroPayout(tier));
}

/* ===== Ключ идемпотентности =====
 * actionId, присланный клиентом, — это ключ идемпотентности, а не подсказка:
 * повтор с тем же ключом не создаёт второе начисление, а возвращает то
 * состояние, в котором работа уже находится (чек либо накопление).
 *
 * Ищем в трёх местах, потому что работа проходит три стадии:
 *   1) pending_work.actions — работа короткая и ещё копится;
 *   2) work_receipts.actionId — работа закрыла чек;
 *   3) work_receipts.batchedFrom — работа была слита в чек другого объёма.
 * Без третьего шага повтор уже оплаченной короткой работы выпустил бы
 * второй чек: после выпуска pending_work очищается, и ключ оставался бы
 * только внутри batchedFrom.
 *
 * Списки проверяются через json_each (точное сравнение элемента), а не
 * LIKE-подстрокой: id приходит от клиента, может содержать `%`, `_` или быть
 * коротким, и подстрочный поиск давал бы и ложные совпадения, и — хуже —
 * пропуски при ограниченном LIMIT, то есть двойную выплату. */
function lookupActionId(id) {
  const own = get('SELECT * FROM work_receipts WHERE actionId = ? ORDER BY seq DESC LIMIT 1', [id]);
  if (own) return { kind: 'receipt', workerAddress: own.workerAddress, receipt: ledger.decorate(own) };

  const batched = get(
    `SELECT * FROM work_receipts r
      WHERE r.batchedFrom IS NOT NULL
        AND EXISTS (SELECT 1 FROM json_each(r.batchedFrom) WHERE json_each.value = ?)
      ORDER BY r.seq DESC LIMIT 1`, [id],
  );
  if (batched) {
    return { kind: 'receipt', workerAddress: batched.workerAddress,
      receipt: ledger.decorate(batched), batched: true };
  }

  const pending = get(
    `SELECT * FROM pending_work p
      WHERE EXISTS (SELECT 1 FROM json_each(p.actions) WHERE json_each.value = ?)
      LIMIT 1`, [id],
  );
  if (pending) {
    return {
      kind: 'pending', workerAddress: pending.workerAddress, tier: pending.tier,
      adapterId: pending.adapterId, pending_work: Number(pending.tokens),
    };
  }
  return null;
}

/* ===== Ядро начисления =====
 * Единственный путь, которым в системе появляются токены. Никаких условий
 * «если повезло»: при γ=1 начисление всегда, при γ=0 — никогда. */
function recordWork({ workerAddress, clientAddress, tokens, tier, adapterId, response, actionId, flush = false, demo = false, paymentMode = null, promptHashVerified = null, allowUnpaid = false, synthetic = false, grantTaskId = null, dispatchedVia = null }) {
  const t = normalizeTier(tier);
  if (!t) {
    const err = new Error(`tier must be one of ${TIERS.join('|')}`);
    err.code = 'BAD_TIER';
    throw err;
  }
  /* Самоплата (2.29.24). Клиент и воркер — один и тот же кошелёк.
   *
   * Закрывает наивную атаку одного кошелька: дебет и кредит возвращаются в
   * один адрес, а block reward приходит из эмиссии, то есть работа
   * оплачивается деньгами, которых не было.
   *
   * НЕ закрывает 2-wallet Sybil: два Ed25519 ключа генерируются за 1 мс, и
   * проверка «адреса разные» проходит на ура. Настоящий фикс — Level 3
   * (burn-and-mint / ваучер), а не эта проверка. Не читать её как защиту
   * сети: она только убирает самый дешёвый способ накрутки. */
  if (clientAddress && String(clientAddress).toLowerCase() === String(workerAddress).toLowerCase()) {
    const err = new Error('clientAddress must differ from workerAddress (self-dealing rejected)');
    err.code = 'SELF_DEALING';
    throw err;
  }
  /* Ссылка на грант — либо её нет, либо это id задачи в формате контракта
   * `0x` + 32 hex. Мусор в поле хуже пустого значения: аудит решил бы, что
   * чек привязан к праву, которого не существует. */
  if (grantTaskId !== null && grantTaskId !== undefined && grantTaskId !== '') {
    if (typeof grantTaskId !== 'string' || !/^0x[0-9a-f]{32}$/i.test(grantTaskId)) {
      const err = new Error('grantTaskId must look like 0x + 32 hex chars');
      err.code = 'BAD_GRANT_TASK_ID';
      throw err;
    }
  }

  const node = get('SELECT address, stake, reputation, isTeeAttested FROM nodes WHERE address = ?', [workerAddress]);
  if (!node) {
    const err = new Error('Unknown worker node — register it via POST /node first');
    err.code = 'UNKNOWN_WORKER';
    throw err;
  }

  const adapter = adapterAuthor(adapterId);
  /* Здесь два РАЗНЫХ идентификатора, и путать их нельзя:
   *
   *   id        — ключ дедупликации. Может прийти от клиента.
   *   auditSeed — seed spot-check. ВСЕГДА выводится сервером из содержимого
   *               работы и НИКОГДА из клиентского id.
   *
   * Почему seed не может быть клиентским: выборка — bucket = h % 100 < 5, и
   * если клиент задаёт seed, он просто перебирает id, пока bucket не станет
   * >= 5, то есть покупает себе проход аудита без работы. Это записанная
   * ловушка (MEMORY.md, запись про body.actionId), и именно поэтому нельзя
   * было «просто прокинуть» actionId в verifyQuality.
   *
   * Seed выводится из содержимого работы, а не из ключа, поэтому он
   * воспроизводим — тот же труд даёт тот же вердикт, а другой труд — другой.
   * Клиент влияет на него только меняя саму работу (tokens/response/тир), а не
   * метку запроса. */
  const auditSeed = crypto.createHash('sha256')
    .update(`${workerAddress}:${clientAddress || ''}:${tokens}:${t}:${adapterId || ''}:${response || ''}`)
    .digest('hex').slice(0, 32);

  /* Явный actionId — ключ идемпотентности. Пустая строка означает «не передан»:
   * так же её понимает clientSignPayload, поэтому подпись не расходится. */
  const explicitActionId = typeof actionId === 'string' && actionId.length > 0;
  const id = explicitActionId ? actionId : auditSeed;

  /* 0) Повтор с тем же ключом. Возвращаем существующее состояние, а не
   * начисляем второй раз: ретрай клиента — это тот же запрос, а не новая
   * работа. Ключ глобальный, поэтому тот же ключ на другого воркера — уже не
   * ретрай, а конфликт: иначе чужой чек можно было бы вытащить перебором id. */
  if (explicitActionId) {
    const found = lookupActionId(id);
    if (found) {
      if (found.workerAddress !== workerAddress) {
        const err = new Error(`actionId ${id} already used by another worker`);
        err.code = 'ACTION_ID_CONFLICT';
        throw err;
      }
      return {
        duplicate: true,
        existing: found.kind,
        actionId: id,
        workerAddress,
        tier: t,
        adapterId: adapterId || BASE_MODEL,
        receipt: found.kind === 'receipt' ? found.receipt : null,
        pending_work: found.kind === 'pending' ? found.pending_work : null,
        threshold: receiptThreshold(t),
        queued: found.kind === 'pending',
        batchedInto: found.batched ? found.receipt.seq : null,
        /* Повтор не заново проверяет качество, поэтому quality: null, а не
         * выдуманный γ=1. Вызывающий обязан отличать «вердикт известен» от
         * «вердикта нет»: чтение outcome.quality.gamma без проверки на null
         * роняло /batch-test в 500 на втором клике. */
        quality: null,
      };
    }
  }

  /* Мягко удалённый адаптер закрыт для новых работ. Иначе soft delete был бы
   * косметикой: роялти продолжали бы начисляться удалённому адаптеру.
   *
   * Проверка стоит ПОСЛЕ поиска по ключу: работа уже принята и оплачена, и
   * soft delete адаптера, случившийся позже, не отменяет её. Иначе ретрай
   * оплаченной работы получал бы 409 на ровном месте, а не свой чек. */
  if (adapter && adapter.deletedAt) {
    const err = new Error(`Adapter ${adapterId} is deleted (soft) — new work rejected`);
    err.code = 'ADAPTER_DELETED';
    throw err;
  }

  // 1) Качество: γ_verify ∈ {0,1}. Провал проверки = нет начисления.
  // Seed берётся из содержимого (auditSeed), а не из id: иначе клиент
  // подбирал бы себе bucket и проходил аудит без работы.
  const quality = flush
    /* Принудительный выпуск (только демо): работа уже прошла проверку
     * качества, когда копилась. enqueue() вызывается лишь при gamma > 0,
     * поэтому проваленной работы в pending_work нет и перепроверять нечего. */
    ? { gamma: 1, sampled: false, bucket: null, checks: {}, passed: true, reason: 'demo_flush' }
    : verifyQuality({ actionId: auditSeed, tokens, response: response || 'ok',
      adapterId: adapterId || BASE_MODEL, promptHashVerified, spotCheckSecret: SPOT_CHECK_SECRET });

  /* 1.5) Батчинг коротких работ. Работа дешевле порога не пропадает и не
   * превращается в чек на ноль: она копится в pending_work и суммируется со
   * следующей работой того же воркера в том же тире и на том же адаптере.
   * Ключ включает tier и adapterId, потому что CWU = tokens × κ × γ:
   * 45 токенов nano и 5 токенов expert — не 50 эквивалентных токенов, а
   * разные деньги, и смешение занизило бы выплату в κ раз. */
  const pendAdapter = adapterId || '';
  const pend = get(
    'SELECT tokens, actions FROM pending_work WHERE workerAddress = ? AND tier = ? AND adapterId = ?',
    [workerAddress, t, pendAdapter],
  );
  const pendingTokens = pend ? Number(pend.tokens) : 0;
  let pendingActions = [];
  try { pendingActions = pend ? JSON.parse(pend.actions) : []; } catch (_e) { pendingActions = []; }

  const threshold = receiptThreshold(t);
  /* flush выпускает чек ровно на накопленное, без добавления новой работы:
   * иначе переданный объём сложился бы с pending и оплатил его дважды. */
  const tokensUsed = flush ? round(pendingTokens) : round(pendingTokens + Number(tokens));

  /* Накопление работы в pending_work. Вынесено в функцию, потому что
   * причин не выпускать чек две: объём ниже порога и нулевое начисление
   * при достигнутом пороге. Тело записи должно быть одно — иначе два пути
   * разойдутся в мелочах вроде обрезки списка actions. */
  const enqueue = (reason) => tx(() => {
    /* Список ограничен: pending — это счётчик, а не журнал. 200 хватает,
     * чтобы показать состав чека и не растить строку бесконечно. */
    /* flush не добавляет работы: id принудительного выпуска не должен
     * попасть в список действий, иначе он выглядел бы несделанной работой. */
    const actions = (flush ? pendingActions : [...pendingActions, id]).slice(-200);
    run(`INSERT INTO pending_work (workerAddress, tier, adapterId, tokens, actions, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workerAddress, tier, adapterId) DO UPDATE SET
           tokens = excluded.tokens, actions = excluded.actions, updatedAt = excluded.updatedAt`,
      [workerAddress, t, pendAdapter, tokensUsed, JSON.stringify(actions), Date.now()]);
    return {
      queued: true,
      reason,
      pending_work: tokensUsed,
      threshold,
      actionId: id,
      workerAddress,
      tier: t,
      adapterId: pendAdapter || BASE_MODEL,
      receipt: null,
      settled: null,
    };
  });

  /* Провал качества не копим: γ=0 означает «работы не было», а накопление
   * подразумевает, что она была. Иначе мусорный actionId раздувал бы
   * следующий чек. */
  if (!flush && quality.gamma > 0 && tokensUsed < threshold) {
    return enqueue('below_threshold');
  }

  /* Работа достигла порога: поглощаем накопленное и выпускаем один чек на
   * суммарный объём. batchedFrom — actionId слитых работ: у них не было
   * своего чека, поэтому seq у них не существует. */
  const batchedFrom = flush
    ? [...pendingActions]
    : (pendingTokens > 0 ? [...pendingActions, id] : []);

  // 2) CWU и эмиссия текущей эпохи.
  const now = Date.now();
  const epoch = epochIndex(now);
  const emissionTar = epochEmission(epoch);
  const released = releasedFor(epoch, emissionTar, now);
  const state = epochState(dbx, epoch, emissionTar);
  const unclaimed = Math.max(0, round(released - state.distributedTar));

  // 3) Двойной поток вознаграждения.
  const omegaValue = routingWeight(node.stake, node.reputation);
  const cwuPreview = CWUCalculator.compute(tokensUsed, t, quality.gamma);
  const denominator = state.denominator + cwuPreview.cwu * omegaValue;

  const settled = RewardEngine.settle({
    tokens: tokensUsed, tier: t, gamma: quality.gamma,
    adapterId: adapterId || BASE_MODEL,
    hasAdapterAuthor: Boolean(adapter),
    epochEmissionTar: emissionTar,
    omegaValue, denominator, unclaimed,
    mode: CONFIG.REWARD_MODE,
    /* Способ оплаты доходит до feeStream: от него зависит ставка комиссии
     * (5% обычная, 2% при оплате из внутреннего баланса TAR). Без этой
     * строки флаг оставался бы принятым и проигнорированным. */
    paymentMode,
  });
  const conservation = RewardEngine.checkConservation(settled);

  /* 3.5) Нулевое начисление при достигнутом пороге. Порог гарантирует
   * ненулевую выплату только при γ=1 и известных константах, но не может
   * покрыть все случаи: пустая эмиссия эпохи, обнулённый share, будущие
   * изменения κ. Чек с rewardTar = 0 — это документ о выплате нуля: он
   * занимает seq, попадает в цепочку подписей, раздувает cumulativeTotal
   * и выглядит для клиента как долг протокола. Работа при этом не теряется:
   * токены уходят в pending_work и суммируются со следующей задачей того же
   * воркера в том же тире и на том же адаптере.
   *
   * Дебет клиента и состояние эпохи здесь не трогаются вовсе: раз выплаты
   * не было, списывать потребление и увеличивать denominator не за что. */
  if (settled.fee.worker === 0 && settled.block.amount === 0) {
    /* γ=0 — работа не выполнена, а не недоплачена. Копить её нельзя: тогда
     * следующий чек оплатил бы проваленную проверку качества. Возвращаем
     * отказ без чека: нулевой документ не нужен ни в цепочке, ни клиенту. */
    if (quality.gamma === 0) {
      return {
        rejected: true,
        reason: 'quality_rejected',
        actionId: id,
        workerAddress,
        tier: t,
        quality,
        receipt: null,
        settled: null,
      };
    }
    return enqueue('below_min_payout');
  }

  // 4) Атомарная запись: чек + балансы + реестр + состояние эпохи.
  return tx(() => {
    /* 4.0) ОПЛАТА И ГЕЙТ — ДО ЧЕКА, А НЕ ПОСЛЕ.
     *
     * ПОЧЕМУ ЗДЕСЬ, А НЕ В 4.5. В первой версии 2.24.0 оплата стояла после
     * `ledger.append()`. Для `throw` это было бы верно (RN откатил бы всё),
     * но у бесплатного пути реакция — `return`, а не бросок. Возврат внутри
     * `tx()` КОММИТИТ: чек о неоплаченной работе остался бы в цепочке
     * подписей, `pending_work` был бы удалён, а эпоха сдвинута. Это ровно
     * тот дефект, который гейт и должен закрывать, только в новой форме.
     *
     * Поэтому здесь две гарантии: (1) деньги списываются ДО любых записей,
     * (2) ни один путь дальше не выполняется без `payment.charged`. */
    /* Вид списания различает ДВА РАЗНЫХ события в жизни токена.
     *
     *   'spend'       — клиент оплатил работу по обычной ставке 5%.
     *   'utilization' — оплата из внутреннего баланса TAR по ставке 2%.
     *
     * Разделять обязательно: утилизация — показатель того, что токен
     * работает внутри контура, а не выводится. Смешав оба вида в 'spend',
     * метрика totalUtilizedTar считала бы любой платёж утилизацией.
     */
    const spendKind = settled.fee.paymentMode === 'TAR_UTILITY' ? 'utilization' : 'spend';
    const payment = clientAddress
      ? debit(clientAddress, settled.fee.gross, spendKind, id, TREASURY_ADDRESS)
      : { charged: false, reason: 'no_client' };

    /* ГЕЙТ ОПЛАТЫ (2.24.0). Главный дефект, найденный аудитом 08.11.
     *
     * Было: `debit()` возвращал `charged: false` при отсутствии клиента или
     * денег, а СЛЕДУЮЩАЯ строка начисляла воркеру, казне и роялти из ниоткуда.
     * То есть `/work` без адреса платил эмиссией за неоплаченную работу —
     * ровно «печать денег из воздуха».
     *
     * Чего гейт НЕ делает: он не трогает демо-пути (`demo: true` — батч и
     * принудительный flush) и выключается явным `TARNET_REQUIRE_PAYMENT=0`
     * для стенда. Выключение на стенде — не возврат дефекта: там денег нет
     * вовсе, и печатать нечего. Прод запускается с дефолтным `true`. */
    if (CONFIG.REQUIRE_PAYMENT && !demo && !payment.charged) {
      /* Две разные реакции, и разница — не косметика.
       *
       * allowUnpaid — только путь `/inference`, когда сервер САМ создал
       * клиенту пустой кошелёк (`clientProvisioned`): у такого кошелька
       * денег нет по определению, и 402 на первый же запрос из PWA был бы
       * поломкой UX. Ответ отдаётся, но чек НЕ выпускается и воркеру
       * ничего не начисляется: бесплатный ответ — бизнес-решение, а
       * начисление без оплаты — дефект учёта.
       *
       * STRICT (по умолчанию) — `POST /work`, эндпоинт выплаты. Именно сюда
       * бьёт попытка получить TAR без денег, и здесь отказ обязателен. */
      if (allowUnpaid) {
        return {
          unpaid: true,
          reason: payment.reason || 'payment_required',
          payment,
          workerAddress,
          tier: t,
          actionId: id,
          receipt: null,
          settled: null,
          quality,
          queued: false,
          rejected: false,
          tokensUsed,
        };
      }
      const err = new Error(
        payment.reason === 'no_client'
          ? 'Payment required: clientAddress is mandatory for real payouts'
          : `Payment failed: ${payment.reason}`,
      );
      err.code = payment.reason === 'no_client' ? 'CLIENT_REQUIRED' : 'PAYMENT_FAILED';
      err.payment = payment;
      throw err;
    }

    const receipt = ledger.append({
      workerAddress,
      cwu: settled.cwu.cwu,
      tier: t,
      feeGrossTar: settled.fee.gross,
      feeRewardTar: settled.fee.worker,
      blockRewardTar: settled.block.amount,
      rewardTar: settled.workerTotal,
      burnTar: settled.burnTotal,
      treasuryTar: settled.treasuryTotal,
      royaltyTar: settled.royaltyTotal,
      epoch,
      omega: omegaValue,
      share: settled.block.share,
      adapterId: adapterId || BASE_MODEL,
      actionId: id,
      grantTaskId,
      dispatchedVia,
      batchedFrom,
      adapterDeletedAt: adapter ? adapter.deletedAt : null,
      demo,
      /* Синтетика шире demo: demo — это «без оплаты», synthetic — «создано
       * не реальным воркером». /batch-test создаёт и то и другое, но
       * принудительный flush остаётся demo без притворства живым трудом? Нет:
       * он тоже не настоящая работа, поэтому demo подразумевает synthetic. */
      synthetic: synthetic || demo,
    });

    /* Накопление израсходовано: чек выпущен на суммарный объём. Удаление в
     * той же транзакции, что и чек: иначе падение между шагами дважды
     * оплатило бы одни и те же токены. */
    if (pendingTokens > 0) {
      run('DELETE FROM pending_work WHERE workerAddress = ? AND tier = ? AND adapterId = ?',
        [workerAddress, t, pendAdapter]);
    }

    if (settled.workerTotal > 0) credit(workerAddress, settled.workerTotal, 'payout', id, TREASURY_ADDRESS);
    if (settled.treasuryTotal > 0) credit(TREASURY_ADDRESS, settled.treasuryTotal, 'treasury', id, TREASURY_ADDRESS);
    if (settled.royaltyTotal > 0 && adapter) {
      credit(adapter.address, settled.royaltyTotal, 'royalty', id, workerAddress);
    }
    /* fromAddress у burn смысла не имеет: gross уже списан строкой `spend`,
     * сжигание — распределение этой же комиссии, а не второе движение
     * с баланса воркера. Подробности — в recordBurn. */
    if (settled.burnTotal > 0) recordBurn(settled.burnTotal, id);

    /* 4.6) Блокирующий аудит казны.
     *
     * ПОЧЕМУ ВНУТРИ tx И ПОСЛЕ НАЧИСЛЕНИЙ: сверять баланс до записи бессмысленно
     * — расхождение создаёт именно эта транзакция. Здесь все строки уже
     * применены, и `treasuryAuditSnapshot()` видит то же состояние, что увидит
     * `/summary` секундой позже.
     *
     * Почему БРОСОК, а не `res.json({ok:false})`: брошенное исключение
     * откатывает BEGIN IMMEDIATE целиком — чек, балансы, реестр. Иначе система
     * продолжила бы начислять поверх расхождения, и каждый следующий чек уносил
     * бы ошибку дальше в историю, где её уже не отделить от нормы.
     *
     * Гейт смотрит ТОЛЬКО на delta баланса. `cashbackOutRows` в условие НЕ
     * входит намеренно: это дефект атрибуции истории, он не двигает баланс, и
     * остановка экономики его не исправит — остановила бы все начисления
     * навсегда ради диагностики. Он виден в `/summary` отдельным полем. */
    const gate = treasuryAuditSnapshot();
    if (!(Math.abs(gate.delta) < 1e-6)) {
      const err = new Error(
        `treasury audit failed: expected ${gate.expectedBalanceTar}, actual ${gate.actualBalanceTar}, delta ${gate.delta}`,
      );
      err.code = 'TREASURY_AUDIT_FAILED';
      err.audit = gate;
      throw err;
    }

    bumpEpoch(dbx, epoch, {
      emissionTar,
      releasedTar: released,
      distributedTar: state.distributedTar + settled.block.amount,
      denominator,
    });

    /* Успешная ветка обязана нести те же поля, что duplicate/enqueued/rejected
     * (`actionId`, `workerAddress`, `tier`): маршрут `/p2p/settle` берёт из
     * них транспорт и ключ идемпотентности ответа, и без них у клиента поле
     * `actionId` приезжало бы `undefined` (тест §71.10 это и поймал). */
    return { receipt, settled, quality, conservation, epoch, emissionTar, released, payment,
      batchedFrom, tokensUsed, pendingTokens, actionId: id, workerAddress,
      tier: t, adapterId: adapterId || BASE_MODEL, queued: false };
  });
}

/* ===== Статус LLM для /health =====
 * Собирается из двух источников: очередь воркеров (БД) и наличие ключа
 * внешнего API (env). Врать здесь нельзя: инвестор отличит живую модель
 * от fallback только по этому полю. */

/* Снимок живых воркеров для решения о режиме.
 *
 * Счётчик `active` говорит «процесс опрашивает», но не «модель готова».
 * Решение о `worker` требует списка моделей и признака Ollama, поэтому оба
 * потребителя (/health и /worker/status) берут данные из одного места:
 * разойдись они — и один экран показывал бы worker, другой fallback. */
function activeWorkerSnapshots(cutoff) {
  return all(
    `SELECT workerAddress, model, installed_models, ollama_online, cloud_backend FROM worker_presence
     WHERE lastSeenAt >= ?`,
    [cutoff],
  ).map(w => ({
    workerAddress: w.workerAddress,
    model: w.model,
    installedModels: parseInstalledModels(w.installed_models),
    ollamaOnline: w.ollama_online === null || w.ollama_online === undefined
      ? null : Boolean(w.ollama_online),
    /* NULL — старая версия воркера про облако не сообщает; '' — сообщает,
     * что облака нет. Разница нужна для причины fallback. */
    cloudBackend: typeof w.cloud_backend === 'string' ? w.cloud_backend : null,
  }));
}

function llmStatus(p2p) {
  const cutoff = Date.now() - WORKER_ACTIVE_WINDOW_MS;
  const snapshots = activeWorkerSnapshots(cutoff);
  const active = snapshots.length;

  /* Режим остаётся в ОДНОМ месте (`describeMode`), иначе /health и
   * /worker/status разойдутся — тот самый дефект «два пути разбора».
   * P2P-факт лишь дополняет его, когда WS-воркеров нет. */
  const base = LLM.describeMode({ activeWorkers: active, workers: snapshots });
  const known = Boolean(p2p && p2p.responded);
  const p2pChannels = known ? p2p.channels : null;
  const p2pFamilies = known && Array.isArray(p2p.model_families) ? p2p.model_families : null;
  /* Непустые семейства — единственное ДОКАЗАТЕЛЬСТВО, что P2P-воркер
   * умеет считать. Канал несёт только `address`/`peerId`, модели в нём
   * нет: объявить `worker` по одному факту открытого потока значило бы
   * вернуть старый дефект «живой воркер без модели», только с другой
   * стороны — теперь по P2P. */
  const p2pHasModel = Array.isArray(p2pFamilies) && p2pFamilies.length > 0;
  const p2pReady = p2pChannels !== null && p2pChannels > 0 && p2pHasModel;

  let mode = base;
  if (base.llm_mode !== 'worker' && p2pReady) {
    mode = {
      llm_mode: 'worker', external_provider: null,
      active_workers: active, llm_mode_reason: null,
    };
  } else if (base.llm_mode !== 'worker' && p2pChannels !== null && p2pChannels > 0 && !p2pHasModel) {
    /* Канал есть, модель не названа. Молчать нельзя — иначе «почему
     * fallback при живом воркере» ищется в коде. Отдельная причина, а не
     * `model_unverified`: она говорит про WS-воркера, а здесь транспорт
     * другой и лечится он переменной `P2P_MODEL_FAMILIES` на стороне
     * воркера. */
    mode = { ...base, llm_mode_reason: 'p2p_model_unverified' };
  }

  return {
    ...mode,
    /* Та же форма, что у /summary: поля P2P определены в ОДНОМ месте
     * (`p2pWorkersFields`). `active_p2p_workers` — сколько могут ПРИНЯТЬ
     * задачу прямо сейчас (авторизованные живые каналы), а не записи DHT:
     * доставка идёт каналом, и объявленный, но не принимающий воркер
     * не должен выглядеть живым. `p2p_worker_records` — рядом, чтобы
     * расхождение было видно: records > channels = «объявился, но не
     * принимает». */
    ...p2pWorkersFields(p2p),
    pii_blocked_today: LLM.piiBlockedToday(),
    /* Состояние PII-фильтра видно снаружи: включён ли ONNX, загрузилась ли
     * модель, какой порог. Иначе «почему заблокировало» превращается в гадание. */
    pii_classifier: piiClassifier.status(),
    /* Сколько живёт задача воркера. На медленном CPU-хосте (7B) модель может
     * думать дольше дефолтных 30 с, и задача истекала бы раньше ответа.
     * Значение видно снаружи, иначе причину таймаута приходится искать в коде. */
    worker_task_ttl_ms: WORKER_TASK_TTL_MS,
    /* Окно присутствия видно снаружи: без него «баннер врал 2 минуты» или
     * «воркер пропал во время ответа» ищется только в коде. */
    worker_active_window_ms: WORKER_ACTIVE_WINDOW_MS,
  };
}

// ===== Express App =====
const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

/* ===== PWA и загрузка воркера — ДО rate limiter =====
 * Почему порядок важен: страница тянет 5 файлов (html, css, js, manifest,
 * иконка) плюс дальше идут запросы к API. При лимите 10/мин одна загрузка
 * съедала бы половину окна, и первый же вопрос в чате получал бы 429.
 * Статика — не работа сети, её считаем бесплатной; API остаётся под лимитом. */
const APP_DIR = path.join(__dirname, 'app');

/* Без завершающего слеша относительные ссылки внутри index.html
 * (styles.css, app.js) разрешались бы от корня и давали 404.
 * Регулярка, а не строка: Express без strict routing считает '/app' и
 * '/app/' одним путём, и строковый маршрут перехватывал бы '/app/',
 * зацикливая редирект (проверено: '/app/' отдавал 308 вместо 200). */
app.get(/^\/app$/, (_req, res) => res.redirect(308, '/app/'));
app.use('/app', express.static(APP_DIR, {
  // index.html отдаётся как /app/, остальное — по именам.
  index: 'index.html',
  /* no-cache, а не maxAge: '1h'. Прошлый комментарий обещал "кеш на час
   * скрывал бы новые сборки" — и тут же ставил maxAge: '1h', то есть ровно
   * этот час. С новым CSS это значило бы, что человек с открытой вкладкой
   * ещё час видел старую оболочку после фикса и справедливо считал, что
   * ничего не выложено.
   *
   * no-cache означает не "не кешировать", а "каждый раз сверяться с
   * сервером". Ответ на сверку — 304 без тела: новые сборки видны сразу,
   * а трафик остаётся на уровне пары заголовков, а не 15 КБ.
   * immutable не ставим: файлы в /app/ не хешированы в имени, поэтому
   * их содержимое меняется под тем же URL. */
  etag: true,
  lastModified: true,
  maxAge: 0,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('manifest.webmanifest')) {
      res.setHeader('Content-Type', 'application/manifest+json');
    }
    /* sw.js обязан не кешироваться жёстче остальных: браузер иначе не
     * заметит новую версию воркера, и оболочка останется старой навсегда.
     * Именно поэтому файл исключён из общего no-cache и получает no-store. */
    if (filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Service-Worker-Allowed', '/app/');
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
  },
}));

/* Скачивание воркера одной кнопкой. Content-Disposition: attachment — иначе
 * браузер откроет .js как текст, а не сохранит файл.
 *
 * Отдаётся СБОРКА (`dist/tarnet-worker.js`), а не исходный `worker-demo.js`.
 * Причина — реальный отказ: `worker-demo.js` требует `./worker-box`, а
 * установщик качает ровно один файл, поэтому в `%LOCALAPPDATA%\TarNet`
 * `worker-box.js` не оказывалось и запуск падал с
 * `Cannot find module './worker-box'`. Пользователь видел красную ошибку и
 * удалял программу.
 *
 * Если сборки нет (чистый клон, забыли `npm run build:worker`), она делается
 * на лету — отдавать вместо неё исходник нельзя: это вернуло бы тот же отказ,
 * только тихо. При невозможности собрать возвращается 503 с внятной причиной:
 * скачивание заведомо нерабочего файла хуже, чем честный отказ.
 */
function workerBundlePath() {
  return path.join(__dirname, 'dist', 'tarnet-worker.js');
}

function ensureWorkerBundle() {
  const file = workerBundlePath();

  /* ПЕРЕСБОРКА ПО ВРЕМЕНИ ИСХОДНИКОВ, А НЕ ПО ФАКТУ ОТСУТСТВИЯ.
   *
   * Проверка «файла нет — собираем» оставляла в раздаче СТАРУЮ сборку
   * навсегда. Реальный случай: `dist/tarnet-worker.js` собран в 14:26,
   * `worker-demo.js` правился в 15:12, а `/download/worker.js` отдавал
   * 88766 байт из 14:26 — без SAME_ADDRESS и без правки пробелов.
   *
   * Самое опасное в этом дефекте — он невидим: версия в `/health`
   * поднялась, тесты зелёные, а пользователи качали старый воркер.
   * `dist/` в `.gitignore`, поэтому rsync привозит исходники, но не сборку,
   * и расхождение не видно ни в git, ни в выводе деплоя.
   *
   * Сравниваем с mtime исходников. Отсутствующая сборка — тоже повод собрать. */
  const sources = ['worker-demo.js', 'worker-box.js', 'build-worker.js']
    .map((name) => path.join(__dirname, name));
  const stale = (() => {
    if (!fs.existsSync(file)) return true;
    try {
      const builtAt = fs.statSync(file).mtimeMs;
      return sources.some((src) => {
        try { return fs.statSync(src).mtimeMs > builtAt; } catch { return false; }
      });
    } catch { return true; }
  })();
  if (!stale) return file;

  try {
    const { build } = require('./build-worker');
    const out = build();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, out.code);
    return file;
  } catch (e) {
    /* Сборка не удалась, но старая на диске есть. Отдаём её и говорим об этом
     * в лог: 503 на весь маршрут был бы хуже — скачивание вообще перестало бы
     * работать из-за опечатки в одной строке. */
    if (fs.existsSync(file)) {
      console.error(`  ВНИМАНИЕ: пересборка воркера не удалась (${e.message}); отдаю прошлую сборку`);
      return file;
    }
    return { error: e.message };
  }
}

app.get('/download/worker.js', (_req, res) => {
  const file = ensureWorkerBundle();
  if (typeof file === 'object' && file.error) {
    return res.status(503).json({ error: 'worker_bundle_failed', detail: file.error });
  }
  if (!fs.existsSync(file)) {
    return res.status(503).json({ error: 'worker_bundle_missing' });
  }
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="tarnet-worker.js"');
  res.sendFile(file);
});

/* Скрипты шага выбора модели (2.31.8).
 *
 * Почему отдельными файлами, а не куском .bat: установщик обязан
 * определить RAM/GPU/VRAM, спросить человека и записать `worker.json`.
 * В cmd это экранирование кавычек и слияние с существующим JSON, где уже
 * лежит address; в sh — свой диалект. Node у установщика УЖЕ есть (шаг 1/4),
 * поэтому оба установщика зовут один и тот же скрипт: одно поведение и
 * один список моделей на Windows и macOS/Linux.
 *
 * Файлы не персональные (без адреса), отдаются как есть из install/. */
const INSTALL_HELPER_FILES = {
  'models-step.js': 'models-step.js',
  'worker-config.js': 'worker-config.js',
  /* Тот же модуль, что у сервера: установщик кладёт его рядом с
   * models-step.js, чтобы шаг выбора работал и без сети. */
  'install-catalog.js': '../install-catalog.js',
};

app.get('/download/install-helper/:file', (req, res) => {
  const file = String(req.params.file || '');
  const real = INSTALL_HELPER_FILES[file];
  if (!real) return res.status(404).json({ error: 'unknown_install_helper', want: Object.keys(INSTALL_HELPER_FILES) });
  const p = path.resolve(INSTALL_DIR, real);
  if (!fs.existsSync(p)) return res.status(503).json({ error: 'install_helper_missing', file: real });
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(p);
});

/* ===== p2p-node для установщика (2.22.7) =====
 *
 * ЗАЧЕМ. Флаг `--p2p` (2.22.6) поднимает libp2p отдельным процессом, но
 * `findP2pWorker()` ищет `p2p-node/p2p-worker.js` РЯДОМ С ВОРКЕРОМ. В
 * `%LOCALAPPDATA%\TarNet` его никогда не было: установщик качал один
 * `tarnet-worker.js`. Значит у обычного человека флаг молча уходил в WS, а
 * симптом совпадал с «второе окно забыли»: воркер жив, `ws активен`, мост
 * показывает `connections: 0`. Сеть из двух узлов оставалась ручной сборкой
 * на клоне репозитория, то есть не продуктом.
 *
 * ПОЧЕМУ АРХИВ, А НЕ ФАЙЛ. p2p-node — это 10 модулей (ESM, `type: module`),
 * которые импортируют друг друга по именам; раздача их по одному дала бы
 * второй список файлов рядом с настоящим графом импортов — тот самый дефект,
 * от которого в 2.21.3 спасала сборка воркера. Архив собирается из явного
 * списка (`p2p-bundle.js`), и отсутствие файла в списке — ошибка, а не тихий
 * пропуск.
 *
 * ЧЕГО В АРХИВЕ НЕТ. `node_modules` (105 МБ): его ставит установщик по
 * `package-lock.json` штатным npm из portable Node — это те же байты, но не
 * через наш канал. `data/` (ключ узла `peer-id.bin`) не уезжает никогда:
 * личность узла обязана создаваться на машине, а не приходить по HTTP.
 *
 * ОТДАЁМ БЕЗ КЕША, но с ETag по mtime исходников: установщик может
 * перезапускаться, и повторное скачивание того же архива — это 52 КБ на
 * ровном месте. */
app.get('/download/p2p-node.zip', (_req, res) => {
  let built;
  try {
    built = p2pBundle.getP2pArchive();
  } catch (e) {
    /* Нет файлов в p2p-node — это ошибка сборки, а не пользователя. 503 с
     * причиной честнее, чем архив без `p2p-worker.js`: второй распакуется и
     * упадёт на `ERR_MODULE_NOT_FOUND` уже на чужой машине. */
    return res.status(503).json({ error: 'p2p_bundle_failed', detail: e.message, missing: e.missing || null });
  }

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="p2p-node.zip"');
  /* `no-cache` без `no-store`: архив не персонален (в отличие от установщика
   * с адресом), поэтому прокси может хранить его, но обязан переспросить.
   * `no-store` заставлял бы качать 52 КБ при каждом запуске установщика. */
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('ETag', `"p2p-${built.stamp.toString(16)}"`);
  res.setHeader('Content-Length', String(built.buffer.length));
  res.send(built.buffer);
});

/* ===== Установщики воркера в один клик =====
 *
 * Идея: человек не должен открывать терминал. Он нажимает кнопку в PWA,
 * получает готовый файл со СВОИМ адресом внутри и запускает двойным кликом.
 *
 * ПОЧЕМУ ШАБЛОН, А НЕ ПАРАМЕТР. Адрес обязан попасть в текст скрипта, а
 * скрипт исполняется оболочкой. Значит любая подстановка — это код, который
 * выполнится на машине пользователя. Поэтому:
 *   1) адрес проверяется регуляркой на ровно 40 hex-символов, иначе 400;
 *   2) публичный URL берётся из окружения, а НЕ из заголовка Host запроса.
 *      Host подделывается одним заголовком, и подстановка его в .bat дала бы
 *      исполнение произвольной команды на чужом ПК;
 *   3) в шаблоне нет ни одной конкатенации значений в код — только три
 *      фиксированных маркера, которые заменяются на проверенные строки.
 *
 * Маршруты объявлены ДО rateLimiter намеренно: скачивание установщика не
 * должно списываться с бюджета записи (10/мин) — человек может жать кнопку
 * повторно, если файл не сохранился. */

const INSTALL_DIR = path.join(__dirname, 'install');

/* Адрес воркера: тот же формат, что проверяет worker-demo.js (ADDRESS_RE).
 * Нижний регистр обязателен — сервер адреса не нормализует. */
const INSTALL_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

/* Публичный адрес стенда для подстановки внутрь скрипта. Именно константа,
 * а не req.get('host'): см. пункт 2 выше. */
const INSTALL_PUBLIC_URL = (process.env.TARNET_PUBLIC_URL
  || 'https://tarnet.online').replace(/\/+$/, '');

/* Значение уходит внутрь .bat и .command, где опасны кавычки, %, ^, &, |, <, >
 * и перевод строки. Проверяем формат URL целиком, а не ищем отдельные
 * символы: так нельзя «протащить» что-то, чего нет в ожидаемой форме. */
const INSTALL_URL_RE = /^https?:\/\/[A-Za-z0-9.\-]+(?::\d{1,5})?$/;

const INSTALL_MODEL = process.env.TARNET_WORKER_MODEL || 'qwen2.5-coder:1.5b';

/* Модель тоже попадает в командную строку, поэтому допускаем только имя
 * тега: буквы, цифры, точка, двоеточие, дефис, подчёркивание, слэш. */
const INSTALL_MODEL_RE = /^[A-Za-z0-9._:\/-]{1,120}$/;

function renderInstaller(templateName, addr) {
  const tplPath = path.join(INSTALL_DIR, templateName);
  if (!fs.existsSync(tplPath)) return null;

  let text = fs.readFileSync(tplPath, 'utf8');

  /* Модель, не прошедшая проверку, откатывается к значению по умолчанию —
   * это безопасно, потому что умолчание задано в коде, а не пришло снаружи. */
  const model = INSTALL_MODEL_RE.test(INSTALL_MODEL)
    ? INSTALL_MODEL
    : 'qwen2.5-coder:1.5b';

  text = text
    .split('__TARNET_ADDR__').join(addr)
    .split('__TARNET_API__').join(INSTALL_PUBLIC_URL)
    .split('__TARNET_MODEL__').join(model);

  /* .bat обязан уходить с CRLF. CMD разбирает batch-файлы по CRLF: при
   * LF-разделителях он склеивает соседние строки, метки `:` и `goto`
   * съезжают, и начинают выполняться куски PowerShell-команд как команды
   * DOS — отсюда `'$s.WorkingDirectory' is not recognized` и кракозябры.
   * Шаблон в репозитории хранится с LF (git, линукс), поэтому перевод
   * делается здесь, на отдаче, а не хрупким .gitattributes.
   * Повторный перевод безвреден: \r\n -> \r\r\n не получится, потому что
   * сначала все CR убираются. */
  /* Шаблон называется install.bat.tpl, поэтому проверка на `.bat$` не
   * срабатывает — тест 31.4 поймал именно это: файл уходил с LF. */
  if (/\.bat(\.tpl)?$/i.test(templateName)) {
    text = text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  }

  return text;
}

/* Каталог моделей для установщика (2.31.8).
 *
 * Объявлен ДО `/install/:file`: Express матчит по порядку, и иначе запрос
 * `/install/catalog` попал бы в `:file` и получил 404 «unknown installer».
 *
 * Скрипт установщика (`install/models-step.js`) зовёт этот адрес с уже
 * определённым железом; правила «какое железо — какие модели» живут в
 * `install-catalog.js`, одном модуле на сервер, установщик и приёмку.
 * Поиск по каталогу (`q`) идёт в ollama.com/library с таймаутом 2 с: сеть
 * недоступна — отдаётся курированный список, установка не блокируется. */
app.get('/install/catalog', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 40);
    const live = String(req.query.live || '1') !== '0';
    const out = await installCatalog({
      ramGb: Number(req.query.ramGb) || 0,
      gpu: String(req.query.gpu || 'none'),
      vramGb: Number(req.query.vramGb) || 0,
      q,
      live,
    });
    res.setHeader('Cache-Control', 'no-cache');
    return res.json(out);
  } catch (e) {
    return res.status(500).json({ error: 'install_catalog_failed', detail: e.message });
  }
});

app.get('/install/:file', (req, res) => {
  const which = String(req.params.file || '').toLowerCase();

  const spec = which === 'install.bat'
    ? { tpl: 'install.bat.tpl', mime: 'application/x-bat; charset=utf-8', name: 'install-tarnet-worker.bat' }
    : which === 'install.command'
      ? { tpl: 'install.command.tpl', mime: 'application/x-sh; charset=utf-8', name: 'install-tarnet-worker.command' }
      : null;

  if (!spec) return res.status(404).json({ error: 'unknown installer', want: ['install.bat', 'install.command'] });

  const addr = String(req.query.addr || '').trim();

  /* Адрес больше НЕ обязателен (2.21.4).
   *
   * Причина смены решения: вшитый адрес браузера делал ПК вторым кошельком
   * того же аккаунта, и при погашении кода сервер отвечал SAME_ADDRESS
   * (`owner === device` отклоняется намеренно). Нормальный путь: установщик
   * без адреса → воркер создаёт свой кошелёк в `~/.tarnet/worker.json` →
   * владелец привязывает его шестизначным кодом.
   *
   * Раньше здесь стоял 400 на пустой addr. Он был правдой для старой схемы
   * («один адрес на все устройства»), но теперь закрывал бы сам основной
   * сценарий, поэтому проверка перевёрнута: пусто — можно, мусор — нельзя. */
  if (addr && !INSTALL_ADDR_RE.test(addr)) {
    return res.status(400).json({
      error: 'addr invalid',
      detail: 'если адрес передан, он должен быть 0x и ровно 40 hex-символов',
      got: addr.slice(0, 8) + '…',
    });
  }

  /* Публичный URL тоже подставляется в скрипт — проверяем и его. */
  if (!INSTALL_URL_RE.test(INSTALL_PUBLIC_URL)) {
    return res.status(500).json({ error: 'TARNET_PUBLIC_URL has unsafe format', got: INSTALL_PUBLIC_URL.slice(0, 20) });
  }

  const body = renderInstaller(spec.tpl, addr.toLowerCase());
  if (body === null) return res.status(500).json({ error: 'installer template missing on server', tpl: spec.tpl });

  /* Установщик персонален (внутри адрес кошелька) — кешировать нельзя,
   * иначе прокси отдаст одному человеку файл с адресом другого. */
  res.setHeader('Content-Type', spec.mime);
  res.setHeader('Content-Disposition', `attachment; filename="${spec.name}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(body);
});

/* ===== Rate limiting (in-memory, без внешних пакетов) =====
 * Считаем не «запросы вообще», а по классам: у живого UI и у воркера
 * профили трафика принципиально разные.
 *
 *   read   — /health, /summary, /ledger, /nodes… Консоль дёргает их 7 раз
 *            при загрузке и ещё 3 каждые 4 с, то есть ~45/мин на одного
 *            зрителя. Общий лимит 10/мин закрывал консоль через 20 секунд:
 *            страница грузилась, но все панели оставались пустыми.
 *   worker — /worker/poll: воркер ходит раз в секунду, 60/мин на узел.
 *   strict — запись и тяжёлое: /inference, /work, /node, /wallet, /settle.
 *
 * Ключ бакета — `ip|класс`, поэтому исчерпанный лимит записи не блокирует
 * чтение метрик и наоборот.
 *
 * Сервер стоит за Caddy, поэтому доверяем ТОЛЬКО loopback: реальный адрес
 * клиента Caddy дописывает в конец X-Forwarded-For, а присланный клиентом
 * оказывается в начале. При `trust proxy = true` Express взял бы левое
 * (подделываемое) значение, и лимит обходился бы одним заголовком. */
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 60000);
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 10);
const RATE_LIMIT_READ_MAX = Number(process.env.RATE_LIMIT_READ_MAX || 300);
const RATE_LIMIT_WORKER_MAX = Number(process.env.RATE_LIMIT_WORKER_MAX || 240);
/* Синхронизация чата — запись, но не «редкая»: клиент шлёт её на каждое
 * сообщение (2 записи на пару вопрос/ответ) плюс один запрос при открытии
 * страницы. В классе strict (10/мин) третья реплика получала бы 429, и чат
 * ломался бы ровно тогда, когда им пользуются. Поэтому отдельный класс:
 * он остаётся записью, но с бюджетом под реальный темп переписки. */
const RATE_LIMIT_CHAT_MAX = Number(process.env.RATE_LIMIT_CHAT_MAX || 120);

const RATE_LIMITS = {
  read: { max: RATE_LIMIT_READ_MAX, label: 'чтение метрик' },
  worker: { max: RATE_LIMIT_WORKER_MAX, label: 'опрос воркера' },
  chat: { max: RATE_LIMIT_CHAT_MAX, label: 'синхронизация чата' },
  strict: { max: RATE_LIMIT_MAX, label: 'запись' },
  /* Сигналинг WebRTC — не чтение и не платная запись: одно соединение =
   * один offer/answer. Без своего класса он падал бы в `strict` (10/мин),
   * то есть делил бы бюджет с платным `/inference`, и неудачная попытка
   * WebRTC съедала бы половину бюджета чата — ровно та ошибка, что была
   * у `/models` и `/providers`. 60/мин: хватает на переподключения, но
   * поток мусора всё равно упирается. */
  signal: { max: Number(process.env.RATE_LIMIT_SIGNAL_MAX || 60), label: 'сигналинг WebRTC' },
};

/* Пути, которые UI опрашивает постоянно. Статика вроде console.html идёт
 * тем же классом: иначе открытие страницы съедало бы бюджет записи. */
/* `/agents` и `/agents/approvals` — чтение: вкладка «Агенты» опрашивает их
 * при открытии, а список подтверждений — ещё и при показе модалки HITL.
 * Без этой ветки оба шли бы классом strict (10/мин), и открытие вкладки
 * вместе с проверкой подтверждений съедало бы бюджет записи целиком. */
/* `/models` — чтение, хотя и GET: это один `SELECT` по `model_registry`
 * без побочных эффектов. Раньше пути здесь не было, и запрос падал в
 * `strict` — в тот же бюджет 10/мин, что и платный `/inference`. Цена
 * ошибки измерена: открытие чата (модели + согласие) съедало 2 из 10,
 * отправка сообщения — ещё 2 (`/inference` + `/receipt/verify`), и на
 * четвёртой реплике человек получал 429 «лимит 10 в минуту» при живом
 * балансе и своём ключе провайдера. */
const RATE_READ_PATH =
  /^\/(health|summary|ledger|nodes|adapters|balances|settlements|epoch|config|providers|models|p2p\/status|p2p\/bootstrap|worker\/status|agents(\/approvals)?|tools)$/;
/* `/id/<pubkey>/balance` — чтение, а не запись: клиент опрашивает баланс так же
 * часто, как /balance/<addr>. Без этой ветки он упирался бы в 10/мин. */
/* `/consent/<userId>` — тоже чтение: PWA читает согласие один раз при
 * открытии страницы. Без этой ветки оно стоило одну единицу из десяти.
 * `POST /consent` (без id) остаётся strict — это настоящая запись. */
const RATE_READ_SUBPATH = /^\/(node|balance|receipt|receipts)\/[^/]+$|^\/id\/[0-9a-fA-F]{0,64}\/balance$|^\/consent\/[^/]+$|^\/faucet\/status\/[^/]+$|^\/devices\/[^/]+$|^\/migrate\/status\/[^/]+$/;
const RATE_READ_ASSET = /\.(html|css|js|svg|webmanifest|png|ico|woff2?)$/;
/* Оболочки UI: `/` и `/app/` — это HTML-контейнеры без расширения, без этой
 * ветки открытие консоли списывалось бы с бюджета записи (10/мин).
 * `.../audit` сюда НЕ попадает намеренно: он пересчитывает цепочку подписей
 * на каждый вызов, поэтому остаётся в strict. */
const RATE_READ_UI = /^\/($|index\.html$|app$|app\/|ui(\/|$))/;

function rateClass(req) {
  if (req.path === '/worker/poll') return 'worker';
  /* Сигнал WebRTC — свой класс, а не `strict`: он не платный и не читает
   * метрики, зато случается на каждое соединение. Проверка идёт до
   * метода по той же причине, что у `/chat/sync`: эндпоинт есть только
   * как POST, но класс ему нужен всё равно. */
  if (req.path === '/p2p/signal') return 'signal';
  /* /chat/sync — POST, поэтому без этой ветки попадал в strict. Проверка
   * идёт до метода: эндпоинт есть только как POST, GET на него отдаёт 404,
   * но класс ему нужен всё равно.
   */
  if (req.path === '/chat/sync') return 'chat';
  /* `/receipt/verify` — POST только по форме. Внутри — проверка подписи и
   * один `SELECT SUM(rewardTar)`, без единой записи. Но браузер вызывает его
   * на КАЖДЫЙ показанный чек, то есть каждое сообщение в чате стоило две
   * единицы strict вместо одной. При лимите 10/мин это отнимало половину
   * бюджета у платного `/inference`. Класс назначается до проверки метода
   * по той же причине, что и у `/chat/sync`.
   */
  if (req.path === '/receipt/verify') return 'read';
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (RATE_READ_PATH.test(req.path) || RATE_READ_SUBPATH.test(req.path) ||
        RATE_READ_ASSET.test(req.path) || RATE_READ_UI.test(req.path)) return 'read';
  }
  return 'strict';
}

app.set('trust proxy', 'loopback');

const rateBuckets = new Map();

function rateLimiter(req, res, next) {
  /* Общий выключатель: RATE_LIMIT_MAX=0 глушит ВСЕ классы. На этом держится
   * приёмка (test-dpouw.js), которая делает ~200 запросов с одного IP за
   * секунды и иначе упиралась бы в лимит чтения. */
  if (!RATE_LIMIT_MAX || RATE_LIMIT_MAX <= 0) return next();

  const cls = rateClass(req);
  const { max, label } = RATE_LIMITS[cls];
  if (!max || max <= 0) return next();

  const now = Date.now();
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const key = `${ip}|${cls}`;
  let b = rateBuckets.get(key);
  if (!b || now >= b.resetAt) {
    b = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(key, b);
  }
  b.count += 1;
  const retryAfterSec = Math.max(1, Math.ceil((b.resetAt - now) / 1000));
  res.set('X-RateLimit-Limit', String(max));
  res.set('X-RateLimit-Remaining', String(Math.max(0, max - b.count)));
  res.set('X-RateLimit-Reset', String(Math.ceil(b.resetAt / 1000)));
  res.set('X-RateLimit-Class', cls);
  if (b.count > max) {
    res.set('Retry-After', String(retryAfterSec));
    return res.status(429).json({
      error: 'too_many_requests',
      message: `Слишком много запросов (${label}): не больше ${max} за ${Math.round(RATE_LIMIT_WINDOW_MS / 1000)} с с одного IP`,
      limit: max,
      windowMs: RATE_LIMIT_WINDOW_MS,
      retryAfterSec,
      class: cls,
    });
  }
  return next();
}

app.use(rateLimiter);

/* Чистка: без неё Map рос бы на каждый новый IP и держал память вечно. */
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of rateBuckets) if (now >= b.resetAt) rateBuckets.delete(k);
}, 60000).unref();

/* --- Health --- */
/* Число живых процессов cloudflared (для мониторинга утечек).
 * Считается чтением /proc, а не `ps`: спавн процесса на каждый /health
 * был бы дороже самого опроса, а /health дёргают часто (мониторинг,
 * watch-скрипты, verify.sh). Результат кэшируется на 10 секунд —
 * чаще он всё равно не меняется.
 * Учитывается только собственный процесс туннеля: строки, где cloudflared
 * встречается в аргументах чужих команд (grep, pgrep, этот скрипт),
 * пропускаются по argv[0]. */
let cfCache = { at: 0, n: 0 };
/* Состояние фиатного резерва для /health. Три порога, а не два: "low" —
 * резерв есть, но меньше месячного OPEX; "critical" — пустой или ниже
 * половины месячного OPEX. Если месячный OPEX не задан (0), статус
 * "unknown", а не "ok": незаданный порог — это не "всё в порядке". */
function reserveStatusOf(reserveUsdc) {
  const have = Number(reserveUsdc) || 0;
  const opex = Number(CONFIG.RESERVE_OPEX_USD) || 0;
  if (opex <= 0) return 'unknown';
  if (have < opex * 0.5) return 'critical';
  if (have < opex) return 'low';
  return 'ok';
}

function countCloudflaredProcesses() {
  const now = Date.now();
  if (now - cfCache.at < 10000) return cfCache.n;
  let n = 0;
  let pids = [];
  try { pids = fs.readdirSync('/proc'); } catch (_e) { pids = []; }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    let raw;
    try { raw = fs.readFileSync(`/proc/${pid}/cmdline`); } catch (_e) { continue; }
    if (!raw.length) continue;
    const argv = raw.toString('utf8').split('\0').filter(Boolean);
    if (!argv.length) continue;
    /* Именно бинарник cloudflared запущен, а не упомянут в чужой строке. */
    const exe = path.basename(argv[0]);
    if (!exe.startsWith('cloudflared')) continue;
    n += 1;
  }
  cfCache = { at: now, n };
  return n;
}

app.get('/health', async (req, res) => {
  /* HTML-визуализация того же ответа (2.29.35).
   *
   * ПОЧЕМУ CONTENT NEGOTIATION, А НЕ ОТДЕЛЬНЫЙ АДРЕС. `/health` — контракт
   * мониторинга: его читают verify.sh, watch-скрипты и сам воркер, и менять
   * адрес или тело значило бы сломать всех потребителей ради вида. Поэтому
   * JSON остаётся умолчанием (curl и fetch без Accept получают ровно прежний
   * ответ), а человек в браузере — страницу: навигация присылает
   * `Accept: text/html`, и только она получает HTML. `?format=json` — явный
   * выход для тех, кто открывает адрес из строки браузера, но хочет данные.
   *
   * ПОЧЕМУ sendFile, А НЕ ШАБЛОН В СТРОКЕ. Страница — статика в `ui/`, как
   * лендинг и консоль; держать 35 КБ разметки в server.js значило бы
   * смешать контракт API с вёрсткой и потерять предпросмотр в редакторе. */
  const wantsHtml = req.query.format !== 'json'
    && req.accepts(['json', 'html']) === 'html';
  if (wantsHtml) {
    /* `no-cache`: страница ссылается на живые числа, и открытая вкладка
     * должна видеть текущую сборку, а не вчерашнюю оболочку. */
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(path.join(__dirname, 'ui', 'health.html'));
  }

  const totals = ledger.totals();
  const bad = get(`SELECT COUNT(*) AS c FROM work_receipts
                   WHERE ABS(burnTar + treasuryTar + royaltyTar + rewardTar - (feeGrossTar + blockRewardTar)) > 1e-6`).c;
  /* gross — комиссия ДО вычета доли воркера: сжигание, казна, роялти и
   * чистый доход воркера вместе должны давать именно её. Считать от
   * totals.fee (доля воркера) значило бы терять burn+treasury+royalty. */
  const gross = Number(totals.feeGross) + Number(totals.block);
  const distributed = Number(totals.burn) + Number(totals.treasury) + Number(totals.royalty) + Number(totals.reward);
  const treas = get('SELECT balanceTar FROM balances WHERE address = ?', [TREASURY_ADDRESS]);
  /* Состояние оракула курса. В текущей экономике не заполняется: оплата
   * идёт в $TAR, а фиат — задел [SPEC Phase 2.5]. Поля отдаются всё равно,
   * чтобы клиент не гадал, есть они или нет. */
  const tstate = get('SELECT reserveUsdc, lastOracleRate, lastOracleUpdate FROM treasury_state WHERE id = 1');
  /* Число записей он-чейна — рядом с флагом simulated: мониторинг должен
   * видеть объём расчётов и сразу понимать, что они локальные. */
  const settledCount = get('SELECT COUNT(*) AS c FROM onchain_settlements').c;
  const epoch = epochIndex();
  const emissionTar = epochEmission(epoch);
  const st = epochState(dbx, epoch, emissionTar);
  const released = releasedFor(epoch, emissionTar);

  /* Размер файла БД: 0 байт — это не «пустая база по смыслу», а признак,
   * что открыт не тот файл. Оператор увидит предупреждение рядом с путём,
   * а не будет искать 'no such table' на пустом месте. */
  let dbSizeBytes = null;
  try { dbSizeBytes = fs.statSync(DB_PATH).size; } catch (_e) { dbSizeBytes = null; }

  /* Один замер моста на весь ответ. Раньше здесь был отдельный вызов ради
   * `p2p_capabilities_configured`; теперь тот же снимок отдаёт ещё и
   * `active_p2p_workers`. Второй запрос в сокет не добавил бы информации,
   * только удвоил бы цену на самом частом эндпоинте. */
  const p2pFact = await p2pStatusFact();

  res.json({
    status: 'ok',
    timestamp: Date.now(),
    /* Полный путь, а НЕ basename. Раньше здесь стоял path.basename(DB_PATH),
     * и /health отдавал 'sqlite://tarnet.db' — каталог отрезался, хотя работа
     * шла с /var/lib/tarnet/tarnet.db. Оператор открывал нулевой tarnet.db из
     * рабочего каталога и получал 'no such table' на всех таблицах. */
    database: `sqlite://${DB_PATH}`,
    databaseBytes: dbSizeBytes,
    /* Признак берётся со снимка ДО открытия, а не из текущего размера:
     * после старта SQLite уже записал 4096-байтный заголовок, и пустой файл
     * перестал быть пустым. Проверка по текущему размеру не сработала бы
     * никогда — поймано приёмкой, а не на глаз. */
    ...(DB_WAS_EMPTY_AT_START ? { warning: 'database file was empty at startup' } : {}),
    version: SCHEMA_VERSION,
    buildVersion: BUILD_VERSION,
    rewardMode: CONFIG.REWARD_MODE,
    signatureAlg: 'ed25519',
    priceFloor: {
      usdPer1MTokens: CONFIG.PRICE_USD_PER_1M_TOKENS,
      usdPerTar: CONFIG.USD_PER_TAR,
      protocolFeeRate: CONFIG.PROTOCOL_FEE_RATE,
      burnRate: CONFIG.BURN_RATE,
      treasuryRate: CONFIG.TREASURY_RATE,
      loraRoyaltyRate: CONFIG.LORA_ROYALTY_RATE,
    },
    tierWeights: TIER_WEIGHTS,
    /* Capabilities для Discovery (2.26.0, Блок 1.3).
     *
     * ЧТО ЭТО ЧЕСТНО ОЗНАЧАЕТ. Это НЕ «на моей машине заданы
     * P2P_MODEL_FAMILIES»: /health — процесс backend-api, а capabilities
     * живут на машине воркера, куда у сервера нет доступа. Поэтому здесь
     * проверяемый ФАКТ СЕТИ: есть ли живая запись с непустыми
     * modelFamilies. Именно это отличает «объявился в DHT» от «установлен
     * и молчит» — то, что до сих пор нельзя было увидеть снаружи.
     *
     * null — мост не ответил или не успел. Не false: «не знаю» и «точно не
     * настроено» ведут к разным действиям, и склеивать их значило бы гадать. */
    p2p_capabilities_configured: p2pFact.responded
      ? (p2pFact.capabilities === null ? null : p2pFact.capabilities > 0)
      : null,
    /* Текущий режим LLM. Прозрачность вместо догадок: инвестор и агент
     * видят, работает ли настоящая модель или детерминированный fallback,
     * не читая логи. */
    ...llmStatus(p2pFact),
    conservation: {
      gross: Number(gross.toFixed(6)),
      distributed: Number(distributed.toFixed(6)),
      delta: Number((distributed - gross).toFixed(6)),
      holds: Math.abs(distributed - gross) < 1e-6 && bad === 0,
      /* Забронировано под ожидающие задачи. НЕ входит в delta: резерв —
       * это ещё не распределённые деньги, а «в процессе». Если добавить его
       * к distributed, инвариант сломался бы на каждом резерве — ровно то,
       * из-за чего поле раньше не использовали вовсе. */
      reservedTar: Number(reservedTarTotal().toFixed(6)),
      inconsistentRows: bad,
    },
    /* ===== Инвариант Tier 6 — ОТДЕЛЬНО от основного =====
     * Внешние вызовы не пишут work_receipts (у них нет локального воркера),
     * поэтому основной delta их не видит ВООБЩЕ. Если не считать их здесь,
     * «delta: 0» оставался бы зелёным просто потому, что новые строки
     * лежат в другой таблице — то есть метрика врала бы.
     * Тождество то же по смыслу: cashback + burn + treasury === fee.
     */
    conservationTier6: (() => {
      const t6 = get(`SELECT COUNT(*) AS n,
          COALESCE(SUM(feeGrossTar),0) AS fee,
          COALESCE(SUM(cashbackTar),0) AS cashback,
          COALESCE(SUM(burnTar),0) AS burn,
          COALESCE(SUM(treasuryTar),0) AS treasury
        FROM tier6_calls`);
      const badT6 = get(`SELECT COUNT(*) AS c FROM tier6_calls
          WHERE ABS(cashbackTar + burnTar + treasuryTar - feeGrossTar) > 1e-6`).c;
      const distT6 = Number(t6.cashback) + Number(t6.burn) + Number(t6.treasury);
      return {
        calls: Number(t6.n),
        gross: Number(Number(t6.fee).toFixed(6)),
        distributed: Number(distT6.toFixed(6)),
        delta: Number((distT6 - Number(t6.fee)).toFixed(6)),
        holds: Math.abs(distT6 - Number(t6.fee)) < 1e-6 && badT6 === 0,
        inconsistentRows: badT6,
        /* Сколько вызовов оплачено из баланса клиента, а сколько —
         * эмиссией. Отдельное поле, потому что смешивать их в одной цифре
         * значило бы выдавать напечатанное за оплаченное. */
        fundedByClient: get(`SELECT COUNT(*) AS c FROM tier6_calls WHERE fundedBy = 'client'`).c,
        fundedByEmission: get(`SELECT COUNT(*) AS c FROM tier6_calls WHERE fundedBy = 'emission'`).c,
      };
    })(),
    /* ===== Faucet: напечатанное отдельно от заработанного =====
     * Сумма разовых выдач. Стоит рядом с инвариантом, но НЕ внутри него:
     * основной delta считается по work_receipts, а faucet в них не пишется.
     * Если бы эти деньги попали в delta, инвариант краснел бы на каждой
     * выдаче — или, хуже, оставался бы зелёным при напечатанных деньгах.
     * Отдельное поле говорит правду обоими способами сразу: инвариант
     * держится, и при этом видно, сколько создано из ничего. */
    faucetEmission: (() => {
      const f = get(`SELECT COUNT(*) AS claims,
          COALESCE(SUM(amountTar),0) AS total FROM faucet_claims`);
      return {
        claims: Number(f.claims),
        totalTar: Number(Number(f.total).toFixed(6)),
        /* Явно: это не заработанные деньги. Метка нужна, чтобы никто
         * (включая меня через месяц) не сложил faucetEmission с
         * totalRewardTar и не выдал первое за второе. */
        emission: true,
        note: 'разовые выдачи на адрес, не заработок',
      };
    })(),
    treasuryBalanceTar: Number((treas?.balanceTar ?? 0).toFixed(6)),
    /* ===== Комитет валидаторов (2.26.7) =====
     * До этой правки /health о состоянии комитета молчал вовсе, и отказ
     * INSUFFICIENT_VALIDATORS замечали только внутри вызова benchmark gate.
     * Оператору нужно видеть, можно ли собрать комитет, не запуская приёмку.
     *
     * Критерии взяты ИЗ knowledge-loop.js, а не написаны здесь заново:
     * три числа, разошедшиеся в двух местах, хуже отсутствия сигнала.
     * `candidates` — те, кто проходит по тиру/стейку/репутации;
     * `eligible` — у кого ещё и свободный баланс покрывает блокировку
     * (жребий блокирует stakeLockTar условным UPDATE, поэтому без денег
     * кандидат в комитет не попадёт, хоть три раза подходи по тиру). */
    committee: (() => {
      const need = knowledgeLoop.REQUIRED_COMMITTEE_SIZE;
      const lock = knowledgeLoop.VALIDATOR_STAKE_LOCK_TAR;
      const cand = get(`SELECT COUNT(*) AS c FROM nodes n
          WHERE n.tier IN ('expert','heavy')
            AND n.stake >= ? AND n.reputation > ?`,
        [knowledgeLoop.MIN_VALIDATOR_STAKE_TAR, knowledgeLoop.MIN_VALIDATOR_REPUTATION]);
      const elig = get(`SELECT COUNT(*) AS c FROM nodes n
          LEFT JOIN balances b ON b.address = n.address
          WHERE n.tier IN ('expert','heavy')
            AND n.stake >= ? AND n.reputation > ?
            AND (COALESCE(b.balanceTar,0) - COALESCE(b.reservedTar,0)) >= ?`,
        [knowledgeLoop.MIN_VALIDATOR_STAKE_TAR, knowledgeLoop.MIN_VALIDATOR_REPUTATION, lock]);
      const drawn = get(`SELECT COUNT(*) AS c FROM adapter_versions
          WHERE committee IS NOT NULL AND committee != ''`);
      const candidates = Number(cand?.c ?? 0);
      const eligible = Number(elig?.c ?? 0);
      return {
        candidates,
        eligible,
        required: need,
        drawn: Number(drawn?.c ?? 0),
        /* Причина сухая, потому что это машинное поле. Нехватка кандидатов и
         * нехватка свободных денег — РАЗНЫЕ действия: первое требует железа,
         * второе — пополнения баланса. Склеивать их в одну строку значило бы
         * отправлять оператора чинить не то. */
        reason: candidates < need ? 'insufficient_validators'
          : eligible < need ? 'insufficient_stake' : null,
      };
    })(),
    /* Честная маркировка он-чейна: записи в onchain_settlements созданы
     * локально, txHash — randomBytes(32), статус `confirmed` к блокчейну
     * отношения не имеет. Флаг отдаётся в /health, потому что именно
     * /health читают мониторинг и аудит, а не только /summary. */
    onchain: {
      simulated: true,
      note: 'No blockchain integration',
      settlements: settledCount,
    },
    /* Сколько процессов cloudflared живёт на хосте. На боевом VPS
     * ожидается 0: публичный доступ идёт через Caddy, а туннель —
     * артефакт dev-стенда. Ненулевое значение здесь — сигнал утечки. */
    cloudflared_processes: countCloudflaredProcesses(),
    treasury: {
      balanceTar: Number((treas?.balanceTar ?? 0).toFixed(6)),
      reserveUsdc: Number((tstate?.reserveUsdc ?? 0).toFixed(6)),
      lastOracleRate: tstate?.lastOracleRate ?? null,
      lastOracleUpdate: tstate?.lastOracleUpdate ?? null,
      /* Состояние резерва для мониторинга. Порог берётся из
       * CONFIG.RESERVE_OPEX_USD; пока он 0 — "monthly_opex_usd" 0 и статус
       * всегда "unknown", а не "ok". Врать «всё хорошо» при незаданном OPEX
       * нельзя: именно это скрыло бы, что проверка ещё не настроена. */
      monthlyOpexUsd: round(CONFIG.RESERVE_OPEX_USD),
      reserveStatus: reserveStatusOf(tstate?.reserveUsdc),
    },
    epoch: {
      index: epoch,
      emissionTar: Number(emissionTar.toFixed(6)),
      releasedTar: released,
      distributedTar: Number(st.distributedTar.toFixed(6)),
      unclaimedTar: Number(Math.max(0, released - st.distributedTar).toFixed(6)),
      halvingPeriodEpochs: CONFIG.HALVING_PERIOD_EPOCHS,
      durationSec: CONFIG.EPOCH_DURATION_SEC,
    },
    gateway: { address: GATEWAY.address, publicKeyPem: GATEWAY.publicKeyPem },
  });
});

/* Публичный реестр провайдеров — ОДНА функция на два маршрута.
 *
 * `/providers` (2.29.9) и `/config.providers` отдают байт-в-байт одно и то
 * же, потому что собираются здесь. Копия сериализатора в двух местах — это
 * ровно тот дубликат, который протухает первым: новый провайдер появится в
 * реестре, `/config` его покажет, а `/providers` останется старым, и PWA
 * будет зависеть от того, какой адрес она спросила.
 *
 * Ключей здесь нет и быть не может: реестр описывает ФОРМАТ ключа (префикс),
 * а не значение. Значение живёт только в браузере. */
function publicProviders() {
  return Object.keys(PROVIDER_REGISTRY).map((id) => {
    const p = PROVIDER_REGISTRY[id];
    return {
      id,
      title: p.title,
      keyPrefix: p.keyPrefix,
      format: p.format,
      implemented: p.implemented,
      signup: p.signup,
      note: p.note,
    };
  });
}

/* --- Config / формулы (для клиента и аудита) --- */
app.get('/config', (_req, res) => {
  res.json({
    version: SCHEMA_VERSION,
    rewardMode: CONFIG.REWARD_MODE,
    tierWeights: TIER_WEIGHTS,
    price: { usdPer1MTokens: CONFIG.PRICE_USD_PER_1M_TOKENS, usdPerTar: CONFIG.USD_PER_TAR },
    fee: { protocol: CONFIG.PROTOCOL_FEE_RATE, burn: CONFIG.BURN_RATE, treasury: CONFIG.TREASURY_RATE, loraRoyalty: CONFIG.LORA_ROYALTY_RATE },
    /* Комиссия Tier 6 (BYOK) — ставка B′.
     *
     * ПОЧЕМУ ЭТОТ БЛОК ВООБЩЕ ПОЯВИЛСЯ. В 2.17.8 ставка была изменена
     * (0.0005 → 0.0002), /health отдавал новый buildVersion, а проверить
     * сами числа было нечем: /config знал только fee/emission. По Code-First
     * Rule («работает то, что отдаётся endpoint'ом») экономика Tier 6
     * оказывалась неподтверждаемой снаружи — только `grep` по config.js.
     *
     * Имена полей оставлены КАПСОМ, как в config.js, намеренно: тогда
     * аудитор сравнивает config.js и /config построчно, без перевода
     * camelCase ↔ UPPER_SNAKE и без шанса перепутать похожие ключи.
     * Это расходится с camelCase остального payload — осознанный размен
     * в пользу буквального diff'а при сверке ставки. */
    TIER6: {
      ORCHESTRATION_FEE_TAR: TIER6.ORCHESTRATION_FEE_TAR,
      CASHBACK_TAR: TIER6.CASHBACK_TAR,
      cashbackRate: TIER6.cashbackRate,
    },
    emission: { initialBlockReward: CONFIG.INITIAL_BLOCK_REWARD, epochDurationSec: CONFIG.EPOCH_DURATION_SEC, halvingPeriodEpochs: CONFIG.HALVING_PERIOD_EPOCHS, genesisTs: CONFIG.GENESIS_TS },
    settlementIntervalSec: CONFIG.SETTLEMENT_INTERVAL_SEC,
    decimals: CONFIG.DECIMALS,
    minReceiptTokens: CONFIG.MIN_RECEIPT_TOKENS,
    /* Реестр провайдеров (2.29.5). Отдаётся наружу, потому что PWA строит
     * по нему экран «Провайдеры» и фильтр моделей. Держать копию списка в
     * app.js значило бы иметь второй источник истины: новый провайдер
     * появлялся бы на сервере и оставался невидимым в интерфейсе.
     *
     * Ключей здесь нет и быть не может — реестр описывает ФОРМАТ ключа
     * (префикс), а не значение. Значение живёт только в браузере. */
    providers: publicProviders(),
  });
});

/* `/providers` — реестр отдельным адресом (2.29.9).
 *
 * Зачем он есть, если то же самое лежит в `/config.providers`: адрес
 * называется так, как его ищут. Человек, пишущий интеграцию, не обязан
 * знать, что реестр спрятан внутри конфига. Обе точки читают один
 * сериализатор выше, поэтому расхождения между ними невозможны по
 * построению, а не по обещанию. */
app.get('/providers', (_req, res) => {
  res.json({ providers: publicProviders() });
});

/* --- Epoch --- */
app.get('/epoch', (req, res) => {
  const epoch = req.query.epoch !== undefined ? Number(req.query.epoch) : epochIndex();
  const emissionTar = epochEmission(epoch);
  const st = epochState(dbx, epoch, emissionTar);
  const released = releasedFor(epoch, emissionTar);
  res.json({
    index: epoch,
    emissionTar: Number(emissionTar.toFixed(6)),
    releasedTar: released,
    distributedTar: Number(st.distributedTar.toFixed(6)),
    unclaimedTar: Number(Math.max(0, released - st.distributedTar).toFixed(6)),
    denominator: st.denominator,
  });
});

/* --- Wallet --- */
app.post('/wallet', (req, res) => {
  const body = req.body || {};
  /* 2.26.7: приватный ключ больше НЕ возвращается по HTTP.
   *
   * Раньше `res.json(w)` отдавал privateKeyPem открытым текстом — эндпоинт,
   * который любой мог дёрнуть без аутентификации, выдавал ключ подписи
   * только что созданного адреса. Утечки не было только потому, что клиента
   * у него нет; это не свойство безопасности, а совпадение.
   *
   * Практический след: ключ, сгенерированный сервером и оставленный на
   * сервере, бесполезен клиенту — подписывать им он не может. Поэтому
   * честный контракт: клиент генерирует пару У СЕБЯ и присылает публичную
   * часть. Адрес выводится из ключа, а не берётся из тела: иначе можно
   * объявить чужой ключ своим. */
  if (body.publicKeyPem !== undefined && body.publicKeyPem !== null) {
    const pem = String(body.publicKeyPem);
    let pub;
    try {
      pub = crypto.createPublicKey(pem);
    } catch (_e) {
      return res.status(400).json({
        error: 'BAD_PUBLIC_KEY',
        message: 'publicKeyPem должен быть SPKI PEM для Ed25519',
      });
    }
    if (pub.asymmetricKeyType !== 'ed25519') {
      return res.status(400).json({
        error: 'BAD_PUBLIC_KEY',
        message: `ожидался ed25519, получен ${pub.asymmetricKeyType}`,
      });
    }
    const address = '0x' + crypto.createHash('sha256')
      .update(pub.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 40);
    /* Приватного ключа у сервера нет и быть не должно: подпись целиком на
     * стороне клиента, сервер хранит только проверочный материал. */
    storeWallet({ address, publicKeyPem: pem, privateKeyPem: null });
    return res.json({ address, publicKeyPem: pem, keySource: 'client' });
  }

  const w = generateWallet();
  storeWallet(w); // создаёт и счёт с нулевым балансом
  res.json({
    address: w.address,
    publicKeyPem: w.publicKeyPem,
    keySource: 'server',
    /* Явно, а не молчанием: клиент должен понимать, ПОЧЕМУ он не может
     * подписать от этого адреса. Молчащее отсутствие поля читалось бы как
     * баг, а не как ограничение. */
    privateKeyHeldByServer: true,
    note: 'Приватный ключ не отдаётся по HTTP. Чтобы подписывать client_signature '
      + 'от этого адреса, сгенерируйте пару у себя и пришлите publicKeyPem в POST /wallet.',
  });
});

app.get('/wallets', (_req, res) => {
  res.json(all('SELECT address, createdAt FROM wallets').map(r => ({ address: r.address, createdAt: r.createdAt })));
});

function storeWallet(w) {
  run('INSERT OR IGNORE INTO wallets (address, publicKeyPem, privateKeyPem) VALUES (?, ?, ?)',
    [w.address, w.publicKeyPem, encryptSecret(w.privateKeyPem)]);
  /* Счёт создаётся вместе с кошельком, с нулём на балансе.
   * Раньше строка появлялась только при первом начислении: credit() игнорирует
   * нулевые суммы, поэтому даже "open"-проводка в POST /wallet ничего не
   * создавала. Свежий адрес не имел счёта, а /balance/<addr> отвечал 404 —
   * именно то, что видит новый пользователь, придя со своим вопросом. */
  run(`INSERT INTO balances (address, balanceTar, stakedTar, updatedAt) VALUES (?, 0, 0, ?)
       ON CONFLICT(address) DO NOTHING`, [w.address, new Date().toISOString()]);
  return w.address;
}

function loadPrivateKey(address) {
  const row = get('SELECT privateKeyPem FROM wallets WHERE address = ?', [address]);
  if (!row || !row.privateKeyPem) return null;
  return decryptSecret(row.privateKeyPem);
}

app.get('/balance/:address', (req, res) => {
  const b = get('SELECT address, balanceTar, stakedTar, reservedTar, updatedAt FROM balances WHERE address = ?', [req.params.address]);
  if (!b) return res.status(404).json({ error: 'Balance not found', address: req.params.address });
  res.json({
    ...b,
    balanceTar: Number(b.balanceTar.toFixed(6)),
    stakedTar: Number(b.stakedTar.toFixed(6)),
    /* Занято незавершёнными задачами. Отдаётся рядом с балансом, но НЕ
     * вычитается из него: balanceTar — это всё ещё деньги на счету, а
     * reservedTar — обещание под конкретную задачу. Смешать их значит либо
     * показать ложное списание, либо спрятать реальный остаток. */
    reservedTar: Number((b.reservedTar ?? 0).toFixed(6)),
    availableTar: Number(((b.balanceTar ?? 0) - (b.reservedTar ?? 0)).toFixed(6)),
  });
});

app.get('/balances', (_req, res) => {
  res.json(all('SELECT address, balanceTar, stakedTar, updatedAt FROM balances ORDER BY balanceTar DESC LIMIT 200')
    .map(b => ({ ...b, balanceTar: Number(b.balanceTar.toFixed(6)) })));
});

/* ===== Cross-Compute: замкнутый цикл $TAR по одному адресу =====
 *
 * Зачем отдельный эндпоинт, а не два запроса из браузера. Заработок лежит в
 * `work_receipts`, траты на внешние вызовы — в `tier6_calls`, и это разные
 * таблицы с разными ключами. Клиент мог бы сходить в /balances и /summary, но
 * там нет выборки по адресу: /summary агрегирует всю сеть, а /balance не знает
 * про заработок и траты вообще. Сложить ROI в браузере из кусков — значит
 * держать формулу в двух местах и получить два разных ROI при первой правке.
 *
 * ЧЕСТНО ПРО ПРИРОДУ ЧИСЕЛ:
 *   earnedTar  — из work_receipts, то есть реально выпущенные чеки воркера;
 *   spentTar   — из tier6_calls, то есть комиссии внешних вызовов, где этот
 *                адрес был ФАКТИЧЕСКИМ плательщиком (clientAddress = payer);
 *   netTar     — их разность. Это не «прибыль»: TAR не имеет рыночной цены,
 *                и подавать разность как доход было бы ложью. Подпись в UI
 *                говорит «сальдо», а не «прибыль».
 *
 * Если адреса нет ни в одной таблице — 200 с нулями, а не 404. Новое
 * устройство обязано увидеть виджет с нулями: 404 заставил бы клиент гадать,
 * «нет данных» это или «сломано».
 */
app.get('/cross-compute/:address', (req, res) => {
  const address = String(req.params.address || '').trim();
  if (!address) return res.status(400).json({ error: 'address is required' });

  const earned = get(
    `SELECT COALESCE(SUM(rewardTar), 0) AS s, COUNT(*) AS n, COALESCE(SUM(cwu), 0) AS cwu
       FROM work_receipts WHERE workerAddress = ?`, [address]);
  const spent = get(
    `SELECT COALESCE(SUM(feeGrossTar), 0) AS s, COUNT(*) AS n
       FROM tier6_calls WHERE clientAddress = ?`, [address]);

  /* Потраченное на сеть отдельно от внешних вызовов: комиссия локального
   * инференса уходит в тот же цикл, но из другой таблицы (ledger_txs, kind
   * 'spend'). Без этого слагаемого виджет показывал бы траты только за
   * облако и завышал сальдо ровно на комиссию сети. */
  const networkSpend = get(
    /* Оба вида списания: 'spend' (обычная оплата) и 'utilization' (оплата
     * из баланса TAR по льготной ставке). Учитывать только 'spend' значило
     * бы показывать ноль трат клиенту, который платит токеном — то есть
     * ровно тому, ради кого утилизация и вводилась. */
    `SELECT COALESCE(SUM(amountTar), 0) AS s, COUNT(*) AS n
       FROM ledger_txs WHERE fromAddress = ? AND kind IN ('spend', 'utilization')`, [address]);

  const earnedTar = round(Number(earned.s));
  const cloudTar = round(Number(spent.s));
  const networkTar = round(Number(networkSpend.s));
  const spentTar = round(cloudTar + networkTar);

  res.json({
    address,
    earnedTar,
    spentTar,
    /* Раздельно, чтобы подпись в UI могла назвать источник: «облако» и
     * «сеть» — разные вещи для человека, решившего подключить свой ПК. */
    breakdown: { cloudTar, networkTar },
    netTar: round(earnedTar - spentTar),
    receipts: Number(earned.n),
    tier6Calls: Number(spent.n),
    networkCalls: Number(networkSpend.n),
    cwu: round(Number(earned.cwu)),
    /* Курс локальный: TAR не торгуется, поэтому пересчёт в деньги был бы
     * выдумкой. Отдаём только TAR и единицу работы. */
    unit: 'TAR',
  });
});

/* ===== Faucet =====
 * Зачем он существует: после 2.12.1 Tier 6 требует баланс (402 на пустом
 * кошельке). Публичного пополнения нет, поэтому новый PWA не мог
 * сделать ни одного вызова. Faucet — единственный вход в демо.
 *
 * ЧЕСТНО ПРО ЭМИССИЮ: здесь деньги создаются. Раньше это происходило
 * молча и на каждом вызове (funded_by: emission). Теперь — один раз на
 * адрес, фиксированной суммой и с отдельным полем faucetEmission в
 * /health, чтобы напечатанное нельзя было принять за заработанное.
 */
const FAUCET_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

/* ===== ipHash: потолок выдач с одного IP =====
 * Не plain sha256: полный IPv4 — это 2^32 адресов, такой перебор
 * поднимается на ноутбуке за минуты, и колонка `ipHash` превратилась бы
 * в открытый журнал «кто откуда заходил». HMAC на секрете из
 * SECRETS_DIR делает перебор бессмысленным без самого секрета.
 *
 * Секрет создаётся лениво и лежит на диске рядом с master.key, а не в
 * БД: дамп базы без файла секретов не даёт восстановить адреса.
 * Ротация этого ключа = все старые хеши перестают совпадать с новыми,
 * то есть лимит обнуляется. Это осознанно и задокументировано. */
let _faucetIpSecret = null;
function faucetIpSecret() {
  if (!_faucetIpSecret) _faucetIpSecret = loadOrCreateSecret('faucet-ip.key');
  return _faucetIpSecret;
}

/* Нормализация перед хешированием. Один и тот же клиент приходит то как
 * `::ffff:127.0.0.1`, то как `127.0.0.1` — без схлопывания это два разных
 * хеша, и лимит обходится сменой семейства адресов на том же сокете. */
function normalizeIp(ip) {
  const s = String(ip || '').trim();
  if (!s) return '';
  if (s.startsWith('::ffff:') && s.includes('.')) return s.slice(7);
  return s;
}

function faucetIpHash(req) {
  const ip = normalizeIp(req.ip || req.socket?.remoteAddress || '');
  /* Пустой IP — не повод пропускать проверку и не повод блокировать:
   * возвращаем null, и такие выдачи в лимит не идут. Иначе один сбой
   * определения адреса заблокировал бы faucet всем сразу. */
  if (!ip) return null;
  return crypto.createHmac('sha256', faucetIpSecret()).update(ip).digest('hex');
}

/* Сколько выдач уже ушло на этот IP. NULL-строки (выдачи до 2.12.3)
 * не считаются: их IP неизвестен. */
function faucetClaimsFromIp(ipHash) {
  if (!ipHash) return 0;
  const row = get('SELECT COUNT(*) AS c FROM faucet_claims WHERE ipHash = ?', [ipHash]);
  return Number(row?.c || 0);
}

function faucetState(address) {
  const row = get('SELECT amountTar, claimedAt FROM faucet_claims WHERE address = ?', [address]);
  return row
    ? { claimed: true, amountTar: Number(row.amountTar.toFixed(6)), claimedAt: row.claimedAt }
    : { claimed: false, amountTar: FAUCET.AMOUNT_TAR };
}

app.post('/faucet/claim', (req, res) => {
  const raw = String((req.body || {}).address || '').trim();
  if (!FAUCET_ADDR_RE.test(raw)) {
    return res.status(400).json({
      error: 'invalid_address',
      message: 'Нужен адрес вида 0x + 40 hex-символов',
    });
  }
  /* Приводим к нижнему регистру: checksum-форма и строчная — один и тот
   * же адрес. Без нормализации один кошелёк получил бы faucet дважды,
   * просто записав адрес в другом регистре. */
  const address = raw.toLowerCase();

  const before = faucetState(address);
  if (before.claimed) {
    return res.status(400).json({
      error: 'ALREADY_CLAIMED',
      message: `Faucet уже получен этим адресом ${before.claimedAt}`,
      claimedAt: before.claimedAt,
      amountTar: before.amountTar,
      balanceTar: Number((get('SELECT balanceTar FROM balances WHERE address = ?', [address])?.balanceTar ?? 0).toFixed(6)),
    });
  }

  /* Потолок на IP. Проверка стоит здесь, а не в начале обработчика:
   * сначала отсекается уже получавший адрес (ALREADY_CLAIMED), и только
   * потом IP — иначе человек, который повторно жмёт кнопку с того же IP,
   * получал бы IP_LIMIT_REACHED вместо честного «вы уже получали».
   *
   * Между COUNT и INSERT есть окно, в котором параллельные заявки с
   * одного IP могли бы пройти обе. Закрывает его то, что оба запроса
   * идут в одной транзакции с BEGIN IMMEDIATE: вторая ждёт коммита
   * первой и COUNT уже видит её строку. */
  const ipHash = faucetIpHash(req);

  const amount = FAUCET.AMOUNT_TAR;
  try {
    /* Одна транзакция на всё: проверка лимита, отметка о выдаче и
     * начисление. Если credit упадёт, откатится всё — иначе адрес
     * остался бы с записью «получил», но без денег, и не смог бы
     * получить повторно. */
    const limitHit = tx(() => {
      if (FAUCET.IP_LIMIT > 0 && faucetClaimsFromIp(ipHash) >= FAUCET.IP_LIMIT) {
        return faucetClaimsFromIp(ipHash);
      }
      run('INSERT INTO faucet_claims (address, amountTar, claimedAt, ipHash) VALUES (?, ?, ?, ?)',
        [address, round(amount), new Date().toISOString(), ipHash]);
      credit(address, amount, 'faucet', null, null);
      return null;
    });

    if (limitHit !== null) {
      return res.status(400).json({
        error: 'IP_LIMIT_REACHED',
        message: `С этого IP уже выдано ${FAUCET.IP_LIMIT} TAR-фаусетов`,
        limit: FAUCET.IP_LIMIT,
        claimed: limitHit,
      });
    }
  } catch (e) {
    /* Гонка двух одновременных заявок: обе прошли SELECT, вторая упала
     * на PK. Это не ошибка сервера, а тот же отказ, что и выше. */
    if (/UNIQUE|PRIMARY KEY/i.test(String(e.message))) {
      return res.status(400).json({
        error: 'ALREADY_CLAIMED',
        message: 'Faucet уже получен этим адресом',
      });
    }
    return res.status(500).json({ error: 'faucet_failed', message: e.message });
  }

  const bal = get('SELECT balanceTar FROM balances WHERE address = ?', [address]);
  res.json({
    ok: true,
    address,
    creditedTar: round(amount),
    balanceTar: Number((bal?.balanceTar ?? 0).toFixed(6)),
    /* Прямо в ответе: эти деньги напечатаны, а не заработаны. */
    emission: true,
  });
});

/* Состояние без записи: PWA надо знать до нажатия, показывать ли кнопку. */
app.get('/faucet/status/:address', (req, res) => {
  const address = String(req.params.address || '').toLowerCase();
  if (!FAUCET_ADDR_RE.test(address)) {
    return res.status(400).json({ error: 'invalid_address' });
  }
  res.json({ address, ...faucetState(address) });
});

/* ===== Клейм старого баланса (Faucet Migration) =====
 *
 * ЗАЧЕМ: до появления настоящих ключей в PWA адрес выводился как 20 случайных
 * байт, и приватного ключа к нему не существовало. Демо-начисления на таких
 * адресах остались бы навсегда недоступными. Этот обработчик переносит их
 * на новый адрес с ключом.
 *
 * ПОЧЕМУ НУЖНА ПОДПИСЬ, ХОТЯ ДИРЕКТИВА ЕЁ НЕ ТРЕБОВАЛА: без неё любой, кто
 * впишет чужой старый адрес, уводит чужой баланс себе. Старый адрес не может
 * доказать владение — ключа у него нет по определению. Поэтому доказывает
 * НОВЫЙ адрес: владелец аккаунта подписывает «migrate:<новый>:<старый>:<nonce>»
 * своим ключом. Это подтверждает, что получатель — реальный аккаунт, и не даёт
 * подделать клейм с чужого имени. Защита чужого старого адреса остаётся
 * неполной: проверить, что старый кошелёк «его», технически нельзя. Поэтому
 * ниже стоит запрет на перенос адресов, у которых есть ключ или регистрация
 * в tar_id — то есть живых аккаунтов, а не осиротевших демо-начислений.
 */

/* Сколько лежит на старом адресе и можно ли его вообще клеймить. Без записи,
 * как /faucet/status: PWA надо решить до нажатия, показывать ли кнопку. */
function migrationState(oldAddress) {
  const bal = get('SELECT balanceTar FROM balances WHERE address = ?', [oldAddress]);
  const balanceTar = Number((bal?.balanceTar ?? 0).toFixed(6));
  const claimed = get('SELECT newAddress, amountTar, claimedAt FROM balance_migrations WHERE oldAddress = ?', [oldAddress]);
  const hasKey = !!get('SELECT 1 AS ok FROM wallets WHERE address = ? AND publicKeyPem IS NOT NULL', [oldAddress]);
  const registered = !!get('SELECT 1 AS ok FROM tar_id WHERE address = ?', [oldAddress]);
  const linked = get('SELECT ownerAddress FROM device_links WHERE lower(deviceAddress) = ? LIMIT 1', [oldAddress]);
  return {
    oldAddress,
    balanceTar,
    claimed: !!claimed,
    claimedTo: claimed ? claimed.newAddress : null,
    claimedAt: claimed ? claimed.claimedAt : null,
    /* Сумма именно из записи о клейме, а не с баланса: баланс старого
     * адреса после переноса равен нулю, и по нему историю не прочитать. */
    claimedTar: claimed ? Number(Number(claimed.amountTar).toFixed(6)) : null,
    /* Причина, по которой перенос закрыт, названа заранее — чтобы PWA
     * объясняла отказ, а не показывала кнопку, которая потом упадёт. */
    blockedReason: claimed ? 'ALREADY_MIGRATED'
      : hasKey ? 'OLD_HAS_KEY'
      : registered ? 'OLD_IS_ACCOUNT'
      : linked ? 'OLD_IS_DEVICE'
      : balanceTar > 0 ? null : 'NOTHING_TO_MIGRATE',
  };
}

app.get('/migrate/status/:oldAddress', (req, res) => {
  const oldAddress = String(req.params.oldAddress || '').trim().toLowerCase();
  if (!FAUCET_ADDR_RE.test(oldAddress)) {
    return res.status(400).json({ error: 'invalid_address', message: 'Нужен адрес вида 0x + 40 hex-символов' });
  }
  const st = migrationState(oldAddress);
  res.json({ ...st, claimable: st.blockedReason === null });
});

app.post('/migrate/claim', (req, res) => {
  const body = req.body || {};
  const oldAddress = String(body.oldAddress || '').trim().toLowerCase();
  const newAddress = String(body.newAddress || '').trim().toLowerCase();

  if (!FAUCET_ADDR_RE.test(oldAddress)) {
    return res.status(400).json({ error: 'invalid_address', message: 'oldAddress: нужен адрес вида 0x + 40 hex-символов' });
  }
  if (!FAUCET_ADDR_RE.test(newAddress)) {
    return res.status(400).json({ error: 'invalid_address', message: 'newAddress: нужен адрес вида 0x + 40 hex-символов' });
  }
  if (oldAddress === newAddress) {
    /* Перенос на самого себя — не ошибка ввода, а способ обойти потолок:
     * сюда бы вписали любой живой адрес и переписали ему баланс. */
    return res.status(400).json({
      error: 'SAME_ADDRESS',
      message: 'oldAddress и newAddress совпадают — нужен два разных адреса',
    });
  }

  /* Подпись проверяется ДО чтения баланса: иначе коды ответа служили бы
   * разведкой того, у каких адресов есть деньги. Тот же scope-приём, что у
   * привязки устройств: перехваченная подпись 'migrate' не подходит ни для
   * link, ни для unlink. */
  const auth = checkLinkSignature({ scope: 'migrate', owner: newAddress, device: oldAddress, body });
  if (!auth.ok) {
    return res.status(auth.status).json({
      error: auth.code,
      detail: auth.detail,
      ...(auth.payload ? { payload: auth.payload } : {}),
    });
  }

  const st = migrationState(oldAddress);
  if (st.blockedReason === 'ALREADY_MIGRATED') {
    return res.status(409).json({
      error: 'ALREADY_MIGRATED',
      message: `баланс этого адреса уже перенесён на ${st.claimedTo} (${st.claimedAt})`,
      newAddress: st.claimedTo,
      amountTar: st.claimedTar ?? undefined,
    });
  }
  if (st.blockedReason === 'OLD_HAS_KEY') {
    /* У адреса есть публичный ключ — это живой аккаунт, а не осиротевшее
     * демо-начисление. Перенос отсюда был бы кражей с работающего кошелька. */
    return res.status(403).json({
      error: 'OLD_HAS_KEY',
      message: 'у старого адреса есть ключ: он живой, а не осиротевший — перенос с него закрыт',
    });
  }
  if (st.blockedReason === 'OLD_IS_ACCOUNT') {
    return res.status(403).json({
      error: 'OLD_IS_ACCOUNT',
      message: 'старый адрес зарегистрирован в TarNet ID — перенос с живого аккаунта закрыт',
    });
  }
  if (st.blockedReason === 'OLD_IS_DEVICE') {
    /* Устройство, привязанное к другому аккаунту. Перенос увёл бы его
     * заработок мимо владельца. */
    return res.status(403).json({
      error: 'OLD_IS_DEVICE',
      message: 'этот адрес — устройство, привязанное к аккаунту; переносите его заработок через привязку, а не клеймом',
    });
  }
  if (st.blockedReason === 'NOTHING_TO_MIGRATE') {
    return res.status(400).json({
      error: 'NOTHING_TO_MIGRATE',
      message: 'на старом адресе нет положительного баланса',
      balanceTar: 0,
    });
  }

  const amount = st.balanceTar;

  /* Одна транзакция: списание со старого, зачисление на новый и запись
   * о клейме. Если любой шаг упадёт, откатится всё — иначе адрес остался
   * бы с записью «перенесён», но без денег, и его уже нельзя было бы клеймить.
   *
   * ОДНА строка в ledger_txs, а не две. Пара debit+credit дала бы две строки
   * «old → new» на одну и ту же сумму, и любой расчёт (SUM(to) − SUM(from))
   * посчитал бы перенос дважды — ровно тот же дефект, что был у burn с
   * плательщиком, найденный 28.10.
   */
  let txHash;
  try {
    txHash = tx(() => {
      /* Перечитываем баланс внутри транзакции: между проверкой и списанием
       * мог пройти запрос, и опираться на ранее прочитанное число нельзя. */
      const fresh = get('SELECT balanceTar FROM balances WHERE address = ?', [oldAddress]);
      const have = Number(fresh?.balanceTar ?? 0);
      if (!(have > 0)) {
        const e = new Error('NOTHING_TO_MIGRATE');
        e.code = 'NOTHING_TO_MIGRATE';
        throw e;
      }
      const move = round(have);
      const now = new Date().toISOString();
      const hash = '0x' + crypto.randomBytes(32).toString('hex');

      run('UPDATE balances SET balanceTar = 0, updatedAt = ? WHERE address = ?', [now, oldAddress]);
      run(`INSERT INTO balances (address, balanceTar, stakedTar, updatedAt) VALUES (?, ?, 0, ?)
           ON CONFLICT(address) DO UPDATE SET balanceTar = balanceTar + excluded.balanceTar, updatedAt = excluded.updatedAt`,
        [newAddress, move, now]);
      run('INSERT INTO ledger_txs (txHash, actionId, kind, fromAddress, toAddress, amountTar) VALUES (?, ?, ?, ?, ?, ?)',
        [hash, null, 'migrate', oldAddress, newAddress, move]);
      run('INSERT INTO balance_migrations (oldAddress, newAddress, amountTar, txHash, claimedAt) VALUES (?, ?, ?, ?, ?)',
        [oldAddress, newAddress, move, hash, now]);
      return hash;
    });
  } catch (e) {
    if (e.code === 'NOTHING_TO_MIGRATE') {
      return res.status(400).json({ error: 'NOTHING_TO_MIGRATE', message: 'на старом адресе нет положительного баланса' });
    }
    /* Гонка двух одновременных клеймов: оба прошли проверку, второй упал
     * на PRIMARY KEY. Это не ошибка сервера, а тот же отказ. */
    if (/UNIQUE|PRIMARY KEY/i.test(String(e.message))) {
      return res.status(409).json({ error: 'ALREADY_MIGRATED', message: 'баланс этого адреса уже перенесён' });
    }
    return res.status(500).json({ error: 'migration_failed', message: e.message });
  }

  const after = get('SELECT balanceTar FROM balances WHERE address = ?', [newAddress]);
  res.json({
    ok: true,
    oldAddress,
    newAddress,
    migratedTar: amount,
    newBalanceTar: Number((after?.balanceTar ?? 0).toFixed(6)),
    txHash,
  });
});

/* ===== TarNet ID =====
 * Два пути регистрации, и разница между ними принципиальна:
 *
 *  1. { pubkey }            — ПРАВИЛЬНЫЙ путь. Клиент выводит ключи у себя из
 *                             seed-фразы и присылает только публичный ключ.
 *                             Сервер никогда не видит мастер-энтропию.
 *  2. { masterEntropy }     — путь стенда/отладки: вывод происходит на сервере.
 *                             Ответ помечается serverDerived: true, чтобы это
 *                             нельзя было принять за штатный режим. В бою
 *                             энтропия на сервер уходить не должна.
 */
app.post('/id/register', (req, res) => {
  const body = req.body || {};
  const now = new Date().toISOString();

  let rawPub;
  let serverDerived = false;
  let keys = null;

  try {
    if (typeof body.pubkey === 'string' && body.pubkey.length) {
      rawPub = tarIdentity.normalizePubkey(body.pubkey);
    } else if (typeof body.masterEntropy === 'string' && body.masterEntropy.length) {
      keys = tarIdentity.deriveTarNetKeys(body.masterEntropy);
      rawPub = keys.wallet.pub;
      serverDerived = true;
    } else {
      return res.status(400).json({
        error: 'pubkey or masterEntropy required',
        hint: 'prefer pubkey: entropy must stay on the device',
      });
    }
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  const pubkeyHex = Buffer.from(rawPub).toString('hex');
  const address = tarIdentity.addressFromRawPubkey(rawPub);

  const existing = get('SELECT address, pubkey, device_id, createdAt FROM tar_id WHERE pubkey = ?', [pubkeyHex]);
  if (existing) {
    run('UPDATE tar_id SET lastSeenAt = ? WHERE address = ?', [now, existing.address]);
    return res.json({
      ok: true,
      created: false,
      address: existing.address,
      pubkey: pubkeyHex,
      deviceId: existing.device_id,
      serverDerived,
    });
  }

  /* Кошелёк и счёт создаём через общие помощники: адрес посчитан той же
   * формулой, поэтому приватный ключ ложится в wallets, а баланс — в balances.
   * Публичный/приватный ключ в PEM нужен, чтобы старые эндпоинты (подпись
   * чеков, client_signature) работали с TarNet ID без изменений. */
  const publicKeyPem = tarIdentity.rawPubToPem(rawPub);
  const privateKeyPem = keys ? tarIdentity.seedToPem(keys.wallet.priv) : null;

  run('INSERT OR IGNORE INTO wallets (address, publicKeyPem, privateKeyPem) VALUES (?, ?, ?)',
    [address, publicKeyPem, privateKeyPem ? encryptSecret(privateKeyPem) : null]);
  run(`INSERT INTO balances (address, balanceTar, stakedTar, updatedAt) VALUES (?, 0, 0, ?)
       ON CONFLICT(address) DO NOTHING`, [address, now]);

  const deviceId = keys ? keys.deviceId : null;
  run('INSERT INTO tar_id (address, pubkey, device_id, createdAt, lastSeenAt) VALUES (?, ?, ?, ?, ?)',
    [address, pubkeyHex, deviceId, now, now]);

  /* Приватные ключи на диск — только если вывод был серверным. При регистрации
   * по pubkey секретов у сервера нет вовсе, и это правильно. */
  if (keys) {
    try {
      tarIdentity.saveIdentity(address, keys, MASTER_KEY, SECRETS_DIR);
    } catch (e) {
      console.error('[id] не удалось сохранить ключи на диск:', e.message);
    }
  }

  res.json({
    ok: true,
    created: true,
    address,
    pubkey: pubkeyHex,
    deviceId,
    serverDerived,
    warning: serverDerived
      ? 'entropy was sent to the server; derive keys on the device in production'
      : undefined,
  });
});

app.get('/id/:pubkey/balance', (req, res) => {
  let raw;
  try {
    raw = tarIdentity.normalizePubkey(req.params.pubkey);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  const address = tarIdentity.addressFromRawPubkey(raw);
  const b = get('SELECT address, balanceTar, stakedTar, updatedAt FROM balances WHERE address = ?', [address]);
  const idRow = get('SELECT address, device_id, createdAt FROM tar_id WHERE address = ?', [address]);

  if (!b && !idRow) {
    return res.status(404).json({ error: 'TarNet ID not found', address });
  }
  res.json({
    address,
    pubkey: req.params.pubkey.toLowerCase(),
    deviceId: idRow ? idRow.device_id : null,
    registeredAt: idRow ? idRow.createdAt : null,
    balanceTar: b ? Number(b.balanceTar.toFixed(6)) : 0,
    stakedTar: b ? Number(b.stakedTar.toFixed(6)) : 0,
    updatedAt: b ? b.updatedAt : null,
  });
});

/* ===== Device Pairing: привязка существующего ПК к TarNet ID =====
 *
 * ЗАЧЕМ: человек запустил воркер без адреса (или файл устарел), воркер
 * создал СВОЙ кошелёк, работа считается, а PWA пишет «ваш ПК не среди них».
 * Раньше единственным выходом было переустанавливать воркер. Здесь адрес
 * уже работающего ПК просто привязывается к аккаунту.
 *
 * ЧЕГО ЭТОТ ЭНДПОИНТ НЕ ДЕЛАЕТ: он не переводит деньги и не сливает балансы.
 * Баланс ПК остаётся на адресе ПК — меняется только ответ на вопрос «моё ли
 * это устройство». Перевод средств между кошельками без приватного ключа
 * невозможен, и делать вид, что привязка это умеет, было бы обманом.
 */
/* ===== Подпись привязки устройства =====
 * Каноническая строка фиксирована и повторяется на клиенте дословно:
 *   <scope>:<ownerAddress>:<deviceAddress>:<nonce>
 * где scope = 'link' для POST и 'unlink' для DELETE. Разные scope не дают
 * переиспользовать подпись от привязки для отвязки чужого устройства.
 *
 * Возвращает {ok, status, code, detail}. ok=true — можно продолжать. */
const LINK_NONCE_TTL_MS = 10 * 60 * 1000;
const LINK_NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/;

function checkLinkSignature({ scope, owner, device, body }) {
  const sig = body?.signature ?? body?.linkSignature;
  const nonce = String(body?.nonce ?? '').trim();

  if (!sig || !nonce) {
    return {
      ok: false, status: 400, code: 'SIGNATURE_REQUIRED',
      detail: 'нужны поля signature и nonce: без подписи владельца привязка не принимается',
    };
  }
  if (!LINK_NONCE_RE.test(nonce)) {
    return {
      ok: false, status: 400, code: 'NONCE_INVALID',
      detail: 'nonce: 8–128 символов из [A-Za-z0-9_-]',
    };
  }

  const w = get('SELECT publicKeyPem FROM wallets WHERE address = ?', [owner]);
  if (!w || !w.publicKeyPem) {
    /* Нет ключа — нечем проверить. Отказываем, а не пропускаем: иначе
     * обходом проверки стало бы «не регистрировать публичный ключ». */
    return {
      ok: false, status: 403, code: 'DEVICE_NOT_OWNED',
      detail: 'у адреса владельца нет публичного ключа: сначала POST /id/register',
    };
  }

  const payload = [scope, owner, device, nonce].join(':');
  if (!verifyPayload(payload, String(sig), w.publicKeyPem)) {
    return {
      ok: false, status: 403, code: 'DEVICE_NOT_OWNED', payload,
      detail: 'подпись не сходится с публичным ключом владельца',
    };
  }

  /* Nonce гасим ПОСЛЕ проверки подписи: иначе мусорный запрос сжигал бы
   * честный nonce и мешал настоящему владельцу привязать устройство. */
  const now = Date.now();
  run('DELETE FROM device_link_nonces WHERE usedAt < ?', [now - LINK_NONCE_TTL_MS]);
  try {
    run(`INSERT INTO device_link_nonces (nonce, scope, ownerAddress, usedAt)
         VALUES (?, ?, ?, ?)`, [nonce, scope, owner, now]);
  } catch (_e) {
    return {
      ok: false, status: 409, code: 'NONCE_REUSED', payload,
      detail: 'этот nonce уже использован: подпись одноразовая',
    };
  }
  return { ok: true, payload };
}

/* ===== Короткие коды привязки (2.18.0) =====
 *
 * Две операции, и ни одна из них не отдаёт владение:
 *   POST /devices/link-code  — ВЛАДЕЛЕЦ выпускает код (подпись владельца)
 *   POST /devices/link/claim — ПК гасит код (подпись ПК своим ключом)
 *
 * Почему нужны обе подписи. Код из шести цифр — 10^6 вариантов; одной
 * подписи ПК хватило бы, чтобы любой запустивший воркер привязал свой ПК
 * к чужому аккаунту, а `tier6PayerChain` разрешает устройству тратить
 * баланс владельцев. Вместе с подписью владельца код перестаёт быть
 * секретом доступа и становится мандатом: его нельзя ни угадать (нет
 * выпуска), ни переиспользовать (consumedAt), ни перебрать (attempts). */
const LINK_CODE_TTL_MS = 5 * 60 * 1000;
const LINK_CODE_MAX_ATTEMPTS = 5;

/* Выпуск кода. Только владелец аккаунта: подпись над
 * `link-code:<owner>:<nonce>`. Подпись ПК здесь не нужна — она понадобится
 * при погашении, и требовать её дважды значило бы заставлять человека
 * держать окно воркера открытым до самого конца. */
app.post('/devices/link-code', (req, res) => {
  const body = req.body || {};
  const owner = String(body.ownerAddress || '').trim().toLowerCase();
  const sig = body.signature ?? body.linkSignature;
  const nonce = String(body.nonce ?? '').trim();

  if (!INSTALL_ADDR_RE.test(owner)) {
    return res.status(400).json({ error: 'ownerAddress invalid' });
  }
  if (!sig || !nonce || !LINK_NONCE_RE.test(nonce)) {
    return res.status(400).json({
      error: 'SIGNATURE_REQUIRED',
      detail: 'нужны signature и nonce (8–128 символов [A-Za-z0-9_-]): код выпускает только владелец',
    });
  }

  const w = get('SELECT publicKeyPem FROM wallets WHERE address = ?', [owner]);
  if (!w || !w.publicKeyPem) {
    return res.status(403).json({
      error: 'DEVICE_NOT_OWNED',
      detail: 'у адреса владельца нет публичного ключа: сначала POST /id/register',
    });
  }

  const payload = ['link-code', owner, nonce].join(':');
  if (!verifyPayload(payload, String(sig), w.publicKeyPem)) {
    return res.status(403).json({ error: 'DEVICE_NOT_OWNED', detail: 'подпись не сходится с ключом владельца', payload });
  }

  const now = Date.now();
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');

  /* Один живой код на аккаунт. Иначе на экране висели бы три кода, и
   * человек не мог бы сказать, какой из них гасить. Старые гасим здесь же. */
  const created = tx(() => {
    run('DELETE FROM device_link_codes WHERE ownerAddress = ? AND consumedAt IS NULL', [owner]);
    run('DELETE FROM device_link_codes WHERE expiresAt < ?', [now - LINK_CODE_TTL_MS]);
    run(`INSERT INTO device_link_codes (code, ownerAddress, createdAt, expiresAt, attempts)
         VALUES (?, ?, ?, ?, 0)`, [code, owner, now, now + LINK_CODE_TTL_MS]);
    return true;
  });

  res.json({
    ok: true, code,
    ownerAddress: owner,
    expiresAt: now + LINK_CODE_TTL_MS,
    ttlSeconds: Math.floor(LINK_CODE_TTL_MS / 1000),
    note: created
      ? 'Введите этот код в окне воркера на ПК. Код одноразовый и живёт 5 минут.'
      : undefined,
  });
});

/* Погашение кода ПК. Подпись — ключом ПК над `link-claim:<device>:<code>:<nonce>`:
 * код входит в строку, поэтому подпись, снятая для одного кода, не подойдёт
 * к другому. Ключ ПК берём из `ws_worker_auth`: это TOFU-ключ из живого
 * handshake, единственный, который у сервера вообще есть для воркера. */
app.post('/devices/link/claim', (req, res) => {
  const body = req.body || {};
  const device = String(body.deviceAddress || '').trim().toLowerCase();
  const code = String(body.code ?? '').trim();
  const sig = body.signature ?? body.linkSignature;
  const nonce = String(body.nonce ?? '').trim();

  if (!INSTALL_ADDR_RE.test(device)) {
    return res.status(400).json({ error: 'deviceAddress invalid' });
  }
  if (!/^[0-9]{6}$/.test(code)) {
    return res.status(400).json({ error: 'CODE_INVALID', detail: 'код — ровно 6 цифр' });
  }
  if (!sig || !nonce || !LINK_NONCE_RE.test(nonce)) {
    return res.status(400).json({
      error: 'SIGNATURE_REQUIRED',
      detail: 'нужны signature и nonce: код гасится только с подписью ПК',
    });
  }

  const wk = get('SELECT pubkeyHex FROM ws_worker_auth WHERE LOWER(workerAddress) = ? LIMIT 1', [device]);
  if (!wk || !wk.pubkeyHex) {
    return res.status(403).json({
      error: 'DEVICE_KEY_UNKNOWN',
      detail: 'у этого адреса нет привязанного ключа: сначала POST /worker/handshake или WS-handshake',
    });
  }

  const payload = ['link-claim', device, code, nonce].join(':');
  const pem = tarIdentity.rawPubToPem(Buffer.from(String(wk.pubkeyHex), 'hex'));
  if (!verifyPayload(payload, String(sig), pem)) {
    return res.status(403).json({ error: 'DEVICE_NOT_OWNED', detail: 'подпись не сходится с ключом ПК', payload });
  }

  const now = Date.now();

  /* Вся проверка и расход кода — в одной транзакции с BEGIN IMMEDIATE.
   * Разнесённые на два запроса COUNT и UPDATE дали бы двум одновременным
   * погашениям обоим пройти проверку attempts, то есть счётчик перебора
   * не работал бы именно тогда, когда он нужен. */
  const outcome = tx(() => {
    const row = get('SELECT * FROM device_link_codes WHERE code = ?', [code]);
    if (!row) {
      return { status: 404, error: 'CODE_NOT_FOUND', detail: 'такого кода нет или он уже погашен' };
    }
    if (row.ownerAddress === device) {
      return { status: 400, error: 'SAME_ADDRESS', detail: 'адрес ПК совпадает с адресом аккаунта' };
    }
    if (row.consumedAt) {
      return { status: 409, error: 'CODE_ALREADY_USED', detail: 'этот код уже использован: выпустите новый' };
    }
    if (Number(row.expiresAt) < now) {
      return { status: 410, error: 'CODE_EXPIRED', detail: 'код истёк: выпустите новый в приложении' };
    }
    if (Number(row.attempts) >= LINK_CODE_MAX_ATTEMPTS) {
      return { status: 429, error: 'CODE_EXHAUSTED', detail: 'слишком много попыток: выпустите новый код' };
    }

    /* Устройство должно быть известно сети — иначе привязка несуществующего
     * адреса даёт зелёную строку над пустотой, ровно как в /devices/link. */
    const seen = get('SELECT 1 AS ok FROM worker_presence WHERE lower(workerAddress) = ?', [device])
      || get('SELECT 1 AS ok FROM work_receipts WHERE lower(workerAddress) = ? LIMIT 1', [device])
      || get('SELECT 1 AS ok FROM nodes WHERE lower(address) = ?', [device]);
    if (!seen) {
      run('UPDATE device_link_codes SET attempts = attempts + 1 WHERE code = ?', [code]);
      return {
        status: 404, error: 'DEVICE_UNKNOWN',
        detail: 'этот адрес ещё не появлялся в сети: запустите воркер и повторите',
      };
    }

    run('UPDATE device_link_codes SET consumedAt = ? WHERE code = ?', [now, code]);
    const prev = get(`SELECT createdAt FROM device_links
                      WHERE ownerAddress = ? AND deviceAddress = ?`, [row.ownerAddress, device]);
    const stamp = new Date(now).toISOString();
    if (!prev) {
      run(`INSERT INTO device_links (ownerAddress, deviceAddress, createdAt)
           VALUES (?, ?, ?)`, [row.ownerAddress, device, stamp]);
    }
    return {
      ok: true, ownerAddress: row.ownerAddress, deviceAddress: device,
      linkedAt: prev ? prev.createdAt : stamp, created: !prev,
    };
  });

  if (!outcome.ok) return res.status(outcome.status).json(outcome);
  res.json(outcome);
});

app.post('/devices/link', (req, res) => {
  const body = req.body || {};  const owner = String(body.ownerAddress || '').trim().toLowerCase();
  const device = String(body.deviceAddress || '').trim().toLowerCase();

  if (!INSTALL_ADDR_RE.test(owner)) {
    return res.status(400).json({
      error: 'ownerAddress invalid',
      detail: 'адрес аккаунта: 0x и ровно 40 hex-символов',
    });
  }
  if (!INSTALL_ADDR_RE.test(device)) {
    return res.status(400).json({
      error: 'deviceAddress invalid',
      detail: 'адрес ПК: 0x и ровно 40 hex-символов',
    });
  }
  if (owner === device) {
    /* Привязка устройства к самому себе бессмысленна и, что важнее, маскирует
     * ошибку ввода: человек вставил свой же адрес и ждёт, что появится ПК. */
    return res.status(400).json({
      error: 'SAME_ADDRESS',
      detail: 'адрес ПК совпадает с адресом аккаунта — вставьте адрес ПК, а не телефона',
    });
  }

  /* Проверка владения — ДО поиска устройства в сети. Порядок принципиален:
   * если сначала отвечать 404 DEVICE_UNKNOWN, то чужой человек по коду ответа
   * узнаёт, какие адреса вообще существуют. Аутентификация идёт первой. */
  const auth = checkLinkSignature({ scope: 'link', owner, device, body });
  if (!auth.ok) {
    return res.status(auth.status).json({
      error: auth.code,
      detail: auth.detail,
      ...(auth.payload ? { payload: auth.payload } : {}),
    });
  }

  /* Устройство должно быть известно сети: привязка несуществующего адреса
   * дала бы зелёный баннер над пустотой. Требуем след — присутствие воркера
   * или хотя бы один чек. */
  const seen = get('SELECT 1 AS ok FROM worker_presence WHERE lower(workerAddress) = ?', [device])
    || get('SELECT 1 AS ok FROM work_receipts WHERE lower(workerAddress) = ? LIMIT 1', [device])
    || get('SELECT 1 AS ok FROM nodes WHERE lower(address) = ?', [device]);

  if (!seen) {
    return res.status(404).json({
      error: 'DEVICE_UNKNOWN',
      detail: 'этот адрес ещё не появлялся в сети: запустите воркер и повторите',
      deviceAddress: device,
    });
  }

  /* Существование проверяем ДО вставки, а не после по сравнению дат:
   * `now` каждый раз новый, поэтому сравнение «сохранённое != now» истинно
   * всегда, и повторная привязка рапортовала created: true. Проверено
   * на живом стенде — первый вызов отдавал false, второй true. */
  const prev = get(`SELECT createdAt FROM device_links
                    WHERE ownerAddress = ? AND deviceAddress = ?`, [owner, device]);
  const now = new Date().toISOString();

  if (!prev) {
    run(`INSERT INTO device_links (ownerAddress, deviceAddress, createdAt)
         VALUES (?, ?, ?)`, [owner, device, now]);
  }

  res.json({
    ok: true,
    ownerAddress: owner,
    deviceAddress: device,    /* linkedAt — когда привязка появилась ВПЕРВЫЕ: повторный вызов не
     * должен переписывать дату, иначе история устройства теряется. */
    linkedAt: prev ? prev.createdAt : now,
    created: !prev,
  });
});

app.get('/devices/:owner', (req, res) => {
  const owner = String(req.params.owner || '').trim().toLowerCase();
  if (!INSTALL_ADDR_RE.test(owner)) {
    return res.status(400).json({ error: 'ownerAddress invalid' });
  }

  /* Живость считаем здесь, а не на клиенте: PWA получила бы список адресов
   * и ей пришлось бы самой ходить в /worker/status, повторяя логику
   * сопоставления. Один источник — этот ответ. */
  const rows = all(`SELECT deviceAddress, createdAt FROM device_links
                    WHERE ownerAddress = ? ORDER BY createdAt ASC`, [owner]);

  const now = Date.now();
  const devices = rows.map((r) => {
    const p = get('SELECT model, lastSeenAt, polls, installed_models, ollama_online, cloud_backend FROM worker_presence WHERE lower(workerAddress) = ?',
      [String(r.deviceAddress).toLowerCase()]);
    const ageMs = p ? Math.max(0, now - Number(p.lastSeenAt)) : null;
    return {
      deviceAddress: r.deviceAddress,
      linkedAt: r.createdAt,
      /* 60 с — тот же порог, что у /worker/status: воркер опрашивает сервер
       * раз в секунду, и минута молчания означает, что он не работает. */
      online: ageMs !== null && ageMs < 60000,
      lastSeenAgoMs: ageMs,
      model: p ? p.model : null,
      polls: p ? Number(p.polls) : 0,
      /* Модели этого ПК (2.31.8). null — воркер не присылал список (старая
       * версия); [] — прислал пустой. Без этих двух полей экран «Мои узлы»
       * не мог бы отличить «нет моделей» от «версия не умеет». */
      installedModels: p ? parseInstalledModels(p.installed_models) : null,
      ollamaOnline: p && p.ollama_online !== null && p.ollama_online !== undefined
        ? Boolean(p.ollama_online) : null,
      cloudBackend: p && typeof p.cloud_backend === 'string' ? p.cloud_backend : null,
    };
  });

  res.json({ ownerAddress: owner, count: devices.length, devices });
});

/* ===== Device Linking по JCS-подписи (2.19.0) =====
 *
 * ЧТО ЭТО ЗАМЕНЯЕТ И ЧТО СОХРАНЯЕТ. Коды из шести цифр остаются: их удобно
 * переносить глазами, когда ПК чужой. Здесь второй путь для обычного случая
 * («мой ПК рядом, браузер открыт») — без переноса цифр и без 10^6 вариантов.
 *
 * ПОЧЕМУ NONCE, А НЕ КОД. Код угадывается: 10^6 — это часы перебора, а
 * гасится он только при успехе. Nonce здесь 32 байта из CSPRNG, и угадать его
 * нельзя. Перебирать нечего, поэтому и replay закрывается не счётчиком
 * попыток, а одноразовостью строки.
 *
 * ПОЧЕМУ ПОДПИСЬ НА ШАГЕ 1 — ПОДПИСЬ ВЛАДЕЛЬЦА, ХОТЯ ДИРЕКТИВА ЕЁ НЕ ТРЕБУЕТ.
 * `tier6PayerChain` (`server.js:1896`) берёт владельца ИЗ `device_links` и
 * разрешает устройству списывать с его баланса. Значит привязка — это право
 * на чужие деньги. Если бы челлендж создавался по одному `browserAddress`
 * без доказательства, любой человек подписал бы СВОЙ ПК и привязал его к
 * чужому кошельку, а потом потратил чужой баланс через Tier 6. Требование
 * подписи владельца закрывает это на входе, а не на выходе.
 *
 * ПОЧЕМУ JCS, А НЕ СКЛЕЙКА ЧЕРЕЗ ':'`. В подписываемом объекте шесть полей,
 * среди них адреса и два идентификатора. Позиционная строка ломается от
 * любого пропущенного разделителя, и поломка выглядит как «подпись не
 * сходится» без указания места. JCS даёт ровно одну байтовую
 * последовательность на объект (см. `jcs.js`). */
const LINK_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const LINK_CHALLENGE_MAX_ATTEMPTS = 5;

app.post('/devices/link/challenge', (req, res) => {
  const body = req.body || {};
  const owner = String(body.ownerAddress || '').trim().toLowerCase();
  const sig = body.signature ?? body.linkSignature;
  const nonce = String(body.nonce ?? '').trim();

  if (!INSTALL_ADDR_RE.test(owner)) {
    return res.status(400).json({ error: 'ownerAddress invalid', detail: '0x и 40 hex-символов' });
  }
  if (!sig || !nonce || !LINK_NONCE_RE.test(nonce)) {
    return res.status(400).json({
      error: 'SIGNATURE_REQUIRED',
      detail: 'нужны signature и nonce: челлендж выпускает только владелец аккаунта',
      payload_template: `link-challenge:${owner}:<nonce>`,
    });
  }

  const w = get('SELECT publicKeyPem FROM wallets WHERE address = ?', [owner]);
  if (!w || !w.publicKeyPem) {
    return res.status(403).json({
      error: 'DEVICE_NOT_OWNED',
      detail: 'у адреса нет публичного ключа: сначала POST /id/register',
    });
  }
  const payload = ['link-challenge', owner, nonce].join(':');
  if (!verifyPayload(payload, String(sig), w.publicKeyPem)) {
    return res.status(403).json({
      error: 'DEVICE_NOT_OWNED', payload,
      detail: 'подпись не сходится с ключом владельца',
    });
  }

  const now = Date.now();
  const challengeId = 'lc_' + crypto.randomBytes(12).toString('hex');
  /* Отдельный nonce, а не тот, что в подписи владельца: подписанный nonce
   * клиент присылает САМ, а в челлендж должен попасть секрет, которого
   * клиент до ответа сервера не знал. Иначе «nonce» можно было бы задать
   * заранее и переиспользовать подпись между сессиями. */
  const challengeNonce = crypto.randomBytes(32).toString('base64url');
  const expiresAt = now + LINK_CHALLENGE_TTL_MS;

  tx(() => {
    /* Просроченные чистим здесь, а не отдельным автоматом: строки живут
     * минуты, и отдельный джоб ради них был бы дороже хранения. */
    run('DELETE FROM device_link_challenges WHERE expiresAt < ?', [now - LINK_CHALLENGE_TTL_MS]);
    run(`INSERT INTO device_link_challenges
           (challengeId, nonce, ownerAddress, createdAt, expiresAt, attempts)
         VALUES (?, ?, ?, ?, ?, 0)`,
      [challengeId, challengeNonce, owner, now, expiresAt]);
  });

  res.json({
    ok: true,
    challengeId,
    nonce: challengeNonce,
    ownerAddress: owner,
    expiresAt,
    ttlSeconds: Math.floor(LINK_CHALLENGE_TTL_MS / 1000),
    /* Шаблон отдаётся целиком, чтобы воркер не собирал объект по памяти: пропущенное
     * поле выглядело бы как несовпадение подписи, а не как забытый ключ. */
    linkTemplate: { action: 'link', owner, device: '<адрес этого ПК>', challengeId, nonce: challengeNonce, expiresAt },
    howTo: 'На ПК: подставьте свой адрес в linkTemplate, подпишите JCS-строку этого объекта ключом ПК и отправьте { link, signature } в POST /devices/link/confirm',
  });
});

app.post('/devices/link/confirm', (req, res) => {
  const body = req.body || {};
  const link = body.link && typeof body.link === 'object' ? body.link : {
    action: body.action,
    owner: body.ownerAddress,
    device: body.deviceAddress,
    challengeId: body.challengeId,
    nonce: body.nonce,
    expiresAt: body.expiresAt,
  };
  const sig = body.signature ?? body.linkSignature;

  const owner = String(link.owner || '').trim().toLowerCase();
  const device = String(link.device || '').trim().toLowerCase();
  const challengeId = String(link.challengeId || '').trim();

  if (String(link.action || '') !== 'link') {
    return res.status(400).json({ error: 'ACTION_INVALID', detail: 'action должен быть "link"' });
  }
  if (!INSTALL_ADDR_RE.test(owner)) return res.status(400).json({ error: 'owner invalid' });
  if (!INSTALL_ADDR_RE.test(device)) {
    return res.status(400).json({
      error: 'device invalid',
      detail: 'адрес ПК: 0x и 40 hex-символов — подставьте его в linkTemplate.device',
    });
  }
  if (!challengeId) return res.status(400).json({ error: 'challengeId is required' });
  if (!sig) {
    return res.status(400).json({
      error: 'SIGNATURE_REQUIRED',
      detail: 'нужна подпись ПК над JCS-строкой объекта link',
    });
  }
  if (owner === device) {
    return res.status(400).json({
      error: 'SAME_ADDRESS',
      detail: 'адрес ПК совпадает с адресом аккаунта',
    });
  }

  const row = get('SELECT * FROM device_link_challenges WHERE challengeId = ?', [challengeId]);
  if (!row) {
    return res.status(404).json({ error: 'CHALLENGE_NOT_FOUND', detail: 'такого челленджа нет или он устарел' });
  }
  /* Повторное использование ЛЮБОГО поля — это уже ответ на вопрос «можно ли
   * отправить ещё раз». Отвечаем 409: подпись верна, мандат исполнен. */
  if (row.consumedAt) {
    return res.status(409).json({ error: 'CHALLENGE_USED', detail: 'этот челлендж уже погашен' });
  }
  const now = Date.now();
  if (Number(row.expiresAt) < now) {
    return res.status(410).json({
      error: 'CHALLENGE_EXPIRED',
      detail: 'челлендж истёк: создайте новый в браузере',
      expiredAt: Number(row.expiresAt), serverTime: now,
    });
  }
  if (Number(row.attempts) >= LINK_CHALLENGE_MAX_ATTEMPTS) {
    return res.status(429).json({ error: 'CHALLENGE_EXHAUSTED', detail: 'слишком много попыток: создайте новый челлендж' });
  }

  /* Сверка полей с сохранённым челленджем. Это НЕ замена подписи: подпись
   * доказывает, кто говорит, а сверка — что он говорит про ТОТ челлендж и
   * ТЕХ участников. Без неё подписанный объект можно было бы приложить к
   * чужому challengeId. */
  const mismatch = [];
  if (String(row.ownerAddress) !== owner) mismatch.push('owner');
  if (row.deviceAddress && String(row.deviceAddress) !== device) mismatch.push('device');
  if (String(row.nonce) !== String(link.nonce || '')) mismatch.push('nonce');
  if (Number(link.expiresAt) !== Number(row.expiresAt)) mismatch.push('expiresAt');
  if (mismatch.length) {
    run('UPDATE device_link_challenges SET attempts = attempts + 1 WHERE challengeId = ?', [challengeId]);
    return res.status(400).json({
      error: 'CHALLENGE_MISMATCH',
      fields: mismatch,
      detail: 'подписанный объект не совпадает с челленджем: сверьте поля с linkTemplate',
    });
  }

  /* Ключ ПК — только из `ws_worker_auth`: другого ключа, который сервер
   * видел у этого адреса, не существует. Принимать ключ из тела значило бы
   * дать любому подписать «от имени ПК» своим ключом. */
  const wk = get('SELECT pubkeyHex FROM ws_worker_auth WHERE LOWER(workerAddress) = ? LIMIT 1', [device]);
  if (!wk || !wk.pubkeyHex) {
    return res.status(403).json({
      error: 'DEVICE_KEY_UNKNOWN',
      detail: 'у этого адреса нет привязанного ключа: сначала запустите воркер (WS-handshake или POST /worker/handshake)',
    });
  }

  let payloadStr;
  try {
    payloadStr = jcs.stringify(link);
  } catch (e) {
    return res.status(400).json({ error: 'LINK_NOT_CANONICAL', detail: e.message });
  }
  const pem = tarIdentity.rawPubToPem(Buffer.from(String(wk.pubkeyHex), 'hex'));
  if (!verifyPayload(payloadStr, String(sig), pem)) {
    run('UPDATE device_link_challenges SET attempts = attempts + 1 WHERE challengeId = ?', [challengeId]);
    return res.status(403).json({
      error: 'SIGNATURE_INVALID',
      detail: 'подпись не сходится с ключом ПК',
      /* Каноническая строка в ответе: без неё клиент не может понять, где
       * разошлась сериализация, и правит подпись наугад. */
      signed_payload: payloadStr,
    });
  }

  /* Устройство должно быть известно сети: строка привязки к никогда не
   * существовавшему адресу — это зелёная галочка над пустотой. */
  const seen = get('SELECT 1 AS ok FROM worker_presence WHERE lower(workerAddress) = ?', [device])
    || get('SELECT 1 AS ok FROM work_receipts WHERE lower(workerAddress) = ? LIMIT 1', [device])
    || get('SELECT 1 AS ok FROM nodes WHERE lower(address) = ?', [device]);
  if (!seen) {
    return res.status(404).json({
      error: 'DEVICE_UNKNOWN',
      detail: 'этот адрес ещё не появлялся в сети: запустите воркер и повторите',
    });
  }

  /* Гашение и привязка — ОДНА транзакция, и гашение условное (`consumedAt IS
   * NULL` в WHERE). Два одновременных confirm прочитали бы `consumedAt = NULL`
   * оба, и оба прошли бы проверку выше; запись `device_links` от этого не
   * задваивается (PK), но «одноразовый» челлендж перестал бы быть одноразовым. */
  const outcome = tx(() => {
    const claimed = run('UPDATE device_link_challenges SET consumedAt = ? WHERE challengeId = ? AND consumedAt IS NULL',
      [now, challengeId]);
    if (!claimed || Number(claimed.changes) !== 1) {
      return { status: 409, error: 'CHALLENGE_USED', detail: 'челлендж погашен параллельным запросом' };
    }
    const prev = get(`SELECT createdAt FROM device_links
                      WHERE ownerAddress = ? AND deviceAddress = ?`, [owner, device]);
    const stamp = new Date(now).toISOString();
    if (!prev) {
      run(`INSERT INTO device_links (ownerAddress, deviceAddress, createdAt)
           VALUES (?, ?, ?)`, [owner, device, stamp]);
    }
    return {
      ok: true, ownerAddress: owner, deviceAddress: device,
      linkedAt: prev ? prev.createdAt : stamp, created: !prev,
      mode: 'jcs-challenge',
    };
  });

  if (!outcome.ok) return res.status(outcome.status).json(outcome);
  res.json(outcome);
});

/* Что привязано к аккаунту + баланс каждого ПК. Отдельный эндпоинт, а не
 * поле в /cross-compute: там считаются деньги ОДНОГО адреса, и подмешивать
 * туда список устройств значило бы отвечать на два вопроса одним ответом. */
app.get('/devices/links/:owner', (req, res) => {
  const owner = String(req.params.owner || '').trim().toLowerCase();
  if (!INSTALL_ADDR_RE.test(owner)) return res.status(400).json({ error: 'owner invalid' });

  const links = all(`SELECT deviceAddress, createdAt FROM device_links
                      WHERE ownerAddress = ? ORDER BY createdAt ASC, deviceAddress ASC`, [owner]);
  res.json({
    ownerAddress: owner,
    count: links.length,
    devices: links.map((d) => {
      const addr = String(d.deviceAddress);
      const earned = get(
        `SELECT COALESCE(SUM(rewardTar), 0) AS s, COUNT(*) AS n, COALESCE(SUM(cwu), 0) AS cwu
           FROM work_receipts WHERE workerAddress = ?`, [addr]);
      const presence = get('SELECT lastSeenAt, model FROM worker_presence WHERE lower(workerAddress) = ?', [addr.toLowerCase()]);
      return {
        deviceAddress: addr,
        linkedAt: d.createdAt,
        earnedTar: round(Number(earned.s)),
        receipts: Number(earned.n),
        cwu: round(Number(earned.cwu)),
        /* online — это «виделся недавно», а не «сейчас в сети»: воркер может
         * быть выключен, и показывать его живым значило бы врать про Earn. */
        online: presence ? (Date.now() - Number(presence.lastSeenAt)) < WORKER_ACTIVE_WINDOW_MS : false,
        lastSeenAgoMs: presence ? Date.now() - Number(presence.lastSeenAt) : null,
        model: presence ? presence.model : null,
      };
    }),
    unit: 'TAR',
  });
});

app.delete('/devices/link', (req, res) => {
  const body = req.body || {};
  const owner = String(body.ownerAddress || '').trim().toLowerCase();
  const device = String(body.deviceAddress || '').trim().toLowerCase();
  if (!INSTALL_ADDR_RE.test(owner) || !INSTALL_ADDR_RE.test(device)) {
    return res.status(400).json({ error: 'ownerAddress and deviceAddress required' });
  }

  /* Отвязка требует СВОЕЙ подписи (scope 'unlink'). Общий scope с привязкой
   * дал бы возможность отвязать чужое устройство, перехватив подпись от
   * привязки: строка совпала бы, а смысл действия — нет. */
  const auth = checkLinkSignature({ scope: 'unlink', owner, device, body });
  if (!auth.ok) {
    return res.status(auth.status).json({
      error: auth.code,
      detail: auth.detail,
      ...(auth.payload ? { payload: auth.payload } : {}),
    });
  }

  const info = run('DELETE FROM device_links WHERE ownerAddress = ? AND deviceAddress = ?',
    [owner, device]);
  res.json({ ok: true, removed: Number(info.changes || 0) });
});

/* ===== Agent Foundation (Волна 3) — только каркас =====
 *
 * Здесь нет исполнения агентов: нет цикла Think→Act→Observe, нет списаний за
 * вызовы инструментов. Только реестры и чтение/создание записи. Директива
 * просит именно это, и подменять каркас «почти работающими» вызовами нельзя:
 * лимиты, которые никто не проверяет, выглядят как защита, но не защищают.
 *
 * Что уже работает по-настоящему: формат agentId (CHECK в схеме), остаток
 * userId в tar_id (FK), цены инструментов в справочнике и валидация
 * входа. Что не работает совсем: траты. */

app.get('/tools', (_req, res) => {
  const tools = all(`SELECT toolId, name, description, costPerCallTar, isAvailable
                       FROM tool_registry ORDER BY costPerCallTar ASC, toolId ASC`);
  res.json({
    tools: tools.map(t => ({
      ...t,
      /* SQLite отдаёт 0/1; клиент должен получать настоящий boolean, а не
       * truthy-единицу (та же причина, что в /models). */
      isAvailable: t.isAvailable === 1 || t.isAvailable === true,
    })),
    count: tools.length,
  });
});

/* Список агентов конкретного владельца.
 * Без userId возвращается 400, а не весь реестр: список всех агентов
 * раскрывал бы чужие agentId и роли, а это структура аккаунтов. */
app.get('/agents', (req, res) => {
  const raw = typeof req.query.userId === 'string' ? req.query.userId.trim().toLowerCase() : '';
  if (!raw) {
    return res.status(400).json({
      error: 'userId is required',
      hint: 'GET /agents?userId=0x… — адрес владельца (TarNet ID)',
    });
  }
  if (!/^0x[0-9a-f]{40}$/.test(raw)) {
    return res.status(400).json({ error: 'userId must be 0x + 40 hex chars', got: raw });
  }

  const rows = all(`SELECT a.agentId, a.userId, a.role, a.allowedTools, a.status, a.createdAt,
                           w.maxPerTaskTokens, w.dailyLimitTokens, w.humanApprovalThresholdTokens,
                           w.allowlistTools, w.updatedAt AS walletUpdatedAt
                      FROM agent_registry a
                      LEFT JOIN agent_wallets w ON w.agentId = a.agentId
                     WHERE a.userId = ?
                     ORDER BY a.createdAt DESC`, [raw]);

  res.json({
    userId: raw,
    agents: rows.map(a => ({
      agentId: a.agentId,
      userId: a.userId,
      role: a.role,
      status: a.status,
      allowedTools: parseJsonList(a.allowedTools),
      createdAt: a.createdAt,
      /* Траты и зарезервированное — рядом с лимитами, а не отдельным
       * эндпоинтом. Без них UI не может нарисовать прогресс-бар «сколько
       * из лимита уже израсходовано»: клиент видел бы только потолок и
       * гадал, сколько осталось. Считается по agent_spend за СЕГОДНЯ —
       * та же функция, что проверяет лимит в /inference, поэтому бар и
       * отказ всегда показывают одно и то же число. */
      spendToday: agentSpendOf(a.agentId),
      heldTokens: agentHeldTokens(a.agentId),
      /* Заработок как воркера (Волна 6). Плоские поля рядом с spendToday,
       * чтобы UI мог нарисовать ROI без вложенных разборов:
       *   netTar = earnedTar − spentTar (накопительный, не за день).
       * Адрес, по которому посчитано, отдаётся явно: если он не совпадает
       * с тем, под которым работает воркер на ПК, earnedTar будет 0 — и это
       * должно быть видно, а не выглядеть как «агент ничего не заработал». */
      ...(() => {
        const earned = agentEarnedOf(a.agentId);
        const spentAll = Number(get(
          `SELECT COALESCE(SUM(spentTar), 0) AS s FROM agent_spend WHERE agentId = ?`,
          [a.agentId])?.s) || 0;
        return {
          earnedTar: earned.earnedTar,
          earnedReceipts: earned.receipts,
          earnedAddress: earned.address,
          spentTarAllTime: round(spentAll),
          netTar: round(earned.earnedTar - spentAll),
        };
      })(),
      wallet: a.maxPerTaskTokens === null ? null : {
        /* Лимиты в токенах — основная единица (Волна 4). TAR-эквиваленты
         * отдаются рядом для отображения, но НЕ хранятся: если бы они
         * лежали в БД, они бы протухли при смене USD_PER_TAR или κ, и
         * клиент показывал бы одно, а сервер проверял другое. */
        maxPerTaskTokens: a.maxPerTaskTokens,
        dailyLimitTokens: a.dailyLimitTokens,
        humanApprovalThresholdTokens: a.humanApprovalThresholdTokens,
        allowlistTools: parseJsonList(a.allowlistTools),
        updatedAt: a.walletUpdatedAt,
      },
    })),
    count: rows.length,
  });
});

/* JSON-список из TEXT-колонки. NULL → пустой массив, а не null: клиенту
 * проще всегда получать массив, а «поле не задано» и «список пуст» здесь
 * означают одно и то же. */
function parseJsonList(v) {
  if (v === null || v === undefined || v === '') return [];
  try {
    const p = JSON.parse(v);
    return Array.isArray(p) ? p : [];
  } catch (_e) {
    return [];
  }
}

/* Разбор вызовов инструментов из строки задачи (P1.1b).
 *
 * ПОЧЕМУ НЕ parseJsonList РЯДОМ. Тот скрывает разницу между «поля не было»
 * и «было пусто»: для allowTools это нормально (пустой allowlist = запрет),
 * а для вызовов — нет. NULL должен остаться null: цикл по нему понимает,
 * что канал молчал, и не путает это с ответом «просил и ничего не нашлось».
 *
 * Битый JSON — тоже null, а не []: строка, которую нельзя разобрать, — это
 * не утверждение «вызовов не было». */
function parseToolCallsJson(v) {
  if (v === null || v === undefined || v === '') return null;
  try {
    const p = JSON.parse(v);
    return Array.isArray(p) ? p : null;
  } catch (_e) {
    return null;
  }
}

const AGENT_ROLES = new Set(['coder', 'researcher', 'general']);

app.post('/agents', (req, res) => {
  const body = req.body || {};

  const userId = typeof body.userId === 'string' ? body.userId.trim().toLowerCase() : '';
  if (!/^0x[0-9a-f]{40}$/.test(userId)) {
    return res.status(400).json({
      error: 'userId must be 0x + 40 hex chars (lowercase)',
      got: userId || null,
      hint: 'это адрес владельца — тот, что под балансом в PWA',
    });
  }
  /* Причина проверки до INSERT: FK вернёт ошибку «FOREIGN KEY constraint
   * failed», из которой не видно, ЧЕГО не хватает. Клиенту нужно сказать
   * «сначала зарегистрируй TarNet ID», а не отдавать 500. */
  const owner = get('SELECT address FROM tar_id WHERE address = ?', [userId]);
  if (!owner) {
    return res.status(400).json({
      error: 'TarNet ID not registered for this userId',
      userId,
      hint: 'сначала POST /id/register с pubkey этого аккаунта',
    });
  }

  const role = body.role === undefined ? 'general' : String(body.role);
  if (!AGENT_ROLES.has(role)) {
    return res.status(400).json({
      error: 'role must be one of: coder, researcher, general',
      got: role,
    });
  }

  /* Инструменты: массив toolId. Проверяем существование каждого — иначе в
   * allowlist попадут опечатки, и агент молча не сможет вызвать ничего. */
  let allowedTools = [];
  if (body.allowedTools !== undefined) {
    if (!Array.isArray(body.allowedTools)) {
      return res.status(400).json({ error: 'allowedTools must be an array of toolId' });
    }
    allowedTools = body.allowedTools.map(String);
    const known = new Set(all('SELECT toolId FROM tool_registry').map(t => t.toolId));
    const unknown = allowedTools.filter(t => !known.has(t));
    if (unknown.length) {
      return res.status(400).json({
        error: 'unknown toolId in allowedTools',
        unknown,
        known: [...known].sort(),
      });
    }
  }

  /* Лимиты агента (Волна 6). До этого они всегда брались из конфига, и
   * выставить их можно было только правкой .env — то есть никак для
   * отдельного агента. Форма в PWA их уже не отправляла, потому что сервер
   * их не принимал; теперь принимает.
   *
   * ВАЛИДАЦИЯ ЖЁСТКАЯ, а не «привести как получится»: лимит — это граница
   * траты. Число, прочитанное как NaN, в checkTaskLimits превратилось бы в
   * fallback из конфига, и пользователь думал бы, что поставил 100, а
   * работал бы лимит 5000. Молчаливая подмена здесь дороже отказа.
   */
  const limitInput = {};
  const limitFields = [
    'maxPerTaskTokens', 'dailyLimitTokens', 'humanApprovalThresholdTokens',
  ];
  for (const field of limitFields) {
    const v = body[field];
    if (v === undefined || v === null) continue;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) {
      return res.status(400).json({
        error: field + ' must be a non-negative integer',
        field,
        got: v,
      });
    }
    limitInput[field] = n;
  }

  /* Порог подтверждения выше лимита на задачу — это не ошибка ввода, а
   * выключенный механизм: задача не может быть дороже maxPerTaskTokens,
   * значит needsApproval не сработает никогда, и HITL молча исчезнет.
   * Отказываем явно, а не оставляем владельца думать, что подпись включена. */
  const effMaxPerTask = limitInput.maxPerTaskTokens ?? CONFIG.AGENT_MAX_PER_TASK_TOKENS;
  const effThreshold = limitInput.humanApprovalThresholdTokens
    ?? CONFIG.AGENT_APPROVAL_THRESHOLD_TOKENS;
  if (effThreshold > effMaxPerTask) {
    return res.status(400).json({
      error: 'humanApprovalThresholdTokens must not exceed maxPerTaskTokens',
      note: 'иначе задача не сможет превысить порог, и подтверждение владельцем не сработает никогда',
      humanApprovalThresholdTokens: effThreshold,
      maxPerTaskTokens: effMaxPerTask,
    });
  }

  /* Дневной лимит ниже лимита на задачу — та же логика: ни одна задача не
   * пройдёт проверку дневного бюджета, агент мёртв с рождения. */
  const effDaily = limitInput.dailyLimitTokens ?? CONFIG.AGENT_DAILY_LIMIT_TOKENS;
  if (effDaily < effMaxPerTask) {
    return res.status(400).json({
      error: 'dailyLimitTokens must not be less than maxPerTaskTokens',
      note: 'иначе ни одна задача не пройдёт дневной бюджет',
      dailyLimitTokens: effDaily,
      maxPerTaskTokens: effMaxPerTask,
    });
  }

  /* Два пути, как у /id/register, и разница та же:
   *   pubkey        — штатный: ключ выведен на устройстве, сервер видит
   *                   только публичную часть.
   *   masterEntropy — стенд: вывод на сервере, ответ помечается
   *                   serverDerived: true, чтобы это не сошло за норму. */
  let agentId;
  let serverDerived = false;
  try {
    if (typeof body.pubkey === 'string' && body.pubkey.length) {
      const rawPub = tarIdentity.normalizePubkey(body.pubkey);
      agentId = Buffer.from(rawPub).toString('hex');
    } else if (typeof body.masterEntropy === 'string' && body.masterEntropy.length) {
      agentId = tarIdentity.deriveAgentKey(body.masterEntropy).agentId;
      serverDerived = true;
    } else {
      /* Полная цепочка в подсказке: без неё клиент получает «нужен pubkey»,
       * хотя pubkey берётся не из воздуха, а из ответа /id/register. Иначе
       * агент пытается передать userId и упирается в 400 второй раз. */
      return res.status(400).json({
        error: 'pubkey or masterEntropy required',
        hint: 'сначала POST /id/register (или возьмите pubkey из PWA), затем POST /agents с этим pubkey',
        note: 'prefer pubkey: agent key must be derived on the device',
      });
    }
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  const existing = get('SELECT agentId, userId, role, status, createdAt FROM agent_registry WHERE agentId = ?', [agentId]);
  if (existing) {
    /* Повторный POST с тем же ключом не пересоздаёт агента и не меняет
     * политику: идемпотентность важнее «пусть обновит». Иначе случайный
     * повтор запроса сбросил бы лимиты, выставленные вручную. */
    return res.json({
      ok: true,
      created: false,
      agentId: existing.agentId,
      userId: existing.userId,
      role: existing.role,
      status: existing.status,
      serverDerived,
    });
  }

  const now = new Date().toISOString();
  run(`INSERT INTO agent_registry (agentId, userId, role, allowedTools, status, createdAt)
       VALUES (?, ?, ?, ?, 'active', ?)`,
    [agentId, userId, role, JSON.stringify(allowedTools), now]);

  /* Кошелёк создаём сразу с дефолтами из директивы: агент без строки
   * agent_wallets остался бы без лимитов, а «нет лимита» читается как
   * «трать сколько хочешь» — опасное умолчание. */
  run(`INSERT INTO agent_wallets
         (agentId, maxPerTaskTokens, dailyLimitTokens, humanApprovalThresholdTokens,
          allowlistTools, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    [agentId,
      limitInput.maxPerTaskTokens ?? CONFIG.AGENT_MAX_PER_TASK_TOKENS,
      limitInput.dailyLimitTokens ?? CONFIG.AGENT_DAILY_LIMIT_TOKENS,
      limitInput.humanApprovalThresholdTokens ?? CONFIG.AGENT_APPROVAL_THRESHOLD_TOKENS,
      JSON.stringify(allowedTools), now]);

  res.status(201).json({
    ok: true,
    created: true,
    agentId,
    userId,
    role,
    status: 'active',
    allowedTools,
    serverDerived,
    warning: serverDerived
      ? 'entropy was sent to the server; derive the agent key on the device in production'
      : undefined,
  });
});

/* ===== HITL: подтверждение траты владельцем =====
 *
 * Зачем вообще: агент тратит деньги владельца, и выше порога решение
 * принимает человек, а не эвристика. Подпись проверяется ключом ВЛАДЕЛЬЦА
 * (tar_id.pubkey), а не ключом агента: иначе агент одобрил бы сам себя, и
 * весь механизм стал бы формальностью.
 *
 * Почему подписывается не промпт, а его хеш: подписывать килобайты текста
 * дорого и не нужно — payloadHash всё равно привязывает одобрение к
 * содержимому. Без него можно было бы одобрить дешёвый промпт, а отправить
 * дорогой, и сумма в подтверждении ничего бы не значила. */
app.get('/agents/approvals', (req, res) => {
  const raw = typeof req.query.userId === 'string' ? req.query.userId.trim().toLowerCase() : '';
  if (!/^0x[0-9a-f]{40}$/.test(raw)) {
    return res.status(400).json({
      error: 'userId must be 0x + 40 hex chars',
      hint: 'GET /agents/approvals?userId=0x… — адрес владельца',
    });
  }

  const rows = all(`SELECT approvalId, agentId, ownerAddress, actionId, payloadHash,
                           requestedTokens, projectedTar, status, createdAt, expiresAt,
                           decidedAt, decidedBy
                      FROM approvals
                     WHERE ownerAddress = ?
                     ORDER BY createdAt DESC LIMIT 100`, [raw]);

  const list = rows.map(expireApprovalIfNeeded).map(a => ({
    ...a,
    /* Строка, которую владелец подписывает. Отдаётся клиенту готовой:
     * собирать её в браузере по кускам — верный способ разойтись с
     * сервером в формате и получить «подпись неверна» без причины. */
    signPayload: a.status === 'pending'
      ? approvalPayload({
        approvalId: a.approvalId,
        agentId: a.agentId,
        payloadHash: a.payloadHash,
        requestedTokens: a.requestedTokens,
      })
      : null,
    expiresAt: Number(a.expiresAt),
  }));

  res.json({ userId: raw, approvals: list, count: list.length });
});

/* Решение по подтверждению. Подпись обязательна — без неё это был бы
 * эндпоинт «одобрить что угодно», доступный любому, кто знает approvalId. */
app.post('/agents/approve', (req, res) => {
  const body = req.body || {};
  const approvalId = typeof body.approvalId === 'string' ? body.approvalId.trim() : '';
  const decision = typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : '';
  const signature = typeof body.signature === 'string' ? body.signature : '';

  if (!approvalId) return res.status(400).json({ error: 'approvalId is required' });
  if (decision !== 'approve' && decision !== 'reject') {
    return res.status(400).json({ error: 'decision must be approve or reject' });
  }
  if (!signature) {
    return res.status(400).json({
      error: 'signature is required',
      hint: 'подписывается signPayload ключом владельца (tar_id), не ключом агента',
    });
  }

  const row = expireApprovalIfNeeded(get('SELECT * FROM approvals WHERE approvalId = ?', [approvalId]));
  if (!row) return res.status(404).json({ error: 'unknown approvalId', approvalId });

  if (row.status !== 'pending') {
    return res.status(409).json({
      error: 'approval_already_decided',
      status: row.status,
      decidedAt: row.decidedAt,
      /* Просроченное — отдельным кодом: клиенту это говорит «создай заново»,
       * а не «кто-то уже решил». */
      hint: row.status === 'expired' ? 'срок истёк, создайте задачу заново' : undefined,
    });
  }

  const owner = get('SELECT address, pubkey FROM tar_id WHERE address = ?', [row.ownerAddress]);
  if (!owner?.pubkey) {
    return res.status(409).json({
      error: 'owner_has_no_pubkey',
      ownerAddress: row.ownerAddress,
      hint: 'владелец должен быть зарегистрирован через POST /id/register с pubkey',
    });
  }

  /* Подпись проверяется над строкой, собранной ИЗ БАЗЫ, а не из тела
   * запроса: иначе клиент мог бы прислать свою строку и подписать её,
   * подменив сумму подтверждения. */
  const payload = approvalPayload({
    approvalId: row.approvalId,
    agentId: row.agentId,
    payloadHash: row.payloadHash,
    requestedTokens: row.requestedTokens,
  });
  let valid = false;
  try {
    valid = tarIdentity.verifyWithPubkey(owner.pubkey, payload, signature);
  } catch (_e) {
    valid = false;
  }
  if (!valid) {
    return res.status(400).json({
      error: 'signature_rejected',
      reason: 'подпись не сходится с ключом владельца',
      /* Строка возвращается, чтобы клиент мог отладить формат. Она не
       * секретна: это те же числа, что уже в подтверждении. */
      signPayload: payload,
      ownerAddress: row.ownerAddress,
    });
  }

  const now = new Date().toISOString();
  const status = decision === 'approve' ? 'approved' : 'rejected';
  run(`UPDATE approvals SET status = ?, decidedAt = ?, decidedBy = ?
        WHERE approvalId = ? AND status = 'pending'`, [status, now, row.ownerAddress, approvalId]);

  /* Отказ не тратит токены резерва, потому что его не было: резерв берётся
   * ПОСЛЕ одобрения. Это отражено в ответе, чтобы не создавать впечатление,
   * что отказ что-то вернул. */
  res.json({
    ok: true,
    approvalId,
    status,
    decision,
    agentId: row.agentId,
    requestedTokens: Number(row.requestedTokens),
    projectedTar: Number(row.projectedTar),
    decidedAt: now,
    decidedBy: row.ownerAddress,
    charged: false,
    note: decision === 'approve'
      ? 'одобрено: резерв и задача создаются при следующем вызове /inference с этим approvalId'
      : 'отказ: ничего не списано',
  });
});

/* ===== P2P Sync: обмен дельтами по HTTP =====
 * Тот же алгоритм, что в chat-sync.js, доступный по сети. Вектор состояния —
 * список известных msg_id (LWW-Element-Set), поэтому пропуски внутри
 * последовательности не теряются. */
app.post('/chat/sync', (req, res) => {
  const body = req.body || {};
  const chatSyncKey = body.chatSyncKey;
  if (typeof chatSyncKey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(chatSyncKey)) {
    return res.status(400).json({ error: 'chatSyncKey must be 64 hex chars (32 bytes)' });
  }
  const key = Buffer.from(chatSyncKey, 'hex');
  const knownIds = new Set(Array.isArray(body.knownIds) ? body.knownIds.map(String) : []);
  const incoming = Array.isArray(body.messages) ? body.messages : [];

  const stats = chatSync.mergeMessages(db, { chatSyncKey: key, incoming });
  const delta = chatSync.deltaFor(db, knownIds);

  res.json({
    ok: true,
    applied: stats,
    outbound: delta.length,
    messages: delta,
  });
});

/* ===== Knowledge Loop =====
 * Принимает сырые веса дельты, сжимает (Trim 80% → INT8 → CSR), считает хеш
 * и сохраняет. Benchmark Gate НЕ пройден и не может быть пройден: он не
 * реализован (Фаза 3), поэтому gate_approved = 0 всегда. */
app.post('/knowledge/submit-lora', (req, res) => {
  const body = req.body || {};
  const { name, rows, cols, data } = body;

  if (!Array.isArray(data) || !data.length) {
    return res.status(400).json({ error: 'data must be a non-empty array of weights' });
  }
  if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows <= 0 || cols <= 0) {
    return res.status(400).json({ error: 'rows and cols must be positive integers' });
  }
  if (data.length !== rows * cols) {
    return res.status(400).json({ error: `data length ${data.length} != rows*cols ${rows * cols}` });
  }
  for (const v of data) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      return res.status(400).json({ error: 'data must contain only finite numbers' });
    }
  }

  let compressed;
  try {
    compressed = knowledgeLoop.compressLoRA({ name: name || 'unnamed', rows, cols, data });
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  const hash = knowledgeLoop.adapterHash(compressed);

  /* Benchmark Gate (Фаза 3): комитет ВЫБИРАЕТСЯ по детерминированному жребию,
   * но НЕ ГОЛОСУЕТ — verifyAdapter остаётся заглушкой и возвращает
   * approved:false. Так видно, что ротация реализована, а проверка нет.
   *
   * epochHash = genesis + индекс эпохи: жребий привязан к эпохе, а не к
   * произвольной строке, и пересчитывается любым участником.
   *
   * ВАЖНО: в таблице nodes нет колонки tier, поэтому «5 валидаторов из Tier 3»
   * выразить нечем — кандидаты это все узлы с stake > 0 и reputation > 0.
   * Это пробел схемы, а не решение: он зафиксирован в отчёте. */
  let committeeResult = { committee: [], candidates: 0, note: 'not drawn' };
  try {
    const epoch = epochIndex();
    const epochHash = crypto.createHash('sha256')
      .update(`${getGenesisHash(TREASURY_ADDRESS)}:epoch:${epoch}`)
      .digest('hex');
    const nodes = all('SELECT address, stake, reputation FROM nodes');
    committeeResult = benchmarkGate.selectCommittee(epochHash, nodes);
  } catch (e) {
    committeeResult = { committee: [], candidates: 0, note: `committee draw failed: ${e.message}` };
  }

  const gate = knowledgeLoop.verifyAdapter(hash, committeeResult.committee);

  const existing = get('SELECT adapter_hash FROM lora_submissions WHERE adapter_hash = ?', [hash]);
  if (existing) {
    return res.json({
      ok: true,
      duplicate: true,
      adapterHash: hash,
      gate: { approved: false, implemented: gate.implemented },
    });
  }

  const now = new Date().toISOString();
  const payload = JSON.stringify({
    rowPtr: compressed.rowPtr,
    indices: compressed.indices,
    values: compressed.values,
    scales: compressed.scales,
  });

  run(`INSERT INTO lora_submissions
       (adapter_hash, author_address, name, rows, cols, nnz, byte_size, density,
        payload, gate_approved, gate_reason, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    [hash, body.authorAddress || null, compressed.name, rows, cols, compressed.nnz,
      compressed.byteSize, compressed.density, payload, gate.reason, now]);

  res.json({
    ok: true,
    adapterHash: hash,
    format: compressed.format,
    nnz: compressed.nnz,
    density: compressed.density,
    byteSize: compressed.byteSize,
    fp32ByteSize: compressed.fp32ByteSize,
    compressionRatio: Number((compressed.byteSize / compressed.fp32ByteSize).toFixed(4)),
    gate: {
      implemented: gate.implemented,
      approved: gate.approved,
      quorumRequired: gate.quorumRequired,
      reason: gate.reason,
    },
  });
});

app.get('/ledger', (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  res.json(all(`SELECT id, txHash, actionId, kind, fromAddress, toAddress, amountTar, createdAt
                FROM ledger_txs ORDER BY id DESC LIMIT ?`, [limit]));
});

/* Кому положен bootstrap stake (2.29.25).
 *
 * Бесплатный stake — не «мелочь для удобства»: он даёт routingWeight > 0,
 * место в пуле выдачи и право на block reward. Пока вход бесплатен, атака
 * тоже бесплатна. Поэтому до конца закрытого пилота bootstrap выдаётся
 * только адресам из белого списка.
 *
 * `*` (все) намеренно разрешён только при выключенном гейте оплаты: это
 * стенд, где денег нет вовсе. На проде `TARNET_REQUIRE_PAYMENT` включён,
 * и wildcard не срабатывает даже при опечатке в env. */
function pilotBootstrapEligible(address) {
  const list = Array.isArray(CONFIG.PILOT_WHITELIST) ? CONFIG.PILOT_WHITELIST : [];
  if (!list.length) return false;
  if (list.includes('*')) return CONFIG.REQUIRE_PAYMENT === false;
  return list.includes(String(address).toLowerCase());
}

/* --- Node --- */
app.post('/node', (req, res) => {
  /* isTeeAttested в теле НЕ читается намеренно. Флаг TEE — утверждение о
   * железе, и принимать его от того, кто претендует на привилегию, значит
   * не проверять ничего: любой клиент присылал true и попадал в пул, из
   * которого приватная маршрутизация выбирает исполнителя. Единственный
   * источник — одобренная аттестация (node_attestations.status='approved'). */
  const { address, stake, reputation, rsaPublicKeyPem, tier, publicUrl } = req.body || {};
  if (typeof address !== 'string' || !address.length) {
    return res.status(400).json({ error: 'address is required' });
  }
  /* tier — КЛАСС ЖЕЛЕЗА узла. Допускаем four: nano/base/expert/heavy.
   * heavy принимается как класс машины, хотя κ для heavy-РАБОТЫ в коде нет
   * (TIER_WEIGHTS: nano/base/expert). Разные вещи: «на чём считают» и
   * «сколько CWU даёт токен». Для выбора комитета heavy равен expert.
   *
   * Значение ПРОВЕРЯЕТСЯ, но НЕ ЗАПИСЫВАЕТСЯ: иначе клиент сам себе выставлял
   * `expert` и попадал в пул валидаторов без всякой проверки железа. Сейчас
   * expert присваивается только backfill'ом по work_receipts при старте. */
  const NODE_TIERS = ['nano', 'base', 'expert', 'heavy'];
  if (tier !== undefined && tier !== null && String(tier).trim() !== '') {
    const t = String(tier).trim().toLowerCase();
    if (!NODE_TIERS.includes(t)) {
      return res.status(400).json({ error: `tier must be one of ${NODE_TIERS.join('/')}`, got: t });
    }
  }
  /* publicUrl — адрес, по которому узел достижим СНАРУЖИ (ws://1.2.3.4:4001).
   *
   * Зачем валидировать строго. Это поле попадёт в /p2p/status и в чужой
   * маршрут: узел A скажет клиенту B «я тут», и B пойдёт по этому адресу.
   * Мусор в поле — это сокет, который никто не откроет, причём ошибка
   * всплывёт у ДРУГОГО участника, а не у того, кто её внёс.
   *
   * Требования:
   *   - схема только ws:// НЕ wss:// — транспорт поднимает обычный ws,
   *     и обещание wss привело бы к TLS-рукопожатию через plaintext-сокет;
   *   - host не 0.0.0.0/:: — это bind-адрес, а не цель подключения;
   *   - порт обязателен: без него остаётся схема по умолчанию, и узел
   *     окажется на 80-м порту, где ничего не слушает.
   * Отказ, а не «сохраню как есть»: испорченный адрес хуже отсутствующего,
   * потому что отсутствие видно, а испорченный — только по таймауту. */
  let nodePublicUrl = null;
  if (publicUrl !== undefined && publicUrl !== null && String(publicUrl).trim() !== '') {
    const raw = String(publicUrl).trim();
    let parsed;
    try {
      parsed = new URL(raw);
    } catch (_e) {
      return res.status(400).json({ error: 'publicUrl must be a valid URL like ws://1.2.3.4:4001', got: raw });
    }
    if (parsed.protocol !== 'ws:') {
      return res.status(400).json({
        error: 'publicUrl must use ws:// (plaintext transport)',
        got: parsed.protocol,
        note: 'Транспорт поднимает обычный ws, не wss. Обещание wss привело бы к TLS через plaintext-сокет.',
      });
    }
    if (!parsed.port) {
      return res.status(400).json({
        error: 'publicUrl must include an explicit port',
        got: raw,
        note: 'Без порта цель окажется на 80-м, где транспорт не слушает.',
      });
    }
    if (['0.0.0.0', '::', '[::]', ''].includes(parsed.hostname)) {
      return res.status(400).json({
        error: 'publicUrl host is a bind address, not a connect target',
        got: parsed.hostname,
        note: 'Укажите внешний IP или DNS-имя этого узла.',
      });
    }
    nodePublicUrl = `${parsed.protocol}//${parsed.host}`;
  }
  /* Ключ для Onion Routing проверяем до записи: невалидный PEM обнаружится
   * только при попытке упаковки слоя, то есть далеко от регистрации, где его
   * причину искать уже никто не будет. */
  if (rsaPublicKeyPem !== undefined && rsaPublicKeyPem !== null) {
    try {
      const k = crypto.createPublicKey(String(rsaPublicKeyPem));
      if (k.asymmetricKeyType !== 'rsa') {
        return res.status(400).json({ error: 'rsaPublicKeyPem must be an RSA key', type: k.asymmetricKeyType });
      }
    } catch (_e) {
      return res.status(400).json({ error: 'rsaPublicKeyPem is not a valid PEM public key' });
    }
  }
  /* --- Вес узла НЕ берётся из тела запроса -----------------------------
   * До этой сборки `stake` и `reputation` брались из `req.body` как есть:
   * клиент писал `stake: 999999` и получал `routingWeight = √999999 × rep` —
   * произвольный приоритет маршрутизации, а вместе с ним и место в комитете
   * валидаторов (порог там всего `MIN_STAKE_FOR_COMMITTEE = 1e-9`).
   *
   * Теперь:
   *   - новый узел получает CONFIG.BOOTSTRAP_STAKE / BOOTSTRAP_REPUTATION;
   *   - существующий узел сохраняет своё значение;
   *   - значение из тела ИГНОРИРУЕТСЯ всегда, поэтому «назначить себе вес»
   *     больше нечем.
   *
   * Почему порог, а не просто «сохранить как было». На живой БД 2026-11-03
   * все 3 узла имели `stake = 0, reputation = 0`, то есть `routingWeight = 0`.
   * Буквальное «сохранять текущий stake» законсервировало бы мёртвую сеть:
   * `pickWorker` фильтрует `routingWeight > 0` и не вернул бы никого никогда.
   * Поэтому ноль считается «ещё не назначено» и заменяется на bootstrap. */
  const existing = get(
    'SELECT stake, reputation, rsaPublicKeyPem, tier, publicUrl FROM nodes WHERE address = ?',
    [address]);
  /* Bootstrap — привилегия белого списка (2.29.25). Вне списка новый узел
   * получает 0/0: он виден в реестре, но не получает веса, не попадает в
   * выдачу и не может печатать награду. Существующий узел сохраняет своё
   * значение: уже выданное не отзывается этой правкой. */
  const bootstrapAllowed = pilotBootstrapEligible(address);
  const finalStake = existing && Number(existing.stake) > 0
    ? Number(existing.stake)
    : (bootstrapAllowed ? CONFIG.BOOTSTRAP_STAKE : 0);
  const finalReputation = existing && Number(existing.reputation) > 0
    ? Number(existing.reputation)
    : (bootstrapAllowed ? CONFIG.BOOTSTRAP_REPUTATION : 0);
  const rw = routingWeight(finalStake, finalReputation);
  /* INSERT OR REPLACE затирает строку целиком. Поле, не переданное в этом
   * запросе, не должно терять ранее сохранённое значение: клиент может
   * перерегистрировать узел, не повторяя ключ или тир. Для tier это особенно
   * важно: backfill выставил expert по факту работы, а клиент, не знающий о
   * тирах, сбросил бы его в base первым же запросом и вывел себя из комитета. */
  const pubKey = rsaPublicKeyPem !== undefined
    ? (rsaPublicKeyPem || null)
    : (existing ? existing.rsaPublicKeyPem : null);
  /* tier — ТОЛЬКО из прежней записи, никогда из тела.
   * Присланное значение проверяется на допустимость (чтобы опечатка не
   * проходила молча), но не записывается: иначе клиент сам себе выставлял
   * `expert` и попадал в пул валидаторов без всякой проверки железа.
   * Как следствие, единственный путь получить expert сейчас — backfill по
   * work_receipts при старте сервера. Это ограничение, а не решение:
   * нужен эндпоинт аттестации (отдельная задача). */
  const finalTier = existing?.tier || 'base';
  /* publicUrl — та же логика, что у ключа и тира: не передан → сохраняется
   * прежний. Сброс в NULL при перерегистрации стёр бы единственный адрес
   * узла, а клиент, не знающий о поле, сделал бы это первым же запросом. */
  const finalPublicUrl = nodePublicUrl !== null
    ? nodePublicUrl
    : (existing ? (existing.publicUrl || null) : null);
  /* TEE-флаг пишется ТОЛЬКО из одобренной аттестации. Заявка (pending)
   * привилегий не даёт: иначе «аттестован» означало бы «попросил».
   * Пока доверенной стороны нет, флаг остаётся 0 у всех — это честное
   * состояние [SPEC / ROADMAP], а не недоделка. */
  const teeApproved = get(
    `SELECT 1 AS ok FROM node_attestations
      WHERE workerAddress = ? AND status = 'approved' LIMIT 1`, [address]);
  const teeFlag = teeApproved ? 1 : 0;
  run('INSERT OR REPLACE INTO nodes (address, stake, reputation, isTeeAttested, routingWeight, rsaPublicKeyPem, tier, publicUrl) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [address, finalStake, finalReputation, teeFlag, rw, pubKey, finalTier, finalPublicUrl]);
  run(`INSERT INTO balances (address, balanceTar, stakedTar, updatedAt) VALUES (?, 0, ?, ?)
       ON CONFLICT(address) DO UPDATE SET stakedTar = excluded.stakedTar, updatedAt = excluded.updatedAt`,
    [address, finalStake, new Date().toISOString()]);
  res.json({ address, stake: finalStake, reputation: finalReputation,
    bootstrapGranted: bootstrapAllowed,
    isTeeAttested: teeFlag === 1, routingWeight: rw, tier: finalTier,
    validatorEligible: ['expert', 'heavy'].includes(finalTier),
    onionCapable: Boolean(pubKey),
    /* Отдаём сохранённый адрес, а не присланный: клиент должен видеть, что
     * реально легло в реестр, — иначе расхождение обнаружится только через
     * /p2p/status, когда исправлять его будет уже поздно. */
    publicUrl: finalPublicUrl,
    publicUrlHost: finalPublicUrl ? new URL(finalPublicUrl).hostname : null });
});

/* --- Аттестация железа: заявка без выдачи ---------------------------------
 *
 * Зачем вообще эндпоинт, если он ничего не одобряет. Без него `tier: expert`
 * получается ТОЛЬКО backfill'ом по `work_receipts` при старте, то есть узел,
 * который ещё не выполнял expert-работу, не может в неё попасть никогда.
 * Замкнутый круг: нет работы → нет тира, нет тира → нет работы. Заявка
 * разрывает круг, не раздавая привилегий.
 *
 * Что он НЕ делает и почему это не лень:
 *   - не проверяет подпись TPM/SGX/SEV — аппаратной аттестации в проекте нет;
 *     `isTeeAttested` — это флаг в базе, а не результат проверки (записано в
 *     PROJECT-HISTORY как ложное утверждение, которое нельзя повторять);
 *   - не ставит `tier = 'expert'`. Выдать expert за один POST значит вернуть
 *     дыру `2.17.13`, где клиент сам себе выставлял тир и попадал в пул
 *     валидаторов. Поэтому статус всегда `pending`: заявка записана, решение
 *     не принято — это честное состояние, а не недоделка.
 *
 * Настоящая проверка железа — отдельная работа (`[SPEC / ROADMAP]`), и ей
 * нужен не эндпоинт, а доверенная сторона, которая замерит железо. */
app.post('/node/attest', (req, res) => {
  const body = req.body || {};
  const address = typeof body.workerAddress === 'string' ? body.workerAddress.trim().toLowerCase() : '';
  if (!address) {
    return res.status(400).json({ error: 'workerAddress is required' });
  }
  /* Тот же формат, что в `/node` и handshake. Иначе заявка ляжет в таблицу по
   * адресу, который не совпадает ни с одной записью `nodes`, и искать её
   * потом будет не у чего. */
  if (!/^0x[0-9a-f]{40}$/.test(address)) {
    return res.status(400).json({ error: 'workerAddress must match 0x + 40 hex', got: address });
  }

  const ATT_TIERS = ['expert', 'heavy'];
  const requestedTier = String(body.tier ?? 'expert').trim().toLowerCase();
  if (!ATT_TIERS.includes(requestedTier)) {
    return res.status(400).json({
      error: `tier must be one of ${ATT_TIERS.join('/')}`,
      got: requestedTier,
      note: 'nano/base не требуют аттестации: они не дают места в комитете',
    });
  }

  /* Метод обязан быть назван клиентом. Свободная строка была бы дырой в
   * отчётности: «attest: ok» без указания, ЧЕМ проверяли, не отличимо от
   * вымысла, и через месяц нельзя ответить, что именно заявлял узел. */
  const METHOD_RE = /^[a-z0-9][a-z0-9._-]{2,40}$/;
  const method = String(body.method ?? '').trim().toLowerCase();
  if (!METHOD_RE.test(method)) {
    return res.status(400).json({
      error: 'method is required',
      got: body.method ?? null,
      allowed_examples: ['user-supplied-report', 'tpm2-quote', 'sev-snp-report'],
      note: 'назовите, чем замеряли: без этого заявка неотличима от вымысла',
    });
  }

  /* Узел должен существовать: заявка на несуществующий адрес не станет
   * ничем, а молча принять её — значит создавать видимость очереди. */
  const node = get('SELECT address, tier, stake FROM nodes WHERE LOWER(address) = LOWER(?) LIMIT 1', [address]);
  if (!node) {
    return res.status(404).json({
      error: 'UNKNOWN_NODE',
      note: 'сначала зарегистрируйте узел через POST /node',
      workerAddress: address,
    });
  }

  /* Доказательство сохраняется как пришло, но не разбирается: разбирать
   * нечем. NULL допустим: заявка без доказательства тоже заявка, и она
   * честно останется без доказательства. */
  let evidenceJson = null;
  if (body.evidence !== undefined && body.evidence !== null) {
    try {
      evidenceJson = JSON.stringify(body.evidence);
    } catch (_e) {
      return res.status(400).json({ error: 'evidence must be JSON-serializable' });
    }
  }

  const now = Date.now();
  run(`INSERT INTO node_attestations (workerAddress, requestedTier, method, evidenceJson, status, createdAt)
       VALUES (?, ?, ?, ?, 'pending', ?)`, [address, requestedTier, method, evidenceJson, now]);
  const row = get('SELECT id, createdAt FROM node_attestations WHERE workerAddress = ? ORDER BY id DESC LIMIT 1', [address]);

  res.status(202).json({
    ok: true,
    accepted: true,
    /* 202, а не 201: ресурс (одобренный тир) не создан. Заявка принята — это
     * ровно то, что произошло, и код это отражает. */
    attestationId: row ? row.id : null,
    workerAddress: address,
    requestedTier,
    method,
    status: 'pending',
    approved: false,
    tierNow: node.tier || 'base',
    tierChanged: false,
    /* Главное поле ответа. Клиент должен узнать из ответа, а не из
     * документации, что тир НЕ выдан: иначе через сутки он будет искать
     * причину, почему `validatorEligible` всё ещё false. */
    note: 'Заявка записана со статусом pending. Тир НЕ выдан: аппаратной аттестации в проекте нет, одобрять нечем. expert по-прежнему присваивается только backfill\'ом по work_receipts.',
    roadmap: '[SPEC / ROADMAP] проверка TPM/SGX/SEV требует доверенной стороны, которая замерит железо',
  });
});

app.get('/node/attest/:address', (req, res) => {
  const address = String(req.params.address || '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address)) {
    return res.status(400).json({ error: 'address must match 0x + 40 hex' });
  }
  /* История, а не только последняя заявка: узел может заявляться повторно
   * другим методом, и «последняя» скрыла бы предыдущие попытки. */
  const rows = all(
    'SELECT id, requestedTier, method, status, createdAt FROM node_attestations WHERE workerAddress = ? ORDER BY id DESC LIMIT 20',
    [address],
  );
  const node = get('SELECT tier FROM nodes WHERE LOWER(address) = LOWER(?) LIMIT 1', [address]);
  res.json({
    workerAddress: address,
    tierNow: node ? (node.tier || 'base') : null,
    total: rows.length,
    /* Считаем отдельно, чтобы отсутствие одобренных было видно числом, а
     * не выводом из пустого списка. */
    approvedCount: rows.filter(r => r.status === 'approved').length,
    pendingCount: rows.filter(r => r.status === 'pending').length,
    attestations: rows.map(r => ({
      id: r.id, requestedTier: r.requestedTier, method: r.method,
      status: r.status, createdAt: r.createdAt,
      createdAtIso: new Date(Number(r.createdAt)).toISOString(),
    })),
    note: 'status=approved не выставляется: аппаратной аттестации нет',
  });
});

app.get('/nodes', (_req, res) => {
  res.json(all('SELECT address, stake, reputation, routingWeight, isTeeAttested, tier FROM nodes')
    .map(r => ({ address: r.address, stake: r.stake, reputation: r.reputation,
      routingWeight: r.routingWeight, isTeeAttested: !!r.isTeeAttested,
      tier: r.tier || 'base', validatorEligible: ['expert', 'heavy'].includes(r.tier || 'base') })));
});

app.get('/node/:address', (req, res) => {
  const row = get('SELECT * FROM nodes WHERE address = ?', [req.params.address]);
  if (!row) return res.status(404).json({ error: 'Node not found' });
  res.json({ address: row.address, stake: row.stake, reputation: row.reputation,
    routingWeight: row.routingWeight, isTeeAttested: !!row.isTeeAttested,
    tier: row.tier || 'base', validatorEligible: ['expert', 'heavy'].includes(row.tier || 'base') });
});

/* --- Adapters (LoRA royalty получает реальный автор) --- */
app.post('/adapter', (req, res) => {
  const { adapterId, authorAddress, baseModel, domain } = req.body || {};
  if (typeof adapterId !== 'string' || !adapterId.length) {
    return res.status(400).json({ error: 'adapterId is required' });
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(authorAddress || ''))) {
    return res.status(400).json({ error: 'authorAddress must be a 0x-prefixed 40-hex address' });
  }
  run(`INSERT INTO adapters (adapterId, authorAddress, baseModel, domain, royaltyRate) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(adapterId) DO UPDATE SET authorAddress = excluded.authorAddress, baseModel = excluded.baseModel, domain = excluded.domain`,
    [adapterId, authorAddress, baseModel || BASE_MODEL, domain || null, CONFIG.LORA_ROYALTY_RATE]);
  res.json({ adapterId, authorAddress, baseModel: baseModel || BASE_MODEL, domain: domain || null, royaltyRate: CONFIG.LORA_ROYALTY_RATE });
});

/* --- Каталог моделей (Волна 1: справочник для будущего Auto-Router) ---
 * Отдаётся без секретов: ни ключей, ни URL с токенами. Только то, что
 * нужно клиенту и роутеру для выбора модели. */
app.get('/models', (_req, res) => {
  const rows = all(`SELECT modelId, provider, tier, contextWindow, costPer1M,
      reserveRequiredUsd, rpmLimit, rpdLimit, strengths, minRamGb, isFree,
      isAvailable, license, allowsTraining, tosUrl, lastChecked
    FROM model_registry ORDER BY tier, modelId`);
  /* SQLite хранит BOOLEAN как 0/1, а клиент ждёт настоящий boolean:
   * 0 в JSON — truthy-ловушка для любого, кто пишет `if (m.isFree)`. */
  const models = rows.map(m => ({
    ...m,
    isFree: m.isFree === 1,
    isAvailable: m.isAvailable === 1,
    allowsTraining: m.allowsTraining === 1,
  }));
  res.json({ count: models.length, models });
});

/* --- Opt-in на дистилляцию ---
 * Согласие хранится по userId. Отсутствие строки = отказ: молчание не
 * считается согласием, иначе первая же дистилляция соберёт чужие данные
 * без права на это. */
app.post('/consent', (req, res) => {
  const { userId, isOptIn } = req.body || {};
  if (typeof userId !== 'string' || !userId.trim()) {
    return res.status(400).json({ error: 'userId required', got: typeof userId });
  }
  if (typeof isOptIn !== 'boolean') {
    return res.status(400).json({ error: 'isOptIn must be boolean', got: typeof isOptIn });
  }
  const id = userId.trim();
  const now = new Date().toISOString();
  run(`INSERT INTO user_consent (userId, is_opt_in, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(userId) DO UPDATE SET is_opt_in = excluded.is_opt_in,
       updated_at = excluded.updated_at`,
    [id, isOptIn ? 1 : 0, now]);

  /* Отзыв согласия — это не флаг, а удаление права на данные.
   *
   * Что снимается: неиспользованные пары УДАЛЯЮТСЯ (они ещё не ушли в
   * обучение, значит их не должно остаться ни в буфере, ни в следующем
   * JSONL). Использованные — обезличиваются: текст промпта стирается,
   * потому что он и есть персональные данные. Структура строки остаётся,
   * иначе поехали бы счётчики и уже посчитанная статистика по доменам.
   *
   * ПОЧЕМУ НЕ DELETE ВСЕГО: на использованные пары ссылается адаптер,
   * который мог быть принят комитетом. Удалить историю обучения — значит
   * сделать происхождение весов недоказуемым. */
  let deletedPrefixes = 0;
  let scrubbed = 0;
  if (!isOptIn) {
    deletedPrefixes = Number(run(
      `DELETE FROM distillation_buffer WHERE userId = ? AND usedInTraining = 0`,
      [id])?.changes ?? 0);
    scrubbed = Number(run(
      `UPDATE distillation_buffer SET promptText = NULL
        WHERE userId = ? AND promptText IS NOT NULL`,
      [id])?.changes ?? 0);
  }
  res.json({ userId: id, isOptIn, updatedAt: now,
    revoke: isOptIn ? null : { deletedUnused: deletedPrefixes, scrubbedUsed: scrubbed } });
});

app.get('/consent/:userId', (req, res) => {
  const id = String(req.params.userId || '').trim();
  if (!id) return res.status(400).json({ error: 'userId required' });
  const row = get('SELECT is_opt_in, updated_at FROM user_consent WHERE userId = ?', [id]);
  /* Нет строки — нет согласия. Отдаём 200, а не 404: для клиента это
   * валидный ответ «не разрешено», а не ошибка запроса. */
  if (!row) return res.json({ userId: id, isOptIn: false, updatedAt: null });
  res.json({ userId: id, isOptIn: row.is_opt_in === 1, updatedAt: row.updated_at });
});

/* --- Волна 7: запись оценённого ответа в буфер дистилляции ---
 *
 * Вызывается после лайка/дизлайка в PWA. Три независимых условия, и все три
 * обязательны: согласие пользователя, лицензия модели и отсутствие PII.
 * Проверяются ДО записи, а не при обучении: пара с PII не должна полежать
 * в буфере «до проверки» — она там уже персональные данные.
 *
 * Отказ не считается ошибкой клиента: 200 с status:'ignored' и причиной.
 * 4xx здесь означал бы «повтори запрос», а повторять нечего. */
const DISTILL_TEXT_MAX = 20000;
app.post('/distill/record', async (req, res) => {
  const body = req.body || {};
  const { userId, modelId, domain, promptText, response, rating } = body;

  if (rating !== 1 && rating !== -1) {
    return res.status(400).json({ error: 'RATING_MUST_BE_1_OR_MINUS_1', got: rating });
  }
  for (const [name, value] of [['userId', userId], ['modelId', modelId], ['response', response]]) {
    if (typeof value !== 'string' || !value.trim()) {
      return res.status(400).json({ error: `${name} must be a non-empty string` });
    }
  }
  if (typeof promptText !== 'string' || !promptText.trim()) {
    return res.status(400).json({ error: 'promptText must be a non-empty string' });
  }
  /* Ограничение длины: строка в SQLite не проверяет VARCHAR, и один запрос
   * на 50 МБ раздул бы БД, которую потом надо бэкапить целиком. */
  if (promptText.length > DISTILL_TEXT_MAX || response.length > DISTILL_TEXT_MAX) {
    return res.status(400).json({ error: `promptText/response must be <= ${DISTILL_TEXT_MAX} chars` });
  }
  if (domain !== undefined && domain !== null && typeof domain !== 'string') {
    return res.status(400).json({ error: 'domain must be a string' });
  }

  const consent = get('SELECT is_opt_in FROM user_consent WHERE userId = ?', [userId.trim()]);
  const model = get('SELECT allowsTraining FROM model_registry WHERE modelId = ?', [modelId.trim()]);

  if (!consent || consent.is_opt_in !== 1) {
    return res.json({ status: 'ignored', reason: 'no_opt_in' });
  }
  if (!model) {
    return res.json({ status: 'ignored', reason: 'unknown_model' });
  }
  if (model.allowsTraining !== 1) {
    return res.json({ status: 'ignored', reason: 'license_restricted' });
  }

  let pii;
  try {
    pii = await piiClassifier.classify(promptText);
  } catch (err) {
    /* Классификатор недоступен — это не «чисто». Отказ, а не пропуск:
     * неизвестный результат проверки нельзя трактовать как успешный. */
    return res.json({ status: 'ignored', reason: 'pii_check_unavailable', detail: err.message });
  }
  if (pii.blocked) {
    return res.json({ status: 'ignored', reason: 'pii_detected', matches: pii.matches || [] });
  }

  const id = crypto.randomUUID();
  const promptHash = crypto.createHash('sha256').update(promptText).digest('hex');
  /* Шифруем ОБА поля до записи (2.23.3). Хеш считается по ОТКРЫТОМУ тексту:
   * он и нужен для сверки с тем, что было отправлено, поэтому после
   * шифрования его не пересчитать.
   *
   * Что кладём в ответ клиенту: promptHash и pii-статус, но НЕ текст —
   * клиент его только что прислал сам, а эхо в ответе не нужно.
   * В БД не остаётся открытого текста. Если `encryptSecret` вернёт null
   * (ключа нет или текст пустой), запись отменяем — silently сохранять
   * открытым текстом было бы ровно тем дефектом, который здесь закрывается. */
  const encPrompt = encryptSecret(promptText);
  const encResponse = encryptSecret(response);
  if (!encPrompt || !encResponse) {
    return res.status(503).json({
      error: 'ENCRYPTION_UNAVAILABLE',
      note: 'Ключ шифрования недоступен — пара не сохранена, открытым текстом не пишем',
    });
  }
  run(`INSERT INTO distillation_buffer
         (id, promptHash, promptText, response, rating, modelId, domain, userId, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, promptHash, encPrompt, encResponse, rating, modelId.trim(),
      (domain || 'general').trim(), userId.trim(), Date.now()]);

  res.json({ status: 'recorded', id, promptHash, encrypted: true,
    pii: { checked: true, nerUsed: Boolean(pii.nerUsed) } });
});

/* --- Волна 7: ручной или cron-триггер обучения ---
 *
 * Обучение не запускается: mock_train.py возвращает pending_gpu. Статус
 * insufficient_data — не ошибка, а факт «пар меньше порога», поэтому 200. */
app.post('/knowledge/trigger-train', (req, res) => {
  const body = req.body || {};
  const domain = typeof body.domain === 'string' ? body.domain.trim() : '';
  if (!domain) return res.status(400).json({ error: 'domain required' });
  const minPairs = Number.isInteger(body.minPairs) ? body.minPairs : undefined;
  if (minPairs !== undefined && (minPairs < 1 || minPairs > 100000)) {
    return res.status(400).json({ error: 'minPairs must be 1..100000' });
  }
  try {
    const result = knowledgeCoordinator.triggerTrainingPipeline(domain, { minPairs });
    res.json(result);
  } catch (err) {
    const code = String(err.message || '');
    const status = code.startsWith('INVALID_DOMAIN') ? 400 : 500;
    res.status(status).json({ error: code });
  }
});

/* --- Волна 7: запуск Benchmark Gate ---
 *
 * Комитет выбирается детерминированным жребием и блокирует стейк. Голоса
 * приходят отдельно, в /knowledge/benchmark-vote. */
app.post('/knowledge/benchmark-gate', (req, res) => {
  const body = req.body || {};
  const adapterHash = typeof body.adapterHash === 'string' ? body.adapterHash.trim() : '';
  if (!adapterHash) return res.status(400).json({ error: 'MISSING_ADAPTER_HASH' });
  try {
    res.json(knowledgeCoordinator.triggerBenchmarkGate(adapterHash));
  } catch (err) {
    const code = String(err.message || '');
    const status = code.startsWith('INSUFFICIENT_VALIDATORS')
      || code.startsWith('COMMITTEE_STAKE_LOCK_FAILED') ? 409 : 500;
    res.status(status).json({ error: code });
  }
});

/* --- Волна 7: приём голосов комитета (кворум 4 из 5) ---
 *
 * Один валидатор — один голос: ретрай обновляет оценку, а не добавляет
 * вторую (UNIQUE(adapterHash, validatorId)). Иначе пятикратный повтор
 * одного узла выглядел бы как кворум. */
const BENCHMARK_EPSILON = 0.01;
const BENCHMARK_QUORUM = 4;
const BENCHMARK_VOTES_REQUIRED = 5;

app.post('/knowledge/benchmark-vote', (req, res) => {
  const body = req.body || {};
  const { adapterHash, validatorId, score, baselineScore } = body;

  if (typeof adapterHash !== 'string' || !adapterHash.trim()) {
    return res.status(400).json({ error: 'adapterHash required' });
  }
  if (typeof validatorId !== 'string' || !validatorId.trim()) {
    return res.status(400).json({ error: 'validatorId required' });
  }
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    return res.status(400).json({ error: 'score must be a finite number' });
  }
  /* baseline обязателен: без него сравнение шло бы с нулём, и модель,
   * которая хуже базовой, но лучше нуля, считалась бы улучшением. */
  if (typeof baselineScore !== 'number' || !Number.isFinite(baselineScore)) {
    return res.status(400).json({ error: 'baselineScore must be a finite number' });
  }

  const adapter = get('SELECT status FROM adapter_versions WHERE adapterHash = ?', [adapterHash.trim()]);
  if (!adapter) {
    /* Голос за несуществующий адаптер никуда не ведёт: отдаём 404, а не
     * 500 от сработавшего внешнего ключа. */
    return res.status(404).json({ error: 'ADAPTER_NOT_FOUND', adapterHash });
  }

  const runId_ = crypto.randomUUID();
  run(`INSERT INTO benchmark_runs (runId, adapterHash, validatorId, score)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(adapterHash, validatorId) DO UPDATE SET
         score = excluded.score,
         timestamp = CURRENT_TIMESTAMP`,
    [runId_, adapterHash.trim(), validatorId.trim(), score]);

  const runs = all(`SELECT validatorId, score FROM benchmark_runs
                     WHERE adapterHash = ? ORDER BY validatorId ASC`, [adapterHash.trim()]);

  if (runs.length < BENCHMARK_VOTES_REQUIRED) {
    return res.json({ status: 'vote_recorded', votesCollected: runs.length,
      votesRequired: BENCHMARK_VOTES_REQUIRED });
  }

  const positive = runs.filter((r) => Number(r.score) > baselineScore + BENCHMARK_EPSILON);
  const newStatus = positive.length >= BENCHMARK_QUORUM ? 'accepted' : 'rejected';
  const avg = runs.reduce((s, r) => s + Number(r.score), 0) / runs.length;

  /* WHERE status IN ('pending','pending_gpu') делает финализацию ровно
   * однократной: повторный голос после решения не должен ни переписать
   * вердикт, ни снять стейк второй раз. */
  const updated = run(`UPDATE adapter_versions
                          SET status = ?, evalScore = ?, signedByCommittee = ?
                        WHERE adapterHash = ? AND status IN ('pending', 'pending_gpu')`,
    [newStatus, Number(avg.toFixed(4)),
      JSON.stringify(runs.map((r) => r.validatorId)), adapterHash.trim()]);

  const finalizedNow = Number(updated?.changes) === 1;
  let releasedStakes = 0;
  if (finalizedNow) {
    /* Залог возвращается после решения: держать его дальше нечем —
     * слэшинг относится к Фазе 3 и в этой сборке не реализован. */
    for (const r of runs) {
      try {
        /* Считаем ФАКТИЧЕСКИ снятые блокировки, а не число попыток:
         * голос мог прийти от id, у которого нет счёта в balances, и
         * отчитаться «снято 5» значило бы показать операцию, которой не было. */
        const rel = knowledgeCoordinator.releaseStake(r.validatorId);
        if (Number(rel?.changes) === 1) releasedStakes++;
      } catch (_e) { /* один сбой не отменяет остальные возвраты */ }
    }
  }

  /* При повторном голосе после решения вердикт берётся ИЗ БД, а не из
   * пересчёта: голоса уже не меняют статус (UPDATE ограничен pending), и
   * отдавать пересчитанное значение значило бы показать «rejected» для
   * адаптера, который в базе accepted. */
  const finalRow = get('SELECT status, evalScore FROM adapter_versions WHERE adapterHash = ?',
    [adapterHash.trim()]);

  res.json({
    status: finalizedNow ? 'finalized' : 'already_finalized',
    adapterStatus: finalRow?.status ?? newStatus,
    positiveVotes: positive.length,
    votesCollected: runs.length,
    quorumRequired: BENCHMARK_QUORUM,
    avgScore: Number(finalRow?.evalScore ?? avg.toFixed(4)),
    releasedStakes,
    stakeReleasedPerValidator: knowledgeLoop.VALIDATOR_STAKE_LOCK_TAR,
  });
});

/* --- Волна 7: состояние Knowledge Loop ---
 *
 * Отдаёт то, что реально лежит в трёх таблицах, и явно помечает
 * незавершённое: обучение на GPU не запускалось ни разу. */
app.get('/knowledge/status', (_req, res) => {
  const buffer = get(`SELECT COUNT(*) AS total,
                             COALESCE(SUM(CASE WHEN usedInTraining = 0 THEN 1 ELSE 0 END), 0) AS unused,
                             COALESCE(SUM(CASE WHEN usedInTraining = 1 THEN 1 ELSE 0 END), 0) AS used,
                             COALESCE(SUM(CASE WHEN promptText IS NULL THEN 1 ELSE 0 END), 0) AS scrubbed,
                             COUNT(DISTINCT domain) AS domains
                        FROM distillation_buffer`);
  const adapters = all(`SELECT adapterHash, domain, baseModel, status, evalScore, createdAt
                          FROM adapter_versions ORDER BY createdAt DESC, adapterHash ASC LIMIT 20`);
  const votes = get(`SELECT COUNT(*) AS total, COUNT(DISTINCT adapterHash) AS adapters
                       FROM benchmark_runs`);
  const byStatus = all(`SELECT status, COUNT(*) AS c FROM adapter_versions GROUP BY status`);
  const optIn = get('SELECT COUNT(*) AS c FROM user_consent WHERE is_opt_in = 1');

  res.json({
    phase: '2.5 [SPEC / ROADMAP]',
    training: {
      implemented: false,
      reason: 'LoRA training requires GPU (RunPod/Modal). mock_train.py returns pending_gpu.',
      minPairsForTraining: knowledgeLoop.MIN_PAIRS_FOR_TRAINING,
    },
    benchmarkGate: {
      committeeSize: knowledgeLoop.REQUIRED_COMMITTEE_SIZE,
      quorumRequired: BENCHMARK_QUORUM,
      stakeLockedTar: knowledgeLoop.VALIDATOR_STAKE_LOCK_TAR,
      votingImplemented: true,
      verificationImplemented: false,
      verificationReason: 'verifyAdapter() is a stub: no benchmark harness in this build',
    },
    buffer: {
      total: Number(buffer?.total || 0),
      unused: Number(buffer?.unused || 0),
      used: Number(buffer?.used || 0),
      scrubbed: Number(buffer?.scrubbed || 0),
      domains: Number(buffer?.domains || 0),
    },
    consent: { optInUsers: Number(optIn?.c || 0) },
    adapters: { total: adapters.length, byStatus },
    votes: { total: Number(votes?.total || 0), adapters: Number(votes?.adapters || 0) },
    recentAdapters: adapters.map((a) => ({ ...a, evalScore: Number(a.evalScore) })),
  });
});

app.get('/adapters', (_req, res) => res.json(all('SELECT adapterId, authorAddress, baseModel, domain, royaltyRate, deleted_at FROM adapters ORDER BY adapterId')));

/* --- Soft delete адаптера ---
 * Физического удаления нет: на адаптер ссылаются уже выплаченные чеки, и
 * DELETE осиротил бы историю роялти. DELETE /adapter/:id только ставит
 * deleted_at, после чего новые работы на адаптер отклоняются (409), а
 * выплаченное и история остаются нетронутыми. Идемпотентно. */
app.delete('/adapter/:adapterId', (req, res) => {
  const { adapterId } = req.params;
  const row = get('SELECT adapterId, deleted_at FROM adapters WHERE adapterId = ?', [adapterId]);
  if (!row) return res.status(404).json({ error: 'adapter not found', adapterId });
  if (row.deleted_at) {
    return res.json({ adapterId, deleted_at: row.deleted_at, alreadyDeleted: true });
  }
  const deletedAt = new Date().toISOString();
  run('UPDATE adapters SET deleted_at = ? WHERE adapterId = ?', [deletedAt, adapterId]);
  res.json({ adapterId, deleted_at: deletedAt, alreadyDeleted: false });
});

/* --- Work: единственная точка начисления ---
 * Тело: { workerAddress, tokens, tier, adapterId?, response?, clientAddress?, actionId? }
 * Возвращает детализацию и накопительный чек с подписью Ed25519. */
/* Ключ, которому принадлежит адрес воркера.
 *
 * Два источника, и оба нужны. `ws_worker_auth` — воркер, прошедший
 * handshake. `tar_id` — устройство/PWA, зарегистрировавшее TarNet ID через
 * `POST /id/register`. Если смотреть только в первую таблицу, подпись `/work`
 * закрыла бы работу вместе с дырой: PWA nano-тира зовёт `/work` своим адресом,
 * и её ключа в `ws_worker_auth` нет.
 *
 * `null` значит «ключ не известен» — тогда подписывать нечем, и требование
 * подписи сделало бы адрес неработоспособным. Такой адрес проходит дальше:
 * начисление всё равно возможно только на существующий адрес, а чужие
 * начисления проверяются ниже по `client_signature`. */
function workAuthKey(workerAddress) {
  if (!workerAddress) return null;
  const w = get(
    'SELECT pubkeyHex FROM ws_worker_auth WHERE LOWER(workerAddress) = LOWER(?) LIMIT 1',
    [String(workerAddress)],
  );
  if (w && w.pubkeyHex) return { pubkeyHex: String(w.pubkeyHex), source: 'ws_worker_auth' };
  const t = get(
    'SELECT pubkey FROM tar_id WHERE LOWER(address) = LOWER(?) LIMIT 1',
    [String(workerAddress)],
  );
  if (t && t.pubkey) return { pubkeyHex: String(t.pubkey), source: 'tar_id' };
  return null;
}

function handleWork(req, res) {
  const body = req.body || {};
  if (typeof body.workerAddress !== 'string' || !body.workerAddress.length) {
    return res.status(400).json({ error: 'workerAddress is required' });
  }
  const tokens = Number(body.tokens);
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return res.status(400).json({ error: 'tokens must be a positive number', received: body.tokens ?? null });
  }
  /* actionId — ключ идемпотентности. Не строка и не пустая строка значит
   * «не передан»: иначе число 0 или null стали бы ключом и склеили бы
   * разные работы в одну. */
  if (body.actionId !== undefined && body.actionId !== null
      && (typeof body.actionId !== 'string' || !body.actionId.length)) {
    return res.status(400).json({ error: 'actionId must be a non-empty string when provided', actionId: body.actionId });
  }

  /* Самоплата — отказ на входе (2.29.24). Проверка в recordWork остаётся
   * второй линией: сюда можно попасть обходным путём, а ядро должно
   * отказывать само. Комментарий о границах защиты — в recordWork. */
  if (body.clientAddress && String(body.clientAddress).toLowerCase() === String(body.workerAddress).toLowerCase()) {
    return res.status(400).json({
      error: 'SELF_DEALING',
      code: 'SELF_DEALING',
      note: 'clientAddress и workerAddress совпадают: самоплата запрещена',
      charged: false,
    });
  }

  /* Гейт оплаты — до подписи и до любых записей (2.29.24). Ядро проверяет
   * то же самое, но позже: без этой строки неоплаченный запрос успевал
   * пройти ввод и вернуть 400 «не хватает клиента» вперемешку с ошибками
   * формы. Здесь отказ однозначен: 402, платить некому или нечем. */
  if (CONFIG.REQUIRE_PAYMENT && !body.clientAddress) {
    return res.status(402).json({
      error: 'CLIENT_REQUIRED',
      code: 'CLIENT_REQUIRED',
      note: 'clientAddress обязателен: /work без оплаты не начисляет',
      charged: false,
    });
  }

  /* Подпись клиента — обязательна, если назван плательщик (2.29.25).
   *
   * До этой правки подпись клиента проверялась, только если её прислали:
   * `checkClientSignature` возвращал `{ok:true, present:false}`. Следствие
   * было хуже, чем «нет дополнительной защиты»: любой владелец ключа воркера
   * (привязка через `/worker/handshake` — TOFU, без выкупа) мог назвать
   * `clientAddress` любого кошелька с деньгами и получить награду за его
   * счёт. Запрет самоплаты (2.29.24) закрывает только «заплатить себе», а
   * «заплатить чужими деньгами» оставался открыт.
   *
   * Правило: есть `clientAddress` — есть списание — нужна подпись. Не «если
   * прислана». `debit(clientAddress, gross)` вызывается безусловно при
   * наличии адреса, поэтому обойти это поле нельзя.
   *
   * Исключение одно и названо явно: стенд (`DEMO_MODE=1` и одновременно
   * `TARNET_REQUIRE_PAYMENT=0`). Там денег нет, и 1400+ проверок арифметики
   * дёргают `/work` с меткой клиента, не подписывая её. На проде гейт
   * оплаты включён, поэтому демо-исключение не срабатывает. */
  const rawClientSignature = body.client_signature ?? body.clientSignature;
  if (body.clientAddress && !rawClientSignature) {
    const demoStand = CONFIG.DEMO_MODE === true && CONFIG.REQUIRE_PAYMENT === false;
    if (!demoStand) {
      return res.status(401).json({
        error: 'CLIENT_SIGNATURE_REQUIRED',
        code: 'CLIENT_SIGNATURE_REQUIRED',
        message: 'Ошибка подписи. Попробуйте обновить страницу или перезайти в кошелёк. Если не помогает — напишите нам.',
        note: 'clientAddress назван — подпись клиента обязательна: платить чужими деньгами нельзя',
        charged: false,
        payload_template: 'clientAddress:workerAddress:tokens:tier:actionId',
      });
    }
  }

  /* Подпись воркера — обязательная.
   *
   * До этого `/work` принимал работу от имени ЛЮБОГО адреса без всякой
   * проверки: адрес виден в публичном `/nodes`, и заявка «я сделал 8192 токена
   * base-тира» начисляла бы награду чужому или подставному адресу. `/worker/poll`
   * закрыт подписью в 2.17.14, а `/work` остался открыт — цель та же, обход
   * дешевле.
   *
   * Что именно подписывается: `TARNET_WORK_SUBMIT:<address>:<tokens>:<tier>:<actionId>:<ts>`.
   * В payload входят tokens, tier и actionId, иначе подпись от работы на 1 токен
   * подошла бы к заявке на 8192 — подписывать надо то, за что платят.
   * `ts` ограничивает переигровку во времени, но не делает запрос
   * идемпотентным: повтор с тем же actionId всё равно вернёт тот же чек.
   *
   * Разные коды отказа несут разный смысл. `403 SIGNATURE_REQUIRED` — ключ
   * известен, но подпись не прислана (чинится на клиенте). `403 HANDSHAKE_REQUIRED`
   * — ключа нет вовсе (чинится привязкой ключа). `401 BAD_SIGNATURE` — подпись
   * есть, но не сходится. `401 TIMESTAMP_OUT_OF_WINDOW` — часы клиента уехали. */
  const workKey = workAuthKey(body.workerAddress);
  if (!workKey) {
    return res.status(403).json({
      error: 'HANDSHAKE_REQUIRED',
      note: 'К адресу не привязан ключ: сдавать работу без подписи нельзя',
      handshake: 'POST /worker/handshake { pubkey, timestamp, signature: sign("TARNET_WORKER_POLL:<address>:<timestampMs>"), claimedAddress? }',
      alternative: 'или POST /id/register { pubkey } для адреса устройства',
    });
  }

  const rawWorkSig = body.worker_signature ?? body.workerSignature;
  const rawWorkTs = Number(body.worker_ts ?? body.workerTs);
  const workPayloadTemplate = 'TARNET_WORK_SUBMIT:<workerAddress>:<tokens>:<tier>:<actionId>:<timestampMs>';
  if (typeof rawWorkSig !== 'string' || !rawWorkSig || !Number.isFinite(rawWorkTs)) {
    return res.status(403).json({
      error: 'SIGNATURE_REQUIRED',
      note: 'К адресу привязан ключ: заявка без worker_signature и worker_ts не принимается',
      key_source: workKey.source,
      auth_payload_template: workPayloadTemplate,
      skew_ms: POLL_AUTH_SKEW_MS,
    });
  }
  if (Math.abs(Date.now() - rawWorkTs) > POLL_AUTH_SKEW_MS) {
    return res.status(401).json({
      error: 'TIMESTAMP_OUT_OF_WINDOW',
      got: rawWorkTs, server: Date.now(), skew_ms: POLL_AUTH_SKEW_MS,
      auth_payload_template: workPayloadTemplate,
    });
  }

  const workPayload = [
    'TARNET_WORK_SUBMIT',
    String(body.workerAddress).toLowerCase(),
    String(tokens),
    String(body.tier ?? 'base'),
    String(body.actionId ?? ''),
    String(rawWorkTs),
  ].join(':');
  let workSigOk = false;
  try {
    workSigOk = tarIdentity.verifyWithPubkey(workKey.pubkeyHex, workPayload, rawWorkSig);
  } catch (_e) {
    workSigOk = false;
  }
  if (!workSigOk) {
    return res.status(401).json({
      error: 'BAD_SIGNATURE',
      note: 'Подпись не соответствует ключу, привязанному к этому адресу',
      key_source: workKey.source,
      auth_payload_template: workPayloadTemplate,
    });
  }
  /* Подпись клиента, если передана, обязана сойтись. Молча принимать
   * непроверенную подпись хуже, чем не принимать её вовсе. */
  const sig = checkClientSignature(body, {
    workerAddress: body.workerAddress, tokens, tier: body.tier ?? 'base',
  });
  if (!sig.ok) {
    /* Человеческий текст отдельным полем `message`.
     *
     * ПОЧЕМУ НЕ ЗАМЕНА `error`. `error` — машинный код: по нему ветвятся
     * тесты и клиенты, и переименование сломало бы их молча. `message` —
     * то, что показывают человеку, когда у клиента нет своей карты кодов
     * (PWA держит свою, см. `SIGNATURE_ERROR_TEXT` в `app/app.js`). Голое
     * `client_signature rejected` участник пилота прочитать не мог. */
    return res.status(400).json({
      error: 'client_signature rejected',
      message: 'Ошибка подписи. Попробуйте обновить страницу или перезайти в кошелёк. Если не помогает — напишите нам.',
      reason: sig.reason,
      payload: sig.payload,
    });
  }
  try {
    const outcome = recordWork({
      workerAddress: body.workerAddress,
      clientAddress: body.clientAddress,
      tokens,
      tier: body.tier ?? 'base',
      adapterId: body.adapterId,
      response: body.response,
      /* Раньше поле терялось здесь, и повтор запроса получал НОВЫЙ чек (или
       * досчитывался в накопление) с тем же выведенным id. Теперь ключ доходит
       * до ядра: повтор того же actionId — идемпотентный возврат существующего
       * состояния, а не второе начисление. */
      actionId: body.actionId,
      /* Привязка чека к гранту (2.29.25). Грант доказывает право на работу,
       * но не деньги; чек без ссылки на грант нельзя сверить с тем, что
       * воркер действительно выполнял задачу по этому праву. */
      grantTaskId: typeof body.grantTaskId === 'string' ? body.grantTaskId : null,
      /* Ставка комиссии зависит от способа оплаты: 5% обычная, 2% при
       * оплате из внутреннего баланса TAR. Условие — названный клиент:
       * без clientAddress списывать не с кого, и льготная ставка была бы
       * скидкой в никуда. */
      paymentMode: body.clientAddress
        && String(body.paymentMethod || 'TAR').toUpperCase() === 'TAR'
        && String(body.paymentMode || '').toUpperCase() === 'TAR_UTILITY'
        ? 'TAR_UTILITY' : null,
    });

    /* Повтор с тем же ключом. 200, а не 201: нового ресурса не создано.
     * Тело описывает то состояние, в котором работа уже находится — чек либо
     * накопление. Флаг duplicate: true делает повтор отличимым от первого
     * ответа, чтобы клиент не считал его свежим начислением. */
    if (outcome.duplicate) {
      const common = {
        duplicate: true,
        existing: outcome.existing,
        actionId: outcome.actionId,
        workerAddress: outcome.workerAddress,
        tier: outcome.tier,
        adapterId: outcome.adapterId,
        threshold: outcome.threshold,
      };
      if (outcome.existing === 'pending') {
        return res.status(202).json({
          ...common,
          queued: true,
          reason: 'already_pending',
          pending_work: outcome.pending_work,
          receipt: null,
        });
      }
      return res.status(200).json({
        ...common,
        queued: false,
        // Работа уже оплачена: чек существующий, batchedInto — если она была
        // слита в чек большего объёма и своего seq у неё нет.
        batchedInto: outcome.batchedInto ?? null,
        cumulative_receipt: ledger.getCumulativeReceipt(outcome.workerAddress),
        receipt: outcome.receipt,
      });
    }

    /* Работа короче порога не даёт чека: она накоплена. Ответ 202, а не 201:
     * ресурс (чек) не создан, но запрос принят и не потерян. Отдавать 201 с
     * receipt: null значило бы соврать о создании чека. */
    if (outcome.queued) {
      return res.status(202).json({
        queued: true,
        reason: outcome.reason,
        pending_work: outcome.pending_work,
        threshold: outcome.threshold,
        actionId: outcome.actionId,
        workerAddress: outcome.workerAddress,
        tier: outcome.tier,
        adapterId: outcome.adapterId,
        receipt: null,
      });
    }

    /* Провал проверки качества: работы не было, значит ни чека, ни накопления.
     * 422, а не 400: запрос корректен по форме, но результат непригоден. */
    if (outcome.rejected) {
      return res.status(422).json({
        queued: false,
        reason: outcome.reason,
        actionId: outcome.actionId,
        workerAddress: outcome.workerAddress,
        tier: outcome.tier,
        quality: outcome.quality,
        receipt: null,
      });
    }

    const { receipt, settled, quality, conservation, epoch, emissionTar, released, payment } = outcome;

    res.status(201).json({
      // Совместимое имя из спецификации dPoUW.
      cumulative_receipt: ledger.getCumulativeReceipt(body.workerAddress),
      receipt,
      breakdown: {
        cwu: settled.cwu.cwu,
        kappa: settled.cwu.kappa,
        gamma: settled.cwu.gamma,
        tier: settled.cwu.tier,
        tokens: settled.cwu.tokens,
        feeRewardTar: settled.fee.worker,
        feeGrossTar: settled.fee.gross,
        blockRewardTar: settled.block.amount,
        rewardTar: settled.workerTotal,
        burnTar: settled.burnTotal,
        treasuryTar: settled.treasuryTotal,
        royaltyTar: settled.royaltyTotal,
      },
      quality,
      conservation,
      payment,
      batchedFrom: outcome.batchedFrom || [],
      tokensUsed: outcome.tokensUsed,
      epoch: { index: epoch, emissionTar: Number(emissionTar.toFixed(6)), releasedTar: released },
      rate: Number((settled.workerTotal).toFixed(6)),
    });
  } catch (e) {
    if (e.code === 'BAD_TIER') return res.status(400).json({ error: e.message, tier: req.body?.tier ?? null });
    if (e.code === 'UNKNOWN_WORKER') return res.status(400).json({ error: e.message, workerAddress: req.body?.workerAddress });
    if (e.code === 'SELF_DEALING') return res.status(400).json({ error: e.message, code: 'SELF_DEALING', charged: false });
    if (e.code === 'ADAPTER_DELETED') return res.status(409).json({ error: e.message, adapterId: req.body?.adapterId ?? null });
    /* Тот же actionId уже принадлежит другому воркеру — это не ретрай, а
     * конфликт ключей. Вернуть чужой чек значило бы отдать его первому, кто
     * угадает id. */
    if (e.code === 'ACTION_ID_CONFLICT') return res.status(409).json({ error: e.message, actionId: req.body?.actionId ?? null });
    /* Ссылка на грант не того формата — 400, а не 500: запрос корректен по
     * остальным полям, чинится клиентом. Молча записать мусор в чек хуже:
     * аудит решил бы, что чек привязан к праву. */
    if (e.code === 'BAD_GRANT_TASK_ID') return res.status(400).json({ error: e.message, code: 'BAD_GRANT_TASK_ID', grantTaskId: req.body?.grantTaskId ?? null });
    /* Блокирующий аудит казны — 500, а не 400: клиент прислал корректный
     * запрос, сломано состояние сервера. Отдаём audit целиком, иначе дежурный
     * видит «что-то упало» без expected/actual/delta и идёт читать базу
     * вручную. Транзакция уже откатана — чек не выпущен. */
    if (e.code === 'TREASURY_AUDIT_FAILED') {
      return res.status(500).json({
        error: e.message,
        code: 'TREASURY_AUDIT_FAILED',
        audit: e.audit ?? null,
        charged: false,
      });
    }
    /* Гейт оплаты (2.24.0). Два разных кода, потому что лечатся они
     * по-разному и клиенту нельзя их путать:
     *
     *   CLIENT_REQUIRED — 400: запрос НЕ ПОЛНЫЙ. Платить не с кого, потому что
     *                     клиент не назван. Чинится на клиенте.
     *   PAYMENT_FAILED  — 402: запрос полный, но денег не хватило (или их ноль).
     *                     Чинится пополнением баланса, а не правкой запроса.
     *
     * Начисление в обоих случаях не произошло: гейт бросает ДО `credit()`, а
     * транзакция откатилась целиком. `charged: false` в теле — не украшение:
     * по нему клиент отличает «не заплатили» от «заплатили, но упало дальше». */
    if (e.code === 'CLIENT_REQUIRED') {
      return res.status(400).json({
        error: 'CLIENT_REQUIRED',
        code: 'CLIENT_REQUIRED',
        note: 'clientAddress обязателен: воркеру не начисляется без реальной оплаты',
        charged: false,
      });
    }
    if (e.code === 'PAYMENT_FAILED') {
      return res.status(402).json({
        error: 'PAYMENT_FAILED',
        code: 'PAYMENT_FAILED',
        reason: (e.payment && e.payment.reason) || 'unknown',
        balanceTar: e.payment ? e.payment.balanceTar : null,
        neededTar: e.payment ? e.payment.neededTar : null,
        note: 'оплата не прошла — начисления не было',
        charged: false,
      });
    }
    throw e;
  }
}

/* ===== Демо-сеть P2P (Фаза 3) =====
 * Два реле и воркер в этом же процессе на loopback. Публичные ключи узлов
 * регистрируются в таблице nodes, чтобы клиент мог собрать маршрут по
 * обычному `/nodes`; приватные ключи не покидают память процесса.
 *
 * Стейк и репутация демо-узлов — нули: `omega()` даёт вес 0, поэтому
 * демо-воркер не попадает в `pickWorker` и не искажает экономику начислений.
 * Он существует только как конец onion-маршрута. */
let demoMesh = null;
let demoMeshStarting = null;

/* Ответ демо-воркера. Внешняя модель подключается только если она реально
 * настроена окружением; иначе детерминированный ответ, и это честно написано
 * в тексте. Промпт не логируется ни в одной ветке. */
async function demoWorkerHandler(inner) {
  const prompt = String((inner && inner.prompt) || '');
  if (LLM.externalConfigured()) {
    try {
      const out = await LLM.callExternal({ prompt, ...LLM.env() });
      if (out && out.response) return out.response;
    } catch (_e) {
      /* Молча уходим в детерминированный ответ: падение воркера вернуло бы
       * клиенту код транспорта, хотя вопрос был к модели. */
    }
  }
  return LLM.deterministicFallback(prompt, 'p2p_demo_worker').response;
}

async function ensureDemoMesh() {
  if (demoMesh) return demoMesh;
  if (demoMeshStarting) return demoMeshStarting;

  demoMeshStarting = (async () => {
    const mesh = await startDemoMesh({ handler: demoWorkerHandler });
    for (const n of mesh.nodes) {
      /* ON CONFLICT, а не INSERT OR REPLACE: перезапуск сервера не должен
       * обнулять стейк узла, если он когда-то был выставлен вручную. */
      run(`INSERT INTO nodes (address, stake, reputation, isTeeAttested, routingWeight, rsaPublicKeyPem)
           VALUES (?, 0, 0, 0, 0, ?)
           ON CONFLICT(address) DO UPDATE SET rsaPublicKeyPem = excluded.rsaPublicKeyPem`,
        [n.address, n.publicKeyPem]);
    }
    demoMesh = mesh;
    return mesh;
  })().catch((e) => {
    demoMeshStarting = null;
    throw e;
  });

  return demoMeshStarting;
}

/* --- Опциональный Onion-путь для обычного /inference ---
 *
 * ЧЕСТНО О ГРАНИЦАХ. Локальный путь /inference — это очередь в БД: воркер
 * забирает задачу через /worker/task и присылает результат. В этом пути НЕТ
 * реле и нет хопов — придумать их в ответе значило бы показать клиенту
 * маршрут, по которому запрос не шёл.
 *
 * Onion-путь — отдельный транспорт: пакет реально идёт по WebSocket через
 * цепь реле. Он доступен, когда все узлы маршрута живут в поднятом меше.
 * Сейчас это демо-меш процесса (реле и воркер на loopback) — то же самое,
 * что делает /inference/onion. Поэтому флаг `onion: true` означает именно
 * «проведи запрос по цепи», а не «нарисуй красивый маршрут».
 *
 * Почему опционально, а не всегда: маршрут через реле — это RSA-упаковка
 * трёх слоёв и три сетевых прыжка на каждый запрос. Для обычного чата это
 * чистая задержка без выигрыша в приватности, если узлы и так доверенные.
 */
async function tryOnionTransport({ prompt, routeNodes, clientAddress, model }) {
  const addrs = Array.isArray(routeNodes) && routeNodes.length ? routeNodes : null;
  if (!addrs) {
    return { attempted: false, delivered: false, reason: 'no_route' };
  }
  if (addrs.length > 5) {
    return { attempted: false, delivered: false, reason: 'route_too_long', got: addrs.length };
  }

  /* МЕШ ПОДНИМАЕТСЯ ДО ЧТЕНИЯ КЛЮЧЕЙ.
   *
   * Здесь был дефект, видимый только на рестарте: ключи читались из БД, а
   * демо-меш поднимался ПОСЛЕ. При старте процесса меш генерирует новые
   * RSA-ключи и перезаписывает ими БД, поэтому первый запрос после рестарта
   * шифровал слои СТАРЫМИ ключами из прошлого запуска. Узел их не принимал —
   * ONION_WRONG_RECIPIENT, delivered: false. Второй запрос работал: ему уже
   * доставались свежие ключи. Локальные тесты этого не видели, потому что
   * шли на чистой БД, где старых ключей нет.
   *
   * Поэтому ключ берётся из ЖИВОГО меша, а БД — только проверка регистрации.
   * Меш — единственный, кто знает приватные половины этих ключей; ключ из БД
   * описывает прошлый запуск, а не тот, что сейчас примет пакет. */
  let mesh;
  try {
    mesh = await ensureDemoMesh();
  } catch (e) {
    return { attempted: true, delivered: false, reason: 'mesh_unavailable', detail: e.message };
  }

  const meshKey = new Map(mesh.nodes.map(n => [n.address, n.publicKeyPem]));

  /* Проверяем узлы той же проверкой, что /inference/onion: без
   * rsaPublicKeyPem собрать слой нельзя. */
  const route = [];
  for (const addr of addrs) {
    if (typeof addr !== 'string' || !addr.length) {
      return { attempted: false, delivered: false, reason: 'bad_route_entry', got: addr };
    }
    const node = get('SELECT address, rsaPublicKeyPem FROM nodes WHERE address = ?', [addr]);
    if (!node) {
      return { attempted: false, delivered: false, reason: 'route_node_unregistered', address: addr };
    }
    const pem = meshKey.get(addr) || node.rsaPublicKeyPem;
    if (!pem) {
      return { attempted: false, delivered: false, reason: 'route_node_not_onion_capable', address: addr };
    }
    route.push({ address: node.address, rsaPublicKeyPem: pem });
  }

  const inMesh = new Set(mesh.nodes.map(n => n.address));
  if (!route.every(n => inMesh.has(n.address))) {
    /* Маршрут содержит узлы вне меша: открыть к ним сокет некуда. Разные
     * вещи: «узел зарегистрирован» и «узел достижим по сети». */
    return {
      attempted: true,
      delivered: false,
      reason: 'route_not_reachable',
      note: 'Узлы маршрута зарегистрированы, но недостижимы по сети: в меше этого процесса их нет.',
    };
  }

  try {
    const d = await mesh.client.sendOnion({
      route,
      innerRequest: { prompt, model: model || null, clientAddress: clientAddress || null },
    });
    /* Роли восстанавливаем по адресам: клиенту нужен читаемый маршрут
     * `['client','relay1','relay2','worker']`, а не голые 0x-адреса.
     * Хвостовой 'worker' НЕ добавляется руками: последний узел маршрута сам
     * приходит с ролью worker, и дописывание давало `[..., 'worker', 'worker']`. */
    const roleOf = new Map(mesh.nodes.map(n => [n.address, n.role]));
    const routeLabels = ['client', ...route.map(n => roleOf.get(n.address) || 'node')];
    return {
      attempted: true,
      delivered: true,
      hops: d.hops,
      route: routeLabels,
      routeAddresses: route.map(n => n.address),
      entryNode: d.entryNode,
      answer: d.answer,
      packetBytes: d.packetBytes,
      transport: 'websocket',
      ttlMs: d.ttlMs,
    };
  } catch (e) {
    return { attempted: true, delivered: false, reason: 'delivery_failed', detail: e.message };
  }
}

app.get('/p2p/status', async (_req, res) => {
  let mesh;
  try {
    mesh = await ensureDemoMesh();
  } catch (e) {
    return res.status(503).json({ ok: false, error: 'P2P_MESH_UNAVAILABLE', detail: e.message });
  }
  const d = describeMesh(mesh);

  /* --- Мост libp2p: настоящий транспорт против демо-стенда ---
   *
   * Выше в этом ответе `nodes[]` — демо-меш на `127.0.0.1`. Он доказывает,
   * что луковица собирается, но не доказывает существования сети: три
   * процесса в одной машине сетью не являются.
   *
   * Настоящий признак сети — этот блок. `connections` берётся у libp2p
   * (`node.getConnections()`), а не из реестра объявлений: один сервер
   * может объявиться сто раз при нуле соединений.
   *
   * ПОЧЕМУ ЗДЕСЬ НЕТ `has_public_nodes`-критерия. Домашний воркер за NAT
   * дозванивается до моста сам и публичного адреса не имеет и не может
   * иметь. Требовать публичный адрес в реестре значило бы объявлять
   * работающую сеть «неготовой» и наоборот: filled реестр при нуле
   * трафика выглядел бы готовым. Поэтому мерим `connections` и `tasks.framesIn`.
   *
   * Моста может не быть — тогда `bridge.ok: false` и честная причина,
   * а не пустой объект, который читается как «сеть есть, но тихо». */
  const bridge = await p2pBridge.send({ action: 'status' }, { timeoutMs: 800 });

  res.json({
    ok: true,
    transport: 'websocket',
    /* Где реально слушает сокет и какой адрес отдаётся пирам. Два поля, а не
     * одно: при bind на 0.0.0.0 в nodes[] уйдёт соединяемый адрес, и без
     * listenHost снаружи нельзя отличить «слушаем только loopback» от
     * «слушаем всё, но анонсируем loopback». */
    listenHost: mesh.nodes[0]?.transport?.listenHost ?? null,
    publicUrl: mesh.nodes[0]?.transport?.publicUrl ?? null,
    /* Анонсируется ли публичный адрес или стенд остался на loopback.
     * Явный флаг, чтобы нельзя было принять localhost за реальный P2P. */
    announced_public: Boolean(
      mesh.nodes[0]?.transport?.publicUrl &&
      !/\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])[:/]/.test(mesh.nodes[0].transport.publicUrl),
    ),
    /* Порядок важен: это готовый маршрут «реле 1 → реле 2 → воркер»,
     * который можно сразу подставить в routeNodes. */
    routeNodes: mesh.nodes.map(n => n.address),
    nodes: mesh.nodes.map(n => ({
      role: n.role,
      address: n.address,
      url: n.url,
      publicUrl: n.publicUrl ?? n.transport?.publicUrl ?? n.url,
      /* stats обязателен: по нему доказывается, что доставка шла по сети
       * (воркер requests ≥ 1, реле requests = 0). Без него утверждение
       * «луковица реально дошла» ничем не подтверждено. */
      stats: { ...n.transport.stats },
    })),
    /* --- Узлы из реестра, а не из демо-сети ---
     *
     * Выше в nodes[] — демо-меш этого процесса: три узла на loopback, они
     * существуют, чтобы луковица имела куда дойти. Это стенд, и называть его
     * сетью нельзя: все адреса там 127.0.0.1.
     *
     * Здесь — то, что реально умеет адрес: узлы, зарегистрированные через
     * POST /node с полем publicUrl. Считаем и отдаём их отдельным блоком, а не
     * подмешиваем в nodes[]: смешивание сделало бы `announced_public`
     * зависимым от того, кто когда регистрировался, и скрыло бы факт «в
     * процессе только стенд». */
    registry: (() => {
      const rows = all(`SELECT address, publicUrl, tier FROM nodes
                         WHERE publicUrl IS NOT NULL AND TRIM(publicUrl) != ''`);
      return {
        total: rows.length,
        nodes: rows.map(r => ({
          address: r.address,
          publicUrl: r.publicUrl,
          host: (() => { try { return new URL(r.publicUrl).hostname; } catch (_e) { return null; } })(),
          tier: r.tier || 'base',
        })),
        /* Отдельный флаг именно для реестра: announced_public выше отвечает
         * на вопрос «анонсирует ли себя демо-меш», а этот — «есть ли в
         * реестре хотя бы один узел с внешним адресом». Путать их нельзя:
         * можно иметь публичный реестр и при этом loopback-стенд в процессе. */
        has_public_nodes: rows.some(r =>
          !/\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])[:/]/.test(r.publicUrl)),
      };
    })(),
    client: d.client,
    /* Готовность P2P считается по этому блоку, а не по `registry`.
     * `connections >= 1` и `tasks.framesIn > 0` — два разных факта:
     * первое «кто-то подключён», второе «кадр дошёл по сети». */
    bridge: bridge && bridge.ok === true
      ? {
          ok: true,
          peerId: bridge.peerId ?? null,
          libp2p: bridge.libp2p ?? null,
          connections: typeof bridge.connections === 'number' ? bridge.connections : null,
          connected_peers: Array.isArray(bridge.connected_peers) ? bridge.connected_peers : [],
          /* Адреса воркеров с авторизованным каналом задач (2.24.0).
           *
           * Нужны проверке автозапуска: владелец должен убедиться, что
           * в сети ИМЕННО его ПК, а не «какой-то воркер». Без этого
           * списка снаружи виден только счётчик `channels`, и зелёная
           * проверка ничего не говорит о нужном узле.
           *
           * Массив, а не число: `connected_peers` содержит peerId
           * (`12D3Koo…`), а в `~/.tarnet/worker.json` лежит TAR-адрес
           * `0x…` — сопоставить их напрямую нельзя. */
          worker_addresses: Array.isArray(bridge.worker_addresses)
            ? bridge.worker_addresses.map((a) => String(a).toLowerCase())
            : [],
          tasks: bridge.tasks || { framesIn: 0, framesOut: 0, rejected: 0, channels: 0 },
          uptime_s: typeof bridge.uptime_s === 'number' ? bridge.uptime_s : null,
        }
      : {
          ok: false,
          error: 'P2P_BRIDGE_UNAVAILABLE',
          detail: 'мост p2p-node не отвечает по сокету',
          socket: p2pBridge.DEFAULT_SOCKET,
          /* `null`, а не `0`. Моста нет — значит про соединения и трафик
           * мы НЕ ЗНАЕМ ничего, и ноль здесь соврал бы в сторону «сеть
           * есть, но тихо». Критерий P1.1 требует `>= 1` и `> 0`, поэтому
           * null его не выполнит — ровно то, что нужно. */
          connections: null,
          connected_peers: [],
          worker_addresses: [],
          tasks: null,
        },
  });
});

/* --- GET /p2p/bootstrap: как найти эту сеть извне (Фаза 3, шаг 2) ---
 *
 * Зачем эндпоинт вообще нужен.
 * Воркер на чужой машине не знает ни домена, ни peerId. Зашивать их в
 * код означало бы, что смена узла ломает всех воркеров сразу, а
 * захардкоженный адрес невозможно проверить: он «правильный», пока
 * кто-то не переедет. Здесь адрес берётся у того, кто реально слушает
 * порт — у моста `p2p-node`, через его же сокет.
 *
 * Почему не отдаём адрес из env.
 * `P2P_PUBLIC_URL` — это желание, а не факт: переменная может быть
 * задана при выключенном libp2p (`P2P_BRIDGE_LIBP2P` не выставлен), и
 * тогда мы выдали бы адрес, на котором никто не слушает. Воркер пошёл бы
 * подключаться в пустоту и сообщал бы таймаут вместо «сеть не готова».
 * Поэтому источник — `status.listen` живого узла: нет узла — нет адреса.
 *
 * Формат ответа совпадает с тем, что печатает `bridge.js` в лог как
 * «Listen», включая `/p2p/<peerId>` в конце: multiaddr без peerId не
 * годится для `dial()`, его пришлось бы склеивать на клиенте.
 */
app.get('/p2p/bootstrap', async (_req, res) => {
  /* Таймаут сознательно короткий: это discovery-запрос, который воркер
   * делает при старте и повторяет по кругу. Ждать мост 5 секунд значило
   * бы, что при мёртвом мосте воркер стоит дольше, чем работает. */
  const r = await p2pBridge.send({ action: 'status' }, { timeoutMs: 1200 });

  if (!r || r.ok !== true) {
    /* 503, а не 200 с пустым списком: пустой список клиент поймёт как
     * «сеть есть, но пиров нет» и будет ждать вечно. Мост не ответил —
     * это другой факт, и он должен быть виден. */
    return res.status(503).json({
      ok: false,
      error: 'P2P_BRIDGE_UNAVAILABLE',
      detail: 'мост p2p-node не отвечает по сокету',
      socket: p2pBridge.DEFAULT_SOCKET,
    });
  }

  const multiaddrs = (Array.isArray(r.listen) ? r.listen : []).filter(Boolean);

  /* ВТОРОЙ SEED (2.25.3a). Отдельный запрос к отдельному сокету, потому что
   * это независимый процесс со своим ключом и peerId.
   *
   * ЗАЧЕМ ВООБЩЕ. Пока bootstrap отдавал адрес одного узла, второй seed
   * существовал только в systemd: воркер о нём не узнавал и никогда не
   * пробовал. Падение первого оставляло сеть без единственного известного
   * адреса, хотя живой сосед стоял рядом.
   *
   * ПОЧЕМУ НЕ 503 ПРИ ЕГО ОТСУТСТВИИ. Отсутствие второго seed — штатное
   * состояние: он необязателен, и новый хост может его не иметь. Отказ
   * здесь сломал бы discovery на всех установках, где seed один.
   * Поэтому ошибка второго запроса гасится, но её РЕЗУЛЬТАТ виден в ответе
   * полем `seeds` — иначе «два seed в конфиге» и «два seed реально отдают
   * адреса» снова стали бы верой. */
  const SEED2_SOCKET = process.env.P2P_SEED2_SOCKET || '/tmp/tarnet-seed2.sock';
  let r2 = null;
  try {
    r2 = await p2pBridge.send({ action: 'status' }, { timeoutMs: 1200, socketPath: SEED2_SOCKET });
  } catch (_e) {
    /* `send` не бросает на недоступный сокет (возвращает null), но
     * try/catch остаётся: один неудачный discovery не должен отменять
     * основной ответ. */
    r2 = null;
  }
  const multiaddrs2 = r2 && r2.ok === true && Array.isArray(r2.listen)
    ? r2.listen.filter(Boolean)
    : [];

  /* Дедупликация по строке: у двух процессов на одной машине адреса
   * разные (порт входит в multiaddr), но если когда-нибудь появится общий
   * listener, дубль в списке заставит воркера пробовать один и тот же
   * адрес дважды и сообщит «два варианта» там, где он один. */
  const allMultiaddrs = [...new Set([...multiaddrs, ...multiaddrs2])];

  /* Мост жив, но узел не поднят. Отдельная ветка, потому что это самый
   * вероятный вид поломки: сервис запущен и отвечает, а порт пуст.
   * Вернуть 200 здесь означало бы соврать про готовность сети. */
  if (!multiaddrs.length) {
    return res.status(503).json({
      ok: false,
      error: 'P2P_NODE_NOT_LISTENING',
      detail: 'мост отвечает, но libp2p-узел не слушает ни на одном адресе',
      libp2p: r.libp2p ?? null,
      peerId: r.peerId ?? null,
    });
  }

  res.json({
    ok: true,
    /* `multiaddrs` — массив, потому что адресов может быть несколько
     * (ipv4 + dns4). Воркер пробует по очереди; поле `multiaddr` — первый,
     * для тех клиентов, кому достаточно одного. */
    multiaddr: allMultiaddrs[0],
    multiaddrs: allMultiaddrs,
    /* Откуда взялся каждый адрес. Разделение на два seed нужно приёмке:
     * "воркер нашёл провайдера через любой из двух seed" проверяется
     * именно здесь, а не по длине списка. */
    seeds: [
      { socket: p2pBridge.DEFAULT_SOCKET, ok: true, peerId: r.peerId ?? null, multiaddrs },
      {
        socket: SEED2_SOCKET,
        ok: multiaddrs2.length > 0,
        peerId: (r2 && r2.peerId) || null,
        multiaddrs: multiaddrs2,
        error: multiaddrs2.length ? null : (r2 && r2.error) || 'недоступен или не слушает'
      }
    ],
    peerId: r.peerId ?? null,
    protocol: 'libp2p',
    /* Транспорт и шифрование перечислены явно: воркер должен знать, что
     * TCP+noise — не догадка, а то, что реально поднято на той стороне. */
    transports: ['tcp'],
    encryption: ['noise'],
    /* `connections` — живые соединения узла. Приёмка Этапа 3 смотрит на
     * этот счётчик: он растёт, когда воркер реально подключился, и не
     * зависит от того, сколько раз server.js объявился через сокет. */
    connections: typeof r.connections === 'number' ? r.connections : null,
    connected_peers: Array.isArray(r.connected_peers) ? r.connected_peers : [],
    uptime_s: r.uptime_s ?? null,
  });
});

/* --- Поиск воркеров через DHT (2.26.0, Блок 3) ---
 *
 * GET /p2p/discover?model=qwen2.5-coder[&deviceClass=cpu]
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ ЭНДПОИНТ. До этого `findProviders` жил ТОЛЬКО в
 * E2E-тесте: воркер объявлял себя в DHT, но ни один путь в проде не
 * спрашивал сеть «кто умеет X». Discovery работал в тесте и не работал
 * для пользователя — это главный разрыв, который закрывает 2.26.0.
 *
 * ПОЧЕМУ НЕ ВЫЗОВ libp2p ЗДЕСЬ ЖЕ. У backend-api нет узла libp2p (105 МБ
 * вынесены в отдельный процесс). DHT-запрос делает мост по сокету, а этот
 * эндпоинт — HTTP-фасад над ним. Иначе пришлось бы держать второй узел
 * рядом с сервером и ломать разделение, ради которого мост и выделен.
 *
 * ЧЕГО ОТВЕТ НЕ ДЕЛАЕТ: не выдаёт непроверенных воркеров. Каждый прошёл
 * `verifyRecord` (подпись, TTL, sequence, адрес), и `rejected[]` показывает,
 * кого отбросили и почему — «нашли одного» и «нашли двух, один с битой
 * подписью» должны быть различимы.
 */
app.get('/p2p/discover', async (req, res) => {
  const model = String(req.query.model || '').trim();
  if (!model) {
    /* 400, а не пустой список: пустой ответ на кривой запрос означал бы
     * «в сети нет таких воркеров» и увёл бы диагностику в DHT. */
    return res.status(400).json({
      ok: false,
      error: 'NO_MODEL',
      detail: 'укажите ?model=<семейство>, например ?model=qwen2.5-coder',
    });
  }
  const deviceClass = String(req.query.deviceClass || process.env.P2P_DEFAULT_DEVICE_CLASS || 'cpu').trim();

  const r = await p2pBridge.send(
    { action: 'discover', model, deviceClass },
    /* Дольше, чем status: внутри — реальный DHT-поиск и опрос провайдеров
     * по потокам. Но не бесконечно: HTTP-клиент должен получить ответ. */
    { timeoutMs: 15000 }
  );

  /* --- WS-воркеры (2.30.0) ---
   *
   * ПОЧЕМУ ИХ НАДО ДОБАВЛЯТЬ ЗДЕСЬ. `discover` ищет ПРОВАЙДЕР-ЗАПИСИ DHT, а
   * воркер на ПК держит только сокет `/p2p/worker` и в DHT ничего не
   * публикует. Без этого слияния клиент получал `workers: []` — то есть
   * «воркеров нет» при живом воркере — и уходил в HTTP, ни разу не
   * попробовав WebRTC.
   *
   * СЕМЕЙСТВО СРАВНИВАЕТСЯ БЕЗ ТЕГА (`qwen2.5-coder:1.5b` →
   * `qwen2.5-coder`): правило то же, что в `p2p-node/worker-record.js`.
   * Копия здесь потому, что тот файл ESM и тянет node-модули, а
   * нормализация — три строки; расхождение проверяет тест блока 43.
   */
  const familyOf = (name) => {
    const raw = String(name || '').trim();
    if (!raw) return '';
    const i = raw.lastIndexOf(':');
    if (i <= 0) return raw;
    const tag = raw.slice(i + 1);
    if (!tag || /[\s/]/.test(tag)) return raw;
    return raw.slice(0, i);
  };
  const wantFamily = familyOf(model);
  const wsWorkers = (wsInbound.snapshot().workers || [])
    .filter((w) => w && w.workerAddress && w.model && familyOf(w.model) === wantFamily)
    .map((w) => ({
      peerId: null,
      workerAddress: String(w.workerAddress),
      /* `capabilities` в той же форме, что у DHT-записей: клиент читает
       * одну форму, а не две. `modelFamilies` — массив, как в record. */
      capabilities: { modelFamilies: [familyOf(w.model)], deviceClass },
      /* Источник назван явно: без него нельзя отличить «нашёл в DHT» от
       * «сидит на WS», а это разные сети и разные причины отказа. */
      source: 'ws',
      model: w.model,
    }));

  if (!r || r.ok !== true) {
    /* Если мост лёг, но WS-воркеры есть — это НЕ «воркеров нет»: P2P через
     * WS работает без DHT вообще. Отдаём их и говорим про мост отдельно. */
    if (wsWorkers.length) {
      return res.json({
        ok: true,
        action: 'discover',
        model,
        deviceClass,
        workers: wsWorkers,
        found: wsWorkers.length,
        found_ws: wsWorkers.length,
        providers: 0,
        truncated: false,
        rejected: [],
        cached: [],
        cid: null,
        elapsed_ms: null,
        dht_error: (r && r.error) || 'P2P_BRIDGE_UNAVAILABLE',
      });
    }
    /* 503 для «мост не отвечает» и «libp2p выключен», 500 для остального:
     * первое — состояние инфраструктуры, второе — сбой запроса. */
    const infra = !r || r.error === 'LIBP2P_OFF' || r.error === 'P2P_BRIDGE_UNAVAILABLE';
    return res.status(infra ? 503 : 500).json({
      ok: false,
      error: (r && r.error) || 'P2P_BRIDGE_UNAVAILABLE',
      detail: infra
        ? 'DHT недоступен: мост не отвечает или libp2p не поднят'
        : 'поиск не удался',
      model,
      deviceClass,
    });
  }

  const dhtWorkers = Array.isArray(r.workers) ? r.workers : [];

  res.json({
    ok: true,
    action: 'discover',
    model,
    deviceClass,
    /* Найдено ЧЕРЕЗ DHT. Список `cached` намеренно отдельно: это записи,
     * пришедшие по gossipsub, а не найденные поиском, и склеивать их в
     * один список значило бы выдать кэш за результат DHT. */
    workers: [...dhtWorkers, ...wsWorkers],
    /* Раздельные счётчики: `found` — всего кандидатов в ответе, а
     * `providers` остаётся числом ПРОВАЙДЕР-ЗАПИСЕЙ DHT. Слить их в одно
     * значило бы показать «в DHT 1 узел», когда там ноль, а один сидит на
     * WS — то же враньё про источник, что уже стошло дня в 2.28.1. */
    found: dhtWorkers.length + wsWorkers.length,
    found_ws: wsWorkers.length,
    providers: r.providers ?? 0,
    truncated: Boolean(r.truncated),
    rejected: Array.isArray(r.rejected) ? r.rejected : [],
    cached: Array.isArray(r.cached) ? r.cached : [],
    cid: r.cid || null,
    elapsed_ms: r.elapsed_ms ?? null,
  });
});

/* --- Stage 10: сигналинг WebRTC через мост (POST /p2p/signal) ---
 * Тело: { workerAddress? | targetPeerId?, offer: { type, sdp } } → { answer }
 *
 * ЗАЧЕМ ЭТОТ АДРЕС. В Stage 10 PWA соединяется с воркером напрямую
 * (`RTCPeerConnection`), и обмен offer/answer — единственное, что ещё
 * требует посредника: до открытия канала стороны друг друга не знают.
 * Сам путь уже доказан в 2.28.4 (`scripts/webrtc-test.js`): кадр
 * `webrtc-offer` едет тем же мостом в воркер, воркер отвечает `answer`.
 * Поэтому здесь **тонкий фасад над доказанным путём**, а не второй
 * механизм: своей очереди не заводит, состояния не хранит, payload не
 * подменяет.
 *
 * ЧЕГО ОН НЕ ДЕЛАЕТ (и обещать нельзя). Не проверяет подпись `TaskGrant`
 * и не держит TURN — обе вещи названы в `docs/STAGE-10-WEBRTC.md` как
 * обязательные для боевого пути. Ответ `ok: true` здесь значит «answer
 * получен», а не «транспорт готов».
 */
app.post('/p2p/signal', async (req, res) => {
  const body = req.body || {};
  const offer = body.offer;
  const wantAddress = body.workerAddress ? String(body.workerAddress).toLowerCase() : null;
  const wantPeer = body.targetPeerId ? String(body.targetPeerId) : null;

  if (!offer || typeof offer !== 'object' || !offer.sdp || !offer.type) {
    return res.status(400).json({
      ok: false,
      error: 'NO_OFFER',
      detail: 'нужен offer: { type, sdp } — без него воркеру нечего принимать',
    });
  }
  /* Размер SDP ограничен явно. `express.json` держит 10 МБ — это про
   * загрузку файлов, а не про сигналинг; offer такого размера означает
   * неверный запрос, и пропускать его к воркеру значило бы тратить
   * канал на заведомо негодный кадр. */
  if (String(offer.sdp).length > 100000) {
    return res.status(413).json({
      ok: false,
      error: 'OFFER_TOO_LARGE',
      detail: `sdp ${String(offer.sdp).length} байт, предел 100000`,
    });
  }
  if (!wantAddress && !wantPeer) {
    return res.status(400).json({
      ok: false,
      error: 'NO_TARGET',
      detail: 'укажите workerAddress (0x…) или targetPeerId — иначе сигнал некуда слать',
    });
  }

  /* Мост находит адресата по адресу: `peerId` в канал задач не едет.
   * Поэтому пира разворачиваем в адрес через `channels`, а не угадываем:
   * «нашёл по DHT» и «можно доставить» — разные факты, и второй надо
   * подтвердить, иначе PWA будет ждать answer у пира без канала. */
  let address = wantAddress;
  if (!address && wantPeer) {
    const ch = await p2pBridge.send({ action: 'channels' }, { timeoutMs: 1500 });
    const list = (ch && Array.isArray(ch.channels)) ? ch.channels : [];
    const hit = list.find((c) => String(c.peerId) === wantPeer);
    if (!hit) {
      return res.status(404).json({
        ok: false,
        error: 'PEER_NO_CHANNEL',
        targetPeerId: wantPeer,
        detail: 'пир известен, но канал задач не открыт — offer доставить некому',
        channels: list.length,
      });
    }
    address = String(hit.address).toLowerCase();
  }
  if (!/^0x[a-f0-9]{40}$/.test(String(address))) {
    return res.status(400).json({
      ok: false,
      error: 'BAD_ADDRESS',
      detail: `ожидался адрес 0x + 40 hex, получено: ${String(address).slice(0, 48)}`,
    });
  }

  /* `taskId` обязателен: мост сопоставляет ответ с ожиданием только по
   * нему, а анонимную полосу принимает лишь `pong`. */
  const taskId = `webrtc-${crypto.randomBytes(6).toString('hex')}`;

  /* --- 2.30.0: воркер, подключённый по WS ---
   *
   * ПОЧЕМУ ЭТО ПЕРВАЯ ВЕТКА, А НЕ ЕЩЁ ОДНА ПОПЫТКА ПОСЛЕ МОСТА. Мост ищет
   * воркер по каналу задач libp2p, а воркер на ПК/браузере держит сокет
   * `/p2p/worker` и в DHT не публикуется. Отправить его offer через мост
   * нельзя ни разу — там его просто нет. Поэтому «по WS, а иначе мост» —
   * не оптимизация, а единственный порядок, при котором оба типа воркеров
   * получают offer.
   *
   * ОШИБКУ WS-ВЕТКИ НЕ ПРЯЧЕМ ЗА МОСТОМ. Если воркер есть в WS и не дал
   * answer, тихий переход в мост превратил бы реальный отказ в «WebRTC
   * сейчас не поднять» без причины — то же молчание, от которого мы
   * избавлялись в 2.29.38. */
  if (wsInbound.has(address)) {
    const r = await wsInbound.requestWebrtcAnswer(address, {
      type: String(offer.type), sdp: String(offer.sdp),
    }, { timeoutMs: 15000, taskId });

    if (r && r.ok === true && r.answer && r.answer.sdp) {
      return res.json({
        ok: true,
        action: 'signal',
        taskId,
        address,
        peerId: wantPeer || null,
        answer: { type: r.answer.type, sdp: r.answer.sdp },
        candidatesGathered: Boolean(r.candidates_gathered),
        /* via — чтобы в логе было видно, КУДА ушёл offer. Без него
         * «WebRTC не поднялся» снова требует догадок. */
        via: 'ws',
      });
    }

    const err = (r && r.error) || 'NO_ANSWER';
    return res.status(err === 'WEBRTC_ANSWER_TIMEOUT' ? 504 : 502).json({
      ok: false,
      error: err,
      taskId,
      address,
      via: 'ws',
      detail: err === 'WEBRTC_ANSWER_TIMEOUT'
        ? 'воркер по WS не ответил answer за 15 с'
        : 'воркер по WS отказал в offer (см. error)',
    });
  }

  const reply = await p2pBridge.task(
    { action: 'webrtc-offer', taskId, offer: { type: String(offer.type), sdp: String(offer.sdp) } },
    { timeoutMs: 15000, address },
  );

  if (!reply || reply.ok !== true) {
    const err = (reply && reply.error) || 'BRIDGE_UNREACHABLE';
    /* 503 — состояние инфраструктуры (мост молчит или канала нет),
     * 502 — воркер ответил отказом. Смешивать их значило бы искать
     * причину в воркере, когда не поднят мост. */
    const infra = err === 'NO_TASK_CHANNEL' || err === 'BRIDGE_UNREACHABLE' || err === 'P2P_BRIDGE_UNAVAILABLE';
    return res.status(infra ? 503 : 502).json({
      ok: false,
      error: err,
      taskId,
      address,
      detail: infra
        ? 'канал задач не открыт или мост не отвечает — WebRTC сейчас не поднять'
        : 'воркер не принял offer',
    });
  }

  const inner = reply.result;
  if (!inner || inner.ok !== true || !inner.answer || !inner.answer.sdp) {
    return res.status(502).json({
      ok: false,
      error: (inner && inner.error) || 'NO_ANSWER',
      taskId,
      address,
      detail: 'воркер ответил, но answer в ответе нет',
    });
  }

  return res.json({
    ok: true,
    action: 'signal',
    taskId,
    address,
    peerId: wantPeer || null,
    answer: { type: inner.answer.type, sdp: inner.answer.sdp },
    /* Неполный ICE — не отказ, но и не «готово»: без `complete` часть
     * кандидатов не собрана, и соединение может не встать. Пусть клиент
     * видит это флагом, а не узнаёт по таймауту. */
    candidatesGathered: Boolean(inner.candidates_gathered),
    via: reply.via || 'p2p',
    elapsedMs: reply.rtt_ms ?? null,
  });
});

/* ===== P2P постоплата: приёмка чека воркера (2.29.36) =====
 *
 * ЗАЧЕМ ЭТОТ МАРШРУТ. В P2P-пути клиент собирает грант сам, отправляет
 * задачу воркеру по DataChannel и получает ответ ВМЕСТЕ с подписанным
 * чеком. Сервер в этом обмене не участвовал вовсе — значит у него не было
 * ни строки в `worker_tasks`, ни факта доставки. Доказать «эта работа пришла
 * по p2p» можно было только по чеку воркера, а начислить её — только этим
 * маршрутом. Прямого пути «браузер → воркер → деньги» без него не было.
 *
 * ЧТО ЗДЕСЬ ПРОВЕРЯЕТСЯ (все — ДО единой записи денег):
 *   1. Грант клиента: подпись Ed25519, привязка к воркеру, окно, nonce/epoch,
 *      потолок токенов — ТЕМ ЖЕ `verifyGrant`, что у воркера. Дайджест модели
 *      пропускается (`skipModelCheck`): список установленных моделей есть
 *      только у машины воркера, и проверяет его воркер при приёме задачи.
 *   2. Чек воркера: подпись Ed25519 по JCS-строке БЕЗ `signature` — ключом,
 *      привязанным к адресу воркера.
 *   3. Связка чека с грантом: `taskId`, `clientAddress`, `workerAddress`.
 *   4. ОБЪЁМ: `tokens` берётся из ПОДПИСАННОГО чека, а не из тела запроса,
 *      и не превышает `grant.maxTokens`. Именно это закрывает дыру: раньше
 *      чек нёс только `cwu: 0` и клиент мог предъявить «1 токен» за работу
 *      на 1000. Теперь подделать объём нельзя, не пересобрав подпись.
 *   5. СОДЕРЖАНИЕ: sha256(ответа из тела) обязан совпасть с `responseHash`
 *      в чеке. Иначе к чеку от работы A подшили бы ответ B.
 *
 * ЧЕГО ЭТОТ МАРШРУТ НЕ ДЕЛАЕТ. Не проверяет КАЧЕСТВО работы (это spot-check
 * в `recordWork`, γ) и не пересчитывает ответ модели (Stage 12). Здесь —
 * учёт оплаченного объёма по подписанному чеку, а не криптопроверка
 * вычислений. Смешать их значило бы выдать Stage 12 за закрытый кодом.
 *
 * ПОЧЕМУ БЕЗ ОТДЕЛЬНОЙ `client_signature`. Грант УЖЕ подписан ключом
 * клиента над `clientAddress` — это и есть его авторизация. Платёж идёт
 * client→worker, то есть ровно туда, куда клиент и хотел; сторонний
 * отправитель settle лишь исполняет намерение клиента, а не крадёт.
 * Идемпотентность (п. 6) снимает повтор.
 *
 * ПОЧЕМУ НЕ СВЕЖЕСТЬ ЧЕКА, А IDEMPOTENCY. Повтор по `actionId = taskId`
 * (ниже) возвращает существующий чек, а не второй платёж: сетевой сбой при
 * отдаче чека не должен стоить клиенту денег. Окно грантa проверено выше.
 */
app.post('/p2p/settle', (req, res) => {
  const body = req.body || {};
  const grant = body.grant;
  const receipt = body.receipt;
  /* `response` — тот же текст, что воркер вернул по каналу. Пустая строка
   * законна (модель вернула пусто): хеш пустой строки — валидный хеш. */
  const response = typeof body.response === 'string' ? body.response : '';

  if (!grant || typeof grant !== 'object') {
    return res.status(400).json({ error: 'grant_required', note: 'нужен подписанный TaskGrant — тот же, что ушёл воркеру' });
  }
  if (!receipt || typeof receipt !== 'object') {
    return res.status(400).json({ error: 'receipt_required', note: 'нужен чек воркера из кадра result' });
  }

  /* Получатель берётся из ЧЕКА: именно его ключом чек подписан, и именно
   * ему пойдут деньги. Из тела адрес не читается — иначе начисление можно
   * было бы перенаправить, подменив поле в запросе. */
  const workerAddress = typeof receipt.workerAddress === 'string'
    ? receipt.workerAddress.toLowerCase() : null;
  if (!workerAddress || !/^0x[0-9a-f]{40}$/.test(workerAddress)) {
    return res.status(400).json({ error: 'receipt_worker_invalid', workerAddress: receipt.workerAddress ?? null });
  }

  /* 1) Грант. `store: null` намеренно: серверная защита от повтора — это
   * идемпотентность по `taskId` (п. 6), а не отказ по nonce. Если бы здесь
   * стоял NonceStore, второй settle после сетевого сбоя возвращал бы
   * E_REPLAY вместо уже выпущенного чека — то есть ошибка вместо ретрая. */
  let grantVerdict;
  try {
    grantVerdict = taskGrant.verifyGrant(grant, {
      store: null,
      workerAddress,
      maxTokensLimit: CONFIG.MAX_TOKENS_PER_TASK,
      skipModelCheck: true,
    });
  } catch (e) {
    return res.status(400).json({ error: 'grant_verify_threw', detail: String(e && e.message) });
  }
  if (!grantVerdict.ok) {
    /* Код отказа гранта → HTTP-статус, тот же маппинг, что в спеке
     * (`docs/TASK-GRANT-SPEC.md`, §«коды отказа»). Клиент по статусу
     * отличает «подпись не та» (401) от «повтор» (409) и «вне окна» (408). */
    const httpStatus = grantVerdict.code === 'E_WINDOW' ? 408
      : grantVerdict.code === 'E_REPLAY' ? 409
        : grantVerdict.code === 'E_MODEL' ? 422
          : grantVerdict.code === 'E_TOKENS' ? 400
            : 401;
    return res.status(httpStatus).json({
      error: 'grant_rejected', code: grantVerdict.code, reason: grantVerdict.reason,
    });
  }

  /* 3) Чек обязан описывать ТУ ЖЕ задачу, что грант. `verifyGrant` уже
   * сверил `grant.workerAddress === workerAddress`, поэтому отдельная
   * проверка адреса воркера здесь не нужна. */
  if (String(receipt.taskId) !== grantVerdict.taskId) {
    return res.status(400).json({
      error: 'receipt_task_mismatch', grantTaskId: grantVerdict.taskId, receiptTaskId: receipt.taskId ?? null,
    });
  }
  if (String(receipt.clientAddress || '').toLowerCase() !== grantVerdict.clientAddress) {
    return res.status(400).json({
      error: 'receipt_client_mismatch', grantClient: grantVerdict.clientAddress, receiptClient: receipt.clientAddress ?? null,
    });
  }

  /* 2) Подпись чека. Ключ воркера — из `ws_worker_auth` (WS-рукопожатие),
   * с откатом на `tar_id`. Тем же ключом подписан `hello` и чек: второй
   * идентичности у воркера нет, и заводить её здесь не за чем. */
  const wk = workAuthKey(workerAddress);
  if (!wk || !wk.pubkeyHex) {
    return res.status(403).json({
      error: 'DEVICE_KEY_UNKNOWN', workerAddress,
      note: 'у адреса нет привязанного ключа: воркер ещё не проходил handshake',
    });
  }
  let receiptOk = false;
  try {
    const { signature: _drop, ...receiptBody } = receipt;
    receiptOk = crypto.verify(
      null,
      Buffer.from(jcs.stringify(receiptBody), 'utf8'),
      taskGrant.ed25519PublicKeyFromRaw(Buffer.from(String(wk.pubkeyHex), 'hex')),
      Buffer.from(String(receipt.signature || ''), 'base64'),
    );
  } catch (_e) { receiptOk = false; }
  if (!receiptOk) {
    return res.status(401).json({
      error: 'receipt_signature_invalid', workerAddress, key_source: wk.source,
      note: 'чек не сходится с ключом воркера — объём или содержание подделаны',
    });
  }

  /* 4) ОБЪЁМ — из подписанного чека, НЕ из тела. Клиент не может назвать
   * больше токенов, чем подписал воркер, и не может назвать меньше, чтобы
   * недоплатить: `tokens` уже зафиксирован подписью. */
  const tokens = Math.floor(Number(receipt.tokens) || 0);
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return res.status(422).json({ error: 'receipt_tokens_invalid', tokens: receipt.tokens ?? null });
  }
  const maxTokens = Number(grant.maxTokens);
  if (Number.isFinite(maxTokens) && maxTokens > 0 && tokens > maxTokens) {
    return res.status(422).json({
      error: 'receipt_tokens_above_grant', tokens, maxTokens,
      note: 'воркер заявил больше токенов, чем разрешал грант',
    });
  }

  /* 5) СОДЕРЖАНИЕ. sha256 ответа из тела обязан совпасть с `responseHash`
   * в чеке: иначе к чеку от работы A подшили бы ответ B (или пустышку), и
   * `verifyQuality` оценил бы не тот текст, за который заплачено. */
  const responseHash = crypto.createHash('sha256').update(response, 'utf8').digest('hex');
  if (String(receipt.responseHash || '').toLowerCase() !== responseHash) {
    return res.status(422).json({
      error: 'response_hash_mismatch', expected: receipt.responseHash ?? null, got: responseHash,
    });
  }

  /* Тир работы (κ) клиент называет сам — как в `/inference` (там `tier`
   * тоже клиентское поле). Доверие к нему то же: занижение тира занижает
   * ставку, но качество всё равно проверяет `verifyQuality` (γ). Заводить
   * вторую модель доверия только для P2P значило бы разойтись с HTTP-путём. */
  const tier = normalizeTier(body.tier ?? 'base');
  if (!tier) {
    return res.status(400).json({ error: `tier must be one of ${TIERS.join('|')}`, received: body.tier ?? null });
  }

  /* 6) Начисление — тем же ядром, что `/work` и `/inference`. Разница
   * только в двух полях: `grantTaskId` (связь чека с правом) и
   * `dispatchedVia: 'p2p'` (доказательство транспорта на самом чеке).
   * `actionId = taskId` — ключ идемпотентности: повтор возвращает тот же
   * чек, а не второй платёж. */
  try {
    const outcome = recordWork({
      workerAddress,
      clientAddress: grantVerdict.clientAddress,
      tokens,
      tier,
      adapterId: typeof body.adapterId === 'string' && body.adapterId.length ? body.adapterId : null,
      response,
      actionId: grantVerdict.taskId,
      grantTaskId: grantVerdict.taskId,
      dispatchedVia: 'p2p',
      paymentMode: String(body.paymentMethod || 'TAR').toUpperCase() === 'TAR'
        && String(body.paymentMode || '').toUpperCase() === 'TAR_UTILITY'
        ? 'TAR_UTILITY' : null,
    });

    const common = {
      dispatchedVia: 'p2p',
      actionId: outcome.actionId,
      workerAddress: outcome.workerAddress,
      clientAddress: grantVerdict.clientAddress,
      tier: outcome.tier,
      tokens,
    };
    if (outcome.duplicate) {
      return res.status(200).json({
        ...common, duplicate: true, existing: outcome.existing,
        queued: outcome.existing === 'pending',
        receipt: outcome.receipt || null,
        cumulative_receipt: ledger.getCumulativeReceipt(workerAddress),
      });
    }
    if (outcome.queued) {
      return res.status(202).json({
        ...common, queued: true, reason: outcome.reason,
        pending_work: outcome.pending_work, threshold: outcome.threshold, receipt: null,
      });
    }
    if (outcome.rejected) {
      return res.status(422).json({
        ...common, queued: false, rejected: true, reason: outcome.reason, quality: outcome.quality, receipt: null,
      });
    }
    const { receipt: rec, settled, quality, conservation, epoch } = outcome;
    return res.status(201).json({
      ...common,
      receipt: rec,
      cumulative_receipt: ledger.getCumulativeReceipt(workerAddress),
      breakdown: {
        cwu: settled.cwu.cwu, kappa: settled.cwu.kappa, gamma: settled.cwu.gamma,
        tokens: settled.cwu.tokens, tier: settled.cwu.tier,
        feeGrossTar: settled.fee.gross, feeRewardTar: settled.fee.worker,
        rewardTar: settled.workerTotal, burnTar: settled.burnTotal,
        treasuryTar: settled.treasuryTotal, royaltyTar: settled.royaltyTotal,
      },
      quality, conservation, epoch: { index: epoch },
    });
  } catch (e) {
    /* Тот же маппинг, что у `/work`: клиент должен получать причину, а не 500. */
    if (e.code === 'BAD_TIER') return res.status(400).json({ error: e.message, code: 'BAD_TIER' });
    if (e.code === 'UNKNOWN_WORKER') return res.status(400).json({ error: e.message, code: 'UNKNOWN_WORKER', workerAddress });
    if (e.code === 'SELF_DEALING') return res.status(400).json({ error: e.message, code: 'SELF_DEALING', charged: false });
    if (e.code === 'ADAPTER_DELETED') return res.status(409).json({ error: e.message, code: 'ADAPTER_DELETED' });
    if (e.code === 'ACTION_ID_CONFLICT') return res.status(409).json({ error: e.message, code: 'ACTION_ID_CONFLICT' });
    if (e.code === 'BAD_GRANT_TASK_ID') return res.status(400).json({ error: e.message, code: 'BAD_GRANT_TASK_ID' });
    if (e.code === 'CLIENT_REQUIRED' || e.code === 'PAYMENT_FAILED') {
      return res.status(402).json({ error: e.message, code: e.code, payment: e.payment ?? null, charged: false });
    }
    throw e;
  }
});

/* --- Onion Routing: сборка и доставка луковичного пакета (Фаза 2/3) ---
 * Тело: { routeNodes: [адрес, ...], prompt, clientAddress, model? }
 *
 * ЧТО ЭТОТ ЭНДПОИНТ ДЕЛАЕТ ТЕПЕРЬ: если все узлы маршрута входят в демо-сеть
 * (два реле и воркер, поднятые в этом же процессе на loopback), пакет реально
 * уходит по WebSocket через цепь и возвращается расшифрованным — `delivered:
 * true` и поле `answer`. Если маршрут включает узлы не из демо-сети, пакет
 * только собирается, ровно как раньше: чужие узлы недостижимы по сети, и
 * обещать их доставку было бы ложью.
 *
 * PROMISE: промпт не записывается ни в БД, ни в лог. Он живёт только в
 * памяти на время сборки пакета и уходит вон зашифрованным. Иначе весь смысл
 * луковой схемы теряется в первом же слое на сервере. */
app.post('/inference/onion', async (req, res) => {
  const { routeNodes, prompt, clientAddress, model } = req.body || {};

  if (!Array.isArray(routeNodes) || routeNodes.length === 0) {
    return res.status(400).json({ error: 'routeNodes must be a non-empty array of node addresses' });
  }
  /* Три прыжка — разумный потолок для стенда: каждый слой добавляет
   * RSA-блок и свой конверт, и цепь из десятков узлов не даёт ничего,
   * кроме задержки. Больше пяти не разрешаем. */
  if (routeNodes.length > 5) {
    return res.status(400).json({ error: 'routeNodes supports at most 5 hops', got: routeNodes.length });
  }
  if (typeof prompt !== 'string' || prompt.length === 0) {
    /* Диагностика, а не смена контракта: OpenAI-клиенты по привычке шлют
     * `messages[]`, и общее «prompt must be a non-empty string» отправляло
     * их искать баг в шифровании. Контракт этот маршрута — `prompt`
     * (строка), так он и задокументирован в DEMO-RUNBOOK шаг 4 и так его
     * шлёт PWA (app/app.js:1154). Здесь только называем поле вслух. */
    if (Array.isArray(req.body && req.body.messages)) {
      return res.status(400).json({
        error: 'expected_field_prompt',
        note: 'Этот маршрут принимает `prompt` (строка), а не `messages[]` (OpenAI-формат). '
          + 'Соберите текст из messages и передайте в `prompt`.',
        received: 'messages',
        expected: 'prompt',
        example: { routeNodes: ['0x...'], prompt: 'demo' },
      });
    }
    return res.status(400).json({
      error: 'prompt must be a non-empty string',
      note: 'Поле `prompt` — непустая строка. Пример: {"routeNodes":["0x..."],"prompt":"demo"}',
    });
  }
  /* Промпт огромного размера в луковице раздувает каждый слой: RSA несёт
   * только ключ, но AES-конверт растёт линейно. Ограничиваем явно. */
  if (Buffer.byteLength(prompt, 'utf8') > 64 * 1024) {
    return res.status(413).json({ error: 'prompt exceeds 64 KiB' });
  }

  const route = [];
  for (const addr of routeNodes) {
    if (typeof addr !== 'string' || !addr.length) {
      return res.status(400).json({ error: 'routeNodes entries must be non-empty strings' });
    }
    const node = get('SELECT address, rsaPublicKeyPem FROM nodes WHERE address = ?', [addr]);
    if (!node) {
      return res.status(404).json({ error: 'route node not registered', address: addr });
    }
    if (!node.rsaPublicKeyPem) {
      /* Отказ именно здесь: собрать слой без ключа нельзя, и лучше сказать
       * это на входе, чем упасть на ONION_ROUTE_NODE_INCOMPLETE из глубины. */
      return res.status(409).json({
        error: 'route node has no rsaPublicKeyPem; register it via POST /node',
        address: addr,
      });
    }
    route.push({ address: node.address, rsaPublicKeyPem: node.rsaPublicKeyPem });
  }

  let built;
  try {
    built = onion.buildOnionRequest(
      { prompt, model: model || null, clientAddress: clientAddress || null },
      route,
    );
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  /* Доставка возможна только по демо-сети. Узлы из БД — это записи без
   * транспортного адреса: открыть сокет к ним некуда, поэтому обещать
   * доставку по произвольному маршруту нельзя. */
  let mesh = null;
  try {
    mesh = await ensureDemoMesh();
  } catch (_e) {
    mesh = null; /* сеть не поднялась — остаётся сборка пакета */
  }

  if (mesh) {
    const inMesh = new Set(mesh.nodes.map(n => n.address));
    const reachable = route.every(n => inMesh.has(n.address));

    if (reachable) {
      try {
        /* Внутрь слоя кладём те же поля, что собирались бы локально. */
        const delivered = await mesh.client.sendOnion({
          route: route.map(n => ({ address: n.address, rsaPublicKeyPem: n.rsaPublicKeyPem })),
          innerRequest: { prompt, model: model || null, clientAddress: clientAddress || null },
        });

        return res.json({
          ok: true,
          delivered: true,
          answer: delivered.answer,
          hops: delivered.hops,
          entryNode: delivered.entryNode,
          route: route.map(n => n.address),
          /* Пакет и ключ — те, что реально ушли в сеть. Отдавать здесь
           * `built` нельзя: второй сбор дал бы другой responseAesKey и
           * другой requestId, и клиент не расшифровал бы ответ. */
          onionPacket: delivered.onionPacket,
          packetBytes: delivered.packetBytes,
          /* TODO: Phase 3 - Move responseAesKey to client-side generation only,
           * remove from API response for production privacy. */
          responseAesKey: delivered.responseAesKey,
          transport: 'websocket',
          ttlMs: delivered.ttlMs,
        });
      } catch (e) {
        /* Сеть есть, но конкретный запрос не прошёл: воркер умер, слой
         * протух, сокет закрылся. Пакет при этом валиден, поэтому отдаём
         * его вместе с честной причиной — клиент может повторить. */
        return res.json({
          ok: true,
          delivered: false,
          deliveryError: e.message,
          hops: built.hops,
          entryNode: built.entryNode,
          route: route.map(n => n.address),
          onionPacket: built.onionPacket,
          packetBytes: Buffer.from(built.onionPacket, 'base64').length,
          /* TODO: Phase 3 - Move responseAesKey to client-side generation only,
           * remove from API response for production privacy. */
          responseAesKey: built.responseAesKey.toString('base64'),
          transport: 'websocket',
        });
      }
    }
  }

  const packetBuf = Buffer.from(built.onionPacket, 'base64');
  res.json({
    ok: true,
    hops: built.hops,
    entryNode: built.entryNode,
    route: route.map(n => n.address),
    onionPacket: built.onionPacket,
    packetBytes: packetBuf.length,
    /* TODO: Phase 3 - Move responseAesKey to client-side generation only,
     * remove from API response for production privacy. */
    responseAesKey: built.responseAesKey.toString('base64'),
    delivered: false,
    note: 'маршрут содержит узлы вне демо-сети: пакет собран, но по сети не отправлен',
  });
});

app.post('/work', handleWork);

/* --- Receipts --- */
app.get('/receipt/:worker', (req, res) => {
  const r = ledger.getCumulativeReceipt(req.params.worker);
  const node = get('SELECT stake, reputation FROM nodes WHERE address = ?', [req.params.worker]);
  res.json({
    ...r,
    node: node ? { stake: node.stake, reputation: node.reputation } : null,
    verified: ledger.verify(r).signatureValid,
  });
});

app.get('/receipts/:worker', (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  res.json(ledger.history(req.params.worker, limit));
});

/* Аудит DAG-цепи воркера.
 * Проверяет генезис-якорь, непрерывность workerSeq, сцепку prevReceiptHash,
 * сходимость нарастающих итогов и каждую подпись Ed25519. Отдаёт 200 и при
 * провале — «цепь битая» это результат проверки, а не ошибка запроса;
 * клиент должен увидеть, ГДЕ именно рвётся, а не голый 500.
 *
 * Цепь читается по workerSeq, а не по seq: seq глобальный и между чеками
 * одного воркера вклиниваются чужие. */
app.get('/receipt/:worker/audit', (req, res) => {
  const worker = req.params.worker;
  const rows = all(
    `SELECT * FROM work_receipts WHERE workerAddress = ? AND workerSeq IS NOT NULL
      ORDER BY workerSeq ASC`,
    [worker],
  );

  /* Воркер без чеков — не ошибка: цепь пуста и тривиально цела. */
  if (rows.length === 0) {
    return res.json({
      workerAddress: worker,
      valid: true,
      checkedCount: 0,
      headHash: null,
      genesisHash: getGenesisHash(worker),
      totalCumulativeTar: 0,
      note: 'нет выпущенных чеков',
    });
  }

  const result = verifyWorkerDagChain(rows, {
    verifyFn: verifyPayload,
    publicKeyPem: GATEWAY.publicKeyPem,
    receiptPayloadV1: receiptPayload,
  });

  res.json({
    workerAddress: worker,
    genesisHash: getGenesisHash(worker),
    ...result,
    /* Сколько чеков в цепи ещё на старой версии подписи: их сцепка
     * восстановлена бэкфиллом и подписью не покрыта. Честно показываем,
     * а не выдаём всю цепь за криптографически полную. */
    legacyUnsignedLinks: rows.filter(r => Number(r.payloadVersion || 1) < 2).length,
    signedLinks: rows.filter(r => Number(r.payloadVersion || 1) >= 2).length,
  });
});

/* Локальная проверка чека: клиент присылает чек, сервер ничего не досчитывает.
 * Подпись проверяется по публичному ключу шлюза (можно взять из /health). */
app.post('/receipt/verify', (req, res) => {
  const receipt = req.body?.receipt || req.body;
  if (!receipt || typeof receipt !== 'object') {
    return res.status(400).json({ error: 'receipt object is required' });
  }
  const pubPem = req.body?.publicKeyPem || GATEWAY.publicKeyPem;
  const { signatureValid, payload } = ledger.verify(receipt, pubPem);

  // Арифметика нарастающего итога: сумма прошлых начислений воркера + это.
  /* Адрес может отсутствовать, и это НЕ ошибка запроса.
   *
   * Чек Tier 6 исторически приходил без `workerAddress` (внешний вызов не
   * привязан к воркеру). `undefined` уезжал в bind-параметр SQLite, драйвер
   * бросал TypeError, и клиент получал 500 «Internal server error» вместо
   * внятного «подпись неверна/сумма не сходится». В PWA это превращалось в
   * `? не проверено` — то есть в молчание вместо ответа.
   *
   * Пустой адрес — законный случай: нарастающий итог тогда не с чем
   * сверять (у такого чека нет истории начислений), и честный ответ —
   * cumulativeValid: null, а не падение. */
  const worker = receipt.workerAddress ?? receipt.workerId ?? null;
  const hasWorker = typeof worker === 'string' && worker.length > 0;
  const prev = get(`SELECT COALESCE(SUM(rewardTar),0) AS s FROM work_receipts
                    WHERE workerAddress = ? AND seq < ?`,
    [hasWorker ? worker : '', Number(receipt.seq) || 0]);
  const expected = round(Number(prev?.s ?? 0) + Number(receipt.rewardTar ?? 0));
  const claimed = Number(receipt.cumulativeTotal);
  const cumulativeValid = hasWorker && Number.isFinite(claimed)
    ? Math.abs(expected - claimed) < 1e-6
    : null;

  res.json({
    signatureValid,
    cumulativeValid,
    expectedCumulative: hasWorker ? expected : null,
    claimedCumulative: Number.isFinite(claimed) ? claimed : null,
    payload,
    gatewayAddress: GATEWAY.address,
  });
});

/* --- On-chain settlement: только итоговый чек --- */
app.post('/settle', (req, res) => {
  const body = req.body || {};
  const workers = Array.isArray(body.workers) && body.workers.length
    ? body.workers
    : (typeof body.workerAddress === 'string' && body.workerAddress.length ? [body.workerAddress] : null);
  if (!workers) return res.status(400).json({ error: 'workerAddress or workers[] is required' });

  const out = workers.map(w => {
    const node = get('SELECT address FROM nodes WHERE address = ?', [w]);
    const receipt = ledger.getCumulativeReceipt(w);
    if (!node && receipt.cumulativeTotal === 0) {
      return { workerAddress: w, error: 'Unknown worker and nothing to settle' };
    }
    const r = ledger.settle({ workerAddress: w });
    return {
      workerAddress: w,
      receiptSeq: r.receipt.seq,
      amountTar: r.amountTar,
      txHash: r.txHash,
      alreadySettled: r.alreadySettled,
      receipt: r.receipt,
    };
  });

  const ok = out.filter(x => !x.error);
  res.json({
    settled: ok.length,
    failed: out.length - ok.length,
    intervalSec: CONFIG.SETTLEMENT_INTERVAL_SEC,
    note: 'On-chain пишется только итоговый накопительный чек. Начисления остаются off-chain.',
    results: out,
  });
});

app.get('/settlements', (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  /* `simulated` отдаётся явно булевым и всегда true, пока нет интеграции с
   * сетью: клиент не должен выводить это из статуса `confirmed`, который к
   * блокчейну отношения не имеет. */
  const rows = all(`SELECT id, workerAddress, receiptSeq, amountTar, txHash, status, createdAt,
                           simulated
                    FROM onchain_settlements ORDER BY createdAt DESC LIMIT ?`, [limit]);
  res.json(rows.map((r) => ({ ...r, simulated: r.simulated === 1 || r.simulated === true })));
});

/* --- Summary --- */
/* Снимок аудита казны. Вынесен ИЗ /summary в функцию, потому что теперь у
 * него два читателя: отчёт и блокирующий гейт начисления.
 *
 * ПОЧЕМУ ОДНА ФУНКЦИЯ, А НЕ ДВЕ ПОХОЖИЕ: гейт, считающий «по-своему», — это
 * второй источник истины того же факта. Через месяц кто-то поправит формулу в
 * одном месте, и отчёт скажет «сходится», а гейт — «нет» (или наоборот). Один
 * расчёт — одна правда.
 *
 * Формула: expected = работа по чекам + комиссия tier6 + выплаты казне как
 * воркеру. `cashbackOut` в сумму НЕ входит — необязательное вычитание давало
 * ложное holds:false, разобранное 29.10. */
function treasuryAuditSnapshot() {
  const totals = ledger.totals();
  const workReceiptsTar = Number(Number(totals.treasury ?? 0).toFixed(6));
  const tier6Row = get('SELECT COALESCE(SUM(treasuryTar), 0) AS s FROM tier6_calls');
  const tier6Tar = Number(Number(tier6Row?.s ?? 0).toFixed(6));
  const selfPayoutRow = get(
    `SELECT COALESCE(SUM(amountTar), 0) AS s FROM ledger_txs WHERE toAddress = ? AND kind = 'payout'`,
    [TREASURY_ADDRESS],
  );
  const selfPayoutTar = Number(Number(selfPayoutRow?.s ?? 0).toFixed(6));
  const cashbackOut = get(
    `SELECT COUNT(*) AS n, COALESCE(SUM(amountTar), 0) AS s FROM ledger_txs
      WHERE fromAddress = ? AND kind = 'cashback'`,
    [TREASURY_ADDRESS],
  );
  const cashbackOutRows = Number(cashbackOut?.n ?? 0);
  const cashbackOutTar = Number(Number(cashbackOut?.s ?? 0).toFixed(6));
  const treas = get('SELECT balanceTar FROM balances WHERE address = ?', [TREASURY_ADDRESS]);
  const actualBalanceTar = Number((treas?.balanceTar ?? 0).toFixed(6));
  const accruedTar = Number((workReceiptsTar + tier6Tar).toFixed(6));
  const expectedBalanceTar = Number((accruedTar + selfPayoutTar).toFixed(6));
  return {
    workReceiptsTar,
    tier6Tar,
    accruedTar,
    selfPayoutTar,
    cashbackOutTar,
    cashbackOutRows,
    expectedBalanceTar,
    actualBalanceTar,
    delta: Number((actualBalanceTar - expectedBalanceTar).toFixed(6)),
    holds: Math.abs(actualBalanceTar - expectedBalanceTar) < 1e-6 && cashbackOutRows === 0,
  };
}

app.get('/summary', async (_req, res) => {
  const t = ledger.totals();
  const gross = Number(t.feeGross) + Number(t.block);
  const distributed = Number(t.burn) + Number(t.treasury) + Number(t.royalty) + Number(t.reward);
  const treas = get('SELECT balanceTar FROM balances WHERE address = ?', [TREASURY_ADDRESS]);
  const burnt = get('SELECT balanceTar FROM balances WHERE address = ?', [CONFIG.BURN_ADDRESS]);
  const byTier = all(`SELECT tier, COUNT(*) AS receipts,
                             COALESCE(SUM(cwu),0) AS cwu,
                             COALESCE(SUM(rewardTar),0) AS reward,
                             COALESCE(SUM(feeRewardTar),0) AS fee,
                             COALESCE(SUM(blockRewardTar),0) AS block,
                             COALESCE(SUM(burnTar),0) AS burn
                      FROM work_receipts GROUP BY tier ORDER BY tier`);
  const settledCount = get('SELECT COUNT(*) AS c FROM onchain_settlements').c;

  /* Синтетика отдельно от живого труда (2.29.24).
   *
   * `receipts` ниже — сумма ВСЕХ чеков, включая /batch-test. До этой правки
   * читатель не мог узнать, сколько из них настоящие: демо-узлы пишут в тот
   * же леджер, и число выглядело как показатель сети. Теперь разбивка лежит
   * рядом: realReceipts + synthetic.receipts = receipts, и сходимость
   * проверяемая, а не обещанная. */
  const syntheticRow = get(`SELECT COUNT(*) AS c,
                                   COALESCE(SUM(cwu), 0) AS cwu,
                                   COALESCE(SUM(rewardTar), 0) AS tar
                            FROM work_receipts WHERE synthetic = 1`);
  const realRow = get(`SELECT COUNT(*) AS c,
                              COALESCE(SUM(cwu), 0) AS cwu,
                              COALESCE(SUM(rewardTar), 0) AS tar
                       FROM work_receipts WHERE synthetic = 0`);
  const syntheticReceipts = Number(syntheticRow?.c ?? 0);
  const realReceipts = Number(realRow?.c ?? 0);

  /* ===== Сжигание: ДВА источника, которые нельзя складывать молча =====
   *
   * Сожжённые TAR приходят из двух таблиц: рабочие чеки (`work_receipts`)
   * и вызовы Tier 6 (`tier6_calls`). Раньше в ответе стояли рядом
   * `totalBurnedTar` (только чеки) и `burnAddressBalanceTar` (оба), и на
   * проде они расходились ровно на Tier 6: 0.185113 против 0.185313 при
   * единственном вызове с burn 0.0002. Два соседних числа описывали разное
   * множество операций, и читатель не мог этого увидеть.
   *
   * Почему НЕ складываем их в `totalBurnedTar`, как предлагал первый вариант:
   * это поле стоит в одном ряду с `totalRewardTar`, `totalFeeGrossTar`,
   * `totalTreasuryTar`, и все они считаются из `work_receipts`. Сделав из
   * него гибрид, мы бы сломали именно ту согласованность ряда, ради которой
   * он существует: `receiptsByTier` перестал бы складываться в итог, а
   * `conservation.distributed` перестал бы с ним сходиться.
   *
   * Поэтому разница названа, а не спрятана: отдельное слагаемое
   * `totalBurnedTier6Tar` и блок `burnAudit`, который сверяет сумму частей
   * с балансом адреса сжигания. Тот же приём, что `conservation` против
   * `conservationTier6` в /health. */
  const tier6Burn = get('SELECT COALESCE(SUM(burnTar), 0) AS burn FROM tier6_calls');
  const burnReceiptsTar = Number(Number(t.burn).toFixed(6));
  const burnTier6Tar = Number(Number(tier6Burn?.burn ?? 0).toFixed(6));
  const burnAddressTar = Number((burnt?.balanceTar ?? 0).toFixed(6));
  const burnAccountedTar = Number((burnReceiptsTar + burnTier6Tar).toFixed(6));

  /* ===== Сверка казны: почему баланс не равен totalTreasuryTar =====
   *
   * 28.10 в аудите повис вопрос: баланс казны не совпадал с начисленным,
   * разница 0.006962 непонятного происхождения. Причина оказалась не
   * «внешним пополнением», а двумя слагаемыми:
   *
   *   +0.006762  чек seq 30 (21.10 21:57), где workerAddress = адрес казны:
   *              казна получила выплату как воркер;
   *   +0.001200  treasuryTar из tier6_calls — totalTreasuryTar читает
   *              ТОЛЬКО work_receipts, поэтому внешние вызовы не входят.
   *
   * Почему НЕ правим totalTreasuryTar: он стоит в одном ряду с totalRewardTar
   * и totalFeeGrossTar и все они из work_receipts — тот же довод, что для
   * totalBurnedTar (см. выше). Вместо этого — явная сверка, как burnAudit:
   * читатель видит, из чего сложился баланс, вместо догадок.
   *
   * ДЕФЕКТ, ПОЙМАННЫЙ ЭТОЙ ЖЕ СВЕРКОЙ 29.10. Первая версия формулы вычитала
   * `cashbackOutTar`. На проде это дало holds:false с delta ровно 0.0006 —
   * суммой шести tier6-кэшбэков, у которых в fromAddress стояла казна.
   * Но кэшбэк никогда не уходил с баланса казны: он возвращается из уже
   * списанной с плательщика комиссии. Ложная атрибуция в `credit` создавала
   * несуществующее списание. Формула исправлена (вычитания нет), сама запись
   * исправлена, старые строки мигрированы. `cashbackOutTar` оставлен как
   * диагностика: он обязан быть 0, и если снова станет больше — это баг
   * атрибуции, а не расход.
   *
   * ВАЖНО: строки `spend` с toAddress = казна в баланс казны НЕ идут.
   * debit() уменьшает баланс плательщика, а toAddress — только метка. Этот
   * учёт уже один раз давал неверную разбивку при реконструкции по kind. */
  const treasuryAudit = treasuryAuditSnapshot();
  /* Поля раскладываются в прежние имена намеренно: ответ /summary — контракт,
   * и переименование полей сломало бы читателей. Меняется только источник
   * вычисления — теперь он общий с блокирующим гейтом. */
  const {
    workReceiptsTar: treasuryWorkReceiptsTar,
    tier6Tar: treasuryTier6Tar,
    accruedTar: treasuryAccruedTar,
    selfPayoutTar,
    cashbackOutTar,
    cashbackOutRows,
    expectedBalanceTar: treasuryExpected,
    actualBalanceTar: treasuryActual,
  } = treasuryAudit;

  res.json({
    receipts: Number(t.receipts),
    /* Живой труд и синтетика — разные факты, а не одно число (2.29.24).
     * Сумма обязана сходиться с `receipts`; если нет — появился третий
     * источник чеков, не размеченный ни как real, ни как synthetic. */
    realReceipts,
    synthetic: {
      receipts: syntheticReceipts,
      cwu: Number(Number(syntheticRow?.cwu ?? 0).toFixed(6)),
      tar: Number(Number(syntheticRow?.tar ?? 0).toFixed(6)),
      note: 'синтетические чеки: /batch-test и demo-пути, не живой труд',
    },
    receiptsAudit: {
      real: realReceipts,
      synthetic: syntheticReceipts,
      total: Number(t.receipts),
      holds: realReceipts + syntheticReceipts === Number(t.receipts),
    },
    workers: get('SELECT COUNT(DISTINCT workerAddress) AS c FROM work_receipts').c,
    /* Воркеры P2P — рядом с `workers`, и это не дубль, а другой факт.
     * `workers` — сколько адресов УЖЕ отработали (история из work_receipts),
     * `active_p2p_workers` — сколько МОГУТ принять задачу сейчас. Слить их
     * значило бы показать мертвый узел живым или наоборот. */
    ...p2pWorkersFields(await p2pStatusFact()),
    totalCwu: Number(Number(t.cwu).toFixed(6)),
    totalRewardTar: Number(Number(t.reward).toFixed(6)),
    totalFeeRewardTar: Number(Number(t.fee).toFixed(6)),
    totalFeeGrossTar: Number(Number(t.feeGross).toFixed(6)),
    totalBlockRewardTar: Number(Number(t.block).toFixed(6)),
    /* Только рабочие чеки — в одном ряду с остальными total* из work_receipts.
     * Чтобы получить ВСЁ сожжённое, сложи с `totalBurnedTier6Tar` или возьми
     * `burnAudit.accountedTar`; сверка с балансом — там же. */
    totalBurnedTar: burnReceiptsTar,
    /* Отдельное слагаемое: внешние вызовы не пишут work_receipts, поэтому
     * без этого поля их сжигание не видно ни в одном total*. */
    totalBurnedTier6Tar: burnTier6Tar,
    totalTreasuryTar: Number(Number(t.treasury).toFixed(6)),
    totalLoraRoyaltyTar: Number(Number(t.royalty).toFixed(6)),
    /* Утилизация токена: сколько TAR потрачено ВНУТРИ контура.
     *
     * Источник — ledger_txs, а не work_receipts: утилизация это движение с
     * баланса клиента (kind='utilization'), и в чеке её нет как отдельного
     * поля. Считать по чекам значило бы показывать ноль при живом механизме.
     *
     * Метрика нужна как доказательство компонента 7: до неё «утилизация»
     * была словом в манифесте, grep по коду давал 0 вхождений. */
    totalUtilizedTar: Number(
      Number(get(
        `SELECT COALESCE(SUM(amountTar), 0) AS s FROM ledger_txs WHERE kind = 'utilization'`,
      ).s).toFixed(6),
    ),
    totalUtilizedCount: Number(get(
      `SELECT COUNT(*) AS c FROM ledger_txs WHERE kind = 'utilization'`,
    ).c),
    burnAddressBalanceTar: burnAddressTar,
    treasuryBalanceTar: Number((treas?.balanceTar ?? 0).toFixed(6)),
    /* Сверка вместо надежды: сумма двух источников обязана совпасть с
     * балансом адреса сжигания до 1e-6. Если разойдётся — значит появился
     * третий путь сжигания, который не учтён ни в одной таблице. */
    burnAudit: {
      workReceiptsTar: burnReceiptsTar,
      tier6Tar: burnTier6Tar,
      accountedTar: burnAccountedTar,
      addressBalanceTar: burnAddressTar,
      delta: Number((burnAccountedTar - burnAddressTar).toFixed(6)),
      holds: Math.abs(burnAccountedTar - burnAddressTar) < 1e-6,
    },
    /* Сверка казны: три слагаемых, которые раньше были «непонятной
     * разницей». holds: true означает, что баланс объяснён полностью. */
    treasuryAudit: {
      workReceiptsTar: treasuryWorkReceiptsTar,
      tier6Tar: treasuryTier6Tar,
      accruedTar: treasuryAccruedTar,
      selfPayoutTar,
      /* Должно быть 0. Ненулевое значение = дефект атрибуции cashback,
       * а не расход казны: в формулу ожидаемого баланса не входит. */
      cashbackOutTar,
      cashbackOutRows,
      expectedBalanceTar: treasuryExpected,
      actualBalanceTar: treasuryActual,
      delta: treasuryAudit.delta,
      holds: treasuryAudit.holds,
    },
    onchainSettlements: settledCount,
    /* Честная маркировка: записи в onchain_settlements созданы локально,
     * txHash — randomBytes(32). Пока это так, флаг не должен становиться
     * false ни при каких условиях, иначе статус `confirmed` начнут читать
     * как подтверждение в сети. */
    onchain: {
      simulated: true,
      note: 'No blockchain integration',
    },
    receiptsByTier: byTier,
    conservation: {
      gross: Number(gross.toFixed(6)),
      distributed: Number(distributed.toFixed(6)),
      delta: Number((distributed - gross).toFixed(6)),
      holds: Math.abs(distributed - gross) < 1e-6,
      /* См. /health: резерв отдаётся рядом с delta, но не внутри неё. */
      reservedTar: Number(reservedTarTotal().toFixed(6)),
    },
  });
});

/* ===== Worker mode: настоящий узел забирает задачу сам =====
 * Zero-disk: модель живёт на железе воркера, сервер только передаёт промпт
 * и принимает результат. Ни .gguf, ни весов на этом хосте нет.
 *
 * Это Вариант А по важности, а не запасной: первый настоящий узел сети
 * должен быть виден, поэтому /health показывает активных воркеров. */
const WORKER_TASK_TTL_MS = Number(process.env.WORKER_TASK_TTL_MS || 30000);
/* Сколько раз задачу можно вернуть в очередь после потери воркера.
 *
 * Без этого счётчика «возврат в pending» при живом, но зацикленном воркере
 * дал бы бесконечную пересылку одного и того же запроса. Одна повторная
 * попытка — это лечение разрыва сокета; вторая подряд означает, что дело не
 * в канале, и честнее отпустить задачу по TTL, чем гонять её вечно. */
const WORKER_TASK_MAX_REQUEUES = Number(process.env.WORKER_TASK_MAX_REQUEUES || 1);
/* Окно присутствия: сколько воркер считается живым после последнего опроса.
 * 15 с при опросе раз в секунду дают запас 15x, а уснувший ПК виден как
 * отсутствующий уже через 15 с, а не через две минуты. Держится только
 * вместе с пульсом во время генерации: 7B на CPU думает дольше 15 с, и без
 * пульса живой воркер выглядел бы офлайн ровно в момент работы. */
/* Окно присутствия: сколько воркер считается живым после последнего опроса.
 * 60 с при опросе раз в секунду дают запас 60x. Было 15 с — на демо баннер
 * гас, если человек отвлёкся на двадцать секунд, и живой ПК показывался как
 * офлайн. Побочный эффект честности: отсутствующий воркер теперь виден как
 * отсутствующий через минуту, а не через 15 с. Держится вместе с пульсом во
 * время генерации: 7B на CPU думает дольше 60 с, и без пульса живой воркер
 * выглядел бы офлайн ровно в момент работы. */
const WORKER_ACTIVE_WINDOW_MS = Number(process.env.WORKER_ACTIVE_WINDOW_MS || 60000);
const WORKER_MIN_SUBMIT_MS = 500; // защита от мгновенного «ответа без работы»

/* Есть ли воркер, который недавно забирал задачи. Если нет — /inference
 * не должен ждать 30 секунд впустую, он сразу уходит в следующий режим. */
function hasActiveWorker() {
  const cutoff = Date.now() - WORKER_ACTIVE_WINDOW_MS;
  const row = get(
    `SELECT COUNT(*) AS c FROM worker_presence WHERE lastSeenAt >= ?`,
    [cutoff],
  );
  return Number(row?.c || 0) > 0;
}

/* ===== Шифрование промптов в очереди =====
 * Ключ на задачу живёт ТОЛЬКО в памяти процесса: он не пишется ни в БД, ни в
 * лог. Смысл в том, что дамп базы (бэкап, утёкший файл) больше не содержит
 * текстов пользователей. Сервер не может расшифровать задачу после рестарта —
 * и это правильное поведение: незавершённые задачи истекут, а не оживут. */
const workerTaskKeys = new Map();

function encryptWithKey(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
}

function decryptWithKey(blob, key) {
  if (typeof blob !== 'string' || !blob.startsWith('enc:v1:')) return null;
  const parts = blob.split(':');
  if (parts.length !== 5) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[2], 'base64'));
    decipher.setAuthTag(Buffer.from(parts[3], 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(parts[4], 'base64')), decipher.final()]).toString('utf8');
  } catch (_e) {
    return null;
  }
}

/* Публикация задачи и ожидание результата. Крутим setTimeout, а не блокирующий
 * цикл: пока /inference ждёт, сервер обязан обслуживать /worker/poll. */
/* ===== Входящий WS-транспорт (v2.17.0) =====
 *
 * Экземпляр один на процесс. Создаётся здесь, потому что ниже его зовёт
 * enqueueWorkerTask, а функция объявлена выше своих использований. */
const wsInbound = createWsInbound({
  get, run, all,
  log: (msg) => console.log(msg),
  /* Сброс кэша P2P-факта: активный воркер должен быть виден в /health сразу,
   * а не через 15 с — иначе браузер отказывает в P2P по устаревшему нулю. */
  onWorkerReady: () => { _p2pCache = { at: 0, value: null }; },
  /* Результат из WS разбирается ТОЙ ЖЕ функцией, что и HTTP /worker/submit:
   * иначе подписавшийся воркер получал бы более мягкие правила (без проверки
   * модели, без TTL) — см. комментарий у ingestWorkerResult. */
  onResult: (workerAddress, frame) => {
    const body = {
      taskId: frame.taskId,
      workerAddress,
      response: typeof frame.response === 'string' ? frame.response : null,
      encryptedResponse: typeof frame.encryptedResponse === 'string' ? frame.encryptedResponse : null,
      model: frame.model,
      usage: frame.usage || null,
      tokensGenerated: frame.tokensGenerated,
      source: frame.source,
      error: frame.error,
      /* Хеш промпта от воркера (2.23.3). Без этой строки WS-путь терял бы
       * его молча, и одна ветка проверяла бы целостность, а другая — нет. */
      promptHash: typeof frame.promptHash === 'string' ? frame.promptHash : null,
    };
    const out = ingestWorkerResult(body);
    if (out.status !== 200) {
      /* Не роняем сокет: один плохой результат не повод рвать канал, по
       * которому пойдут следующие задачи. Воркер получит ERROR и решит сам. */
      console.log(`ws: результат ${frame.taskId} отклонён (${out.status}) ${JSON.stringify(out.body)}`);
    }
  },
  /* Сокет воркера умер, а задача осталась у него в работе.
   *
   * Раньше такая строка просто висела в 'claimed' до TTL и умирала как
   * 'expired': воркер уже не пришлёт результат, а опрос её не видит, потому
   * что статус не 'pending'. На живом ПК владельца это и произошло — задача
   * wt_2e1514… ушла в 17:44:20, сокет разорван в 17:45:05, в 17:46:50
   * 'expired' при полностью рабочем сервере.
   *
   * Возвращаем в очередь ТОЛЬКО если дедлайн ещё не прошёл и попыток было
   * меньше лимита: иначе получили бы бесконечную пересылку одной задачи
   * между узлами, которые на ней падают. */
  onWorkerLost: (workerAddress, taskId) => {
    const row = get('SELECT status, expiresAt, requeues, signedBound FROM worker_tasks WHERE taskId = ?', [taskId]);
    if (!row || row.status !== 'claimed') return;
    if (Date.now() >= Number(row.expiresAt)) return;
    /* Подписанную задачу НЕ переназначаем (2.29.30, пункт 4).
     *
     * Подпись клиента привязана к адресу воркера: `addr:worker:tier:
     * hash:nonce:ts`. Вернуть такую строку в пул — значит отдать её
     * другому узлу, где подпись заведомо не сойдётся. Сервер ответил бы
     * 400 уже после ожидания, и человек видел бы «ошибка подписи» вместо
     * настоящей причины — «воркер, которому вы адресовали задачу, отвалился».
     * Падаем сразу и называем причину: клиент подпишет заново под живого. */
    if (Number(row.signedBound) === 1) {
      run(`UPDATE worker_tasks SET status = 'failed', error = 'SIGNED_WORKER_LOST',
             finishedAt = ? WHERE taskId = ? AND status = 'claimed'`, [Date.now(), taskId]);
      console.log(`ws: воркер ${String(workerAddress).slice(0, 10)}… потерян — подписанная задача ${taskId} не переназначается`);
      return;
    }
    const tries = Number(row.requeues || 0);
    if (tries >= WORKER_TASK_MAX_REQUEUES) {
      console.log(`ws: задача ${taskId} уже возвращалась ${tries} раз — оставляю истекать`);
      return;
    }
    /* intendedWorker сбрасывается вместе с claimedAt: воркера больше нет, и
     * держать задачу за ним — значит дать ей истечь при живых узлах. */
    const back = run(
      `UPDATE worker_tasks SET status = 'pending', claimedAt = NULL, workerAddress = NULL,
         intendedWorker = NULL, dispatchedVia = NULL, requeues = COALESCE(requeues, 0) + 1
       WHERE taskId = ? AND status = 'claimed'`,
      [taskId],
    );
    if (back && Number(back.changes) === 1) {
      console.log(`ws: воркер ${String(workerAddress).slice(0, 10)}… потерян — задача ${taskId} возвращена в очередь`);
    }
  },
});

/* ===== P2P-маршрут доставки задачи (2.22.2) =====
 *
 * ПОРЯДОК: WS → P2P → poll. WS остаётся первым: он уже открыт и даёт
 * доставку без задержки. P2P идёт вторым, потому что к нему надо ещё
 * сходить в мост за списком каналов. Poll — последнее отступление, он
 * работает всегда и ничего не требует.
 *
 * ПОЧЕМУ FIRE-AND-FORGET. `enqueueWorkerTask` синхронна и обязана
 * вернуть промис ожидания сразу — на ней висит /inference. Сходить в
 * мост и дождаться генерации можно только в фоне; результат всё равно
 * приходит в ту же строку `worker_tasks` через `ingestWorkerResult`.
 *
 * ПОЧЕМУ ТАЙМАУТ МЕНЬШЕ TTL. `WORKER_TASK_TTL_MS` = 30 000, а ждущий
 * цикл отваливается на TTL+5с. Если попросить у моста больше, ответ
 * придёт после того, как задача уже `expired`, и работа воркера
 * пропадёт впустую. 25 000 оставляет запас на доставку кадра. */
const P2P_TASK_ROUTING = process.env.P2P_TASK_ROUTING !== '0';
const P2P_TASK_TIMEOUT_MS = Number(process.env.P2P_TASK_TIMEOUT_MS || 25000);

/* Отказы, после которых ТОЧНО ничего не исполнялось — такую задачу
 * можно безопасно вернуть в очередь, и её заберёт poll.
 *
 * Чего здесь НЕТ намеренно: `EXEC_TIMEOUT` и `TASK_TIMEOUT`. К этому
 * моменту воркер уже мог начать генерацию, и возврат в очередь дал бы
 * вторую генерацию того же промпта — двойная работа и двойной расход.
 * Такая строка остаётся 'claimed' до TTL: если воркер успеет, результат
 * ещё примут, а если нет — истечёт без повторов. */
const P2P_SAFE_TO_REQUEUE = new Set([
  'BRIDGE_UNREACHABLE', 'NO_TASK_CHANNEL', 'NO_CHANNEL_FOR_WORKER', 'BAD_TOKEN',
  'NO_LOCAL_EXECUTOR', 'UNKNOWN_TASK', 'CHANNEL_GONE',
]);

/* Подписанная задача НЕ возвращается в пул (2.29.30, пункт 4).
 *
 * Клиент подписал строку `addr:worker:tier:hash:nonce:ts`, и она верна
 * только для названного адреса. Любой возврат в `pending` с обнулённым
 * `intendedWorker` отдал бы её другому узлу, где подпись не сойдётся —
 * человек получил бы 400 «подпись неверна» вместо настоящей причины.
 *
 * Функция помечает строку `failed` и возвращает true, если это удалось:
 * вызывающий код тогда НЕ должен делать requeue. Одно место вместо копии
 * условия в четырёх ветках — иначе пятая ветка, добавленная позже, снова
 * откроет ту же дыру. */
function failSignedBound(taskId, reason) {
  try {
    const r = run(`UPDATE worker_tasks SET status = 'failed', error = ?, finishedAt = ?
                    WHERE taskId = ? AND status IN ('pending','claimed') AND signedBound = 1`,
      [reason, Date.now(), taskId]);
    if (r && Number(r.changes) === 1) {
      console.log(`[dispatch] подписанная задача ${taskId} не переназначается: ${reason}`);
      return true;
    }
  } catch (_e) { /* отказ не должен ломать сам отказ */ }
  return false;
}

/* Адреса, у которых открыт авторизованный канал задач.
 * `channels` в ответе моста — единственный способ узнать адрес воркера:
 * без адреса нечем заполнить `workerAddress` при claim, и приём
 * результата отклонит его как чужой (409). */
async function p2pTaskChannels() {
  const r = await p2pBridge.send({ action: 'channels' }, { timeoutMs: 1500 });
  if (!r || r.ok !== true || !Array.isArray(r.channels)) return [];
  return r.channels.filter((c) => c && typeof c.address === 'string');
}

/**
 * Попытаться отдать задачу по P2P одному из воркеров с открытым каналом.
 * Никогда не бросает: любой отказ — это просто «не получилось» и задача
 * ждёт poll.
 */
async function dispatchTaskOverP2p({
  taskId, taskBody, sessionKey, model, tier, excludeSet = null, preferAddress = null,
}) {
  let channels;
  try {
    channels = await p2pTaskChannels();
  } catch (_e) {
    return { attempted: false, reason: 'channels_failed' };
  }
  if (!channels.length) return { attempted: false, reason: 'no_channel' };

  /* Кому именно.
   *
   * `preferAddress` — адрес, для которого строка уже нацелена (рука роя
   * через `forceWsAddr`, или `intendedWorker`). Раньше здесь стоял
   * `channels[0]`: с одним P2P-воркером это работало, с двумя — обе руки
   * роя уходили ОДНОМУ воркеру, он считал два раза, а `workerAddress`
   * второй строки перезаписывался на того же адресата. «Параллельно двум»
   * оказывалось «дважды одному», и оплачивалось как две работы.
   *
   * Отказ при отсутствии канала именно у этого адреса — не ошибка: строка
   * остаётся `pending`, и её заберёт `/worker/poll`. */
  /* Отказ здесь БОЛЬШЕ НЕ ОСТАВЛЯЕТ задачу привязанной к мёртвому адресу.
   *
   * Что было. Строка уходила в `pending` с `intendedWorker = <адрес>`, а
   * `/worker/poll` берёт только свои или `NULL`. Если адресат не отвечает,
   * задачу не видит НИКТО: она висит до TTL и истекает. Именно так 11.11.2026
   * две задачи (`wt_801d…`, `wt_9ac2…`) умерли, имея живой воркер рядом.
   *
   * Почему это безопасно. `releaseToPool` срабатывает только пока строка
   * `pending` — то есть пока никто её не забрал, и двойной генерации быть
   * не может. Если бы её уже схватил WS, статус был бы `claimed`, и функция
   * ничего не меняет. */
  const releaseToPool = (reason) => {
    /* Подписанная под конкретного воркера задача в пул не уходит: см.
     * failSignedBound. Отказ сохраняет настоящую причину, а не превращает
     * её в «подпись неверна» на другом узле. */
    if (failSignedBound(taskId, 'SIGNED_WORKER_UNAVAILABLE')) {
      return { attempted: false, reason: 'signed_worker_unavailable' };
    }
    try {
      run(`UPDATE worker_tasks SET intendedWorker = NULL
           WHERE taskId = ? AND status = 'pending'`, [taskId]);
    } catch (_e) { /* освобождение не должно ломать сам отказ */ }
    return { attempted: false, reason };
  };

  const chosen = channelPick.pickChannel(channels, { preferAddress, excludeSet });
  if (!chosen.channel) {
    const why = chosen.reason === 'ALL_EXCLUDED' ? 'all_excluded' : 'no_channel';
    console.log(`[dispatch] p2p: задача ${taskId} не отправлена — ${why}` +
      ` (каналов ${channels.length}, просили ${preferAddress ?? 'любой'})` +
      (preferAddress ? ' — снимаю привязку, чтобы забрал опрос' : ''));
    return releaseToPool(why);
  }
  const pick = chosen.channel;

  const addr = String(pick.address).toLowerCase();

  /* Ключ сессии запечатываем на тот же публичный ключ, что и на WS. Это
   * не мягче WS: открытый ключ не уезжает ни при каком отказе — если
   * привязанного ключа нет, P2P-доставку не пробуем вообще. */
  let sealedKey = null;
  try {
    const bound = pollBoundKey(addr);
    if (bound && bound.pubkeyHex) {
      sealedKey = workerBox.sealToWorker(bound.pubkeyHex, sessionKey.toString('base64'));
    }
  } catch (_e) { sealedKey = null; }
  if (!sealedKey) {
    console.log(`[dispatch] p2p: у ${addr.slice(0, 10)}… нет привязанного ключа` +
      ' — снимаю привязку задачи, чтобы её забрал опрос');
    return releaseToPool('no_bound_key');
  }

  /* Атомарный claim — до отправки, как и на WS. Иначе воркер мог бы
   * получить одну задачу и кадром, и опросом, и посчитать дважды. */
  const claimed = run(
    `UPDATE worker_tasks SET status = 'claimed', claimedAt = ?, workerAddress = ?, intendedWorker = ?,
           dispatchedVia = 'p2p'
     WHERE taskId = ? AND status = 'pending'`,
    [Date.now(), addr, addr, taskId],
  );
  if (!claimed || Number(claimed.changes) !== 1) {
    return { attempted: false, reason: 'already_claimed' };
  }

  const frame = {
    action: 'task',
    task: {
      taskId,
      encryptedPayload: encryptWithKey(taskBody, sessionKey),
      sessionKey: sealedKey,
      keyEncryption: 'box:v1',
      encryption: 'aes-256-gcm',
      model: model || null,
      tier: tier || null,
      createdAt: Date.now(),
      expiresAt: Date.now() + WORKER_TASK_TTL_MS,
      deadlineMs: WORKER_TASK_TTL_MS,
    },
  };

  let reply;
  console.log(`[dispatch] p2p: задача ${taskId} → ${addr.slice(0, 10)}… (каналов ${channels.length})`);
  try {
    /* `address` — чтобы задача ушла ИМЕННО тому воркеру, для которого
     * строка уже claim'нута выше. Без него мост брал первый живой канал,
     * и при двух узлах ответ отклонялся как чужой (409). */
    reply = await p2pBridge.task(frame, { timeoutMs: P2P_TASK_TIMEOUT_MS, address: addr });
  } catch (e) {
    reply = { ok: false, error: 'BRIDGE_UNREACHABLE', detail: e.message };
  }

  /* Отказ, при котором гарантированно ничего не исполнялось. `via`
   * проверяем отдельно: мост отвечает `via:'p2p'` только когда ответ
   * реально прошёл по сети. */
  if (!reply || reply.ok !== true) {
    const err = (reply && reply.error) || 'UNKNOWN';
    if (P2P_SAFE_TO_REQUEUE.has(err)) {
      if (failSignedBound(taskId, 'SIGNED_WORKER_LOST')) {
        return { attempted: true, delivered: false, reason: 'signed_worker_lost' };
      }
      run(`UPDATE worker_tasks SET status = 'pending', claimedAt = NULL, workerAddress = NULL,
             intendedWorker = NULL, dispatchedVia = NULL
           WHERE taskId = ? AND status = 'claimed'`, [taskId]);
      console.log(`p2p: задача ${taskId} не ушла (${err}) — оставлена в очереди для poll`);
      return { attempted: true, delivered: false, reason: err };
    }
    console.log(`p2p: задача ${taskId} без ответа (${err}) — оставляю claimed до TTL, чтобы не считать дважды`);
    return { attempted: true, delivered: false, reason: err };
  }

  /* Ответ воркера — в тот же приём, что HTTP /worker/submit и WS-кадр.
   * Один транспорт не должен быть мягче другого: правила одинаковые. */
  const r = reply.result || {};
  if (r.ok === false) {
    /* Воркер ответил отказом (модель недоступна и т.п.). Это не работа,
     * поэтому строку можно вернуть в очередь — но только для отказов,
     * не связанных с таймаутом исполнения. */
    const err = r.reason || r.error || 'EXEC_FAILED';
    if (P2P_SAFE_TO_REQUEUE.has(err)) {
      /* Подписанная задача и здесь не переезжает: воркер отказал, но это
       * не повод отдавать её другому адресу (2.29.30, пункт 4). */
      if (failSignedBound(taskId, 'SIGNED_WORKER_LOST')) {
        console.log(`p2p: подписанная задача ${taskId} не переназначается (${err})`);
        return { attempted: true, delivered: true, executed: false, reason: 'signed_worker_lost' };
      }
      run(`UPDATE worker_tasks SET status = 'pending', claimedAt = NULL, workerAddress = NULL,
             intendedWorker = NULL, dispatchedVia = NULL
           WHERE taskId = ? AND status = 'claimed'`, [taskId]);
    } else {
      run(`UPDATE worker_tasks SET status = 'failed' WHERE taskId = ? AND status = 'claimed'`, [taskId]);
    }
    console.log(`p2p: воркер ${addr.slice(0, 10)}… отказал по ${taskId}: ${err}`);
    return { attempted: true, delivered: true, executed: false, reason: err };
  }

  const out = ingestWorkerResult({
    taskId,
    workerAddress: addr,
    response: typeof r.payload?.response === 'string' ? r.payload.response : null,
    encryptedResponse: typeof r.payload?.encryptedResponse === 'string' ? r.payload.encryptedResponse : null,
    /* Хеш промпта (2.23.3): третий транспорт обязан подчиняться тем же
     * правилам, что HTTP и WS — иначе P2P стал бы способом обойти сверку.
     * Читаем ДВА места: p2p-исполнитель в воркере кладёт payload вложенным
     * (`r.payload.promptHash`), а WS-кадр — разворачивает его в корень.
     * Если читать только одно, один из транспортов молча терял бы хеш и
     * выглядел бы как «воркер не прислал». */
    promptHash: typeof r.promptHash === 'string' ? r.promptHash
      : (typeof r.payload?.promptHash === 'string' ? r.payload.promptHash : null),
    model: r.model,
    usage: r.usage || null,
    source: r.source,
    error: r.error,
    errorDetail: r.errorDetail,
  });
  if (out.status !== 200) {
    console.log(`p2p: результат ${taskId} отклонён (${out.status}) ${JSON.stringify(out.body)}`);
  } else {
    console.log(`p2p: задача ${taskId} выполнена воркером ${addr.slice(0, 10)}…`);
  }
  return { attempted: true, delivered: true, executed: true, accepted: out.status === 200 };
}

function enqueueWorkerTask({ prompt, model, tier, workerAddress = null, maxTokens = null, excludeWsAddr = null, forceWsAddr = null, onEnqueued = null, messages = null, canonicalPrompt = null, tools = null, signedBound = false }) {
  const taskId = 'wt_' + crypto.randomBytes(12).toString('hex');
  const now = Date.now();
  const sessionKey = crypto.randomBytes(32);
  workerTaskKeys.set(taskId, sessionKey);
  /* Канонический текст разговора — то, что воркер обязан воспроизвести.
   *
   * ПОЧЕМУ ДЛЯ ХЕША НЕ ГОДИТСЯ ПОСЛЕДНИЙ ВОПРОС. `promptHash` — это
   * связка: сервер заверяет содержимое задачи, воркер возвращает хеш того,
   * что расшифровал. Если хешировать только текущий вопрос, история
   * останется вне заверения, и одобрение HITL на дешёвую задачу открывало
   * бы дорогую с тем же вопросом и другой историей.
   *
   * ПОЧЕМУ БЕЗ `messages` ВСЁ ОСТАЁТСЯ КАК БЫЛО. `canonicalPrompt` не
   * задан — хешируется `prompt`, и в тело едет ровно `{prompt, maxTokens}`.
   * Байтовое совпадение со старым форматом: установленные воркеры не
   * должны ничего заметить, и 1266 тестов шлют именно этот путь. */
  const hashText = typeof canonicalPrompt === 'string' ? canonicalPrompt : String(prompt);
  const promptHash = crypto.createHash('sha256').update(hashText, 'utf8').digest('hex');
  /* Предел генерации едет ВНУТРИ зашифрованной части задачи, а не отдельным
   * полем в кадре. Иначе потолок, названный сервером, лежал бы открытым
   * текстом и мог быть подменён на любом посреднике — а смысл потолка в том,
   * чтобы ограничить именно воркер. */
  const taskBody = JSON.stringify({
    /* В `prompt` всегда канонический текст, даже когда едет `messages`:
     * воркер, установленный ДО этой версии, поля `messages` не знает и
     * отправит в модель именно `prompt`. Положив туда транскрипт, мы
     * сохраняем ему контекст без обрезки до последнего вопроса — старый
     * воркер деградирует по качеству, но не теряет историю целиком. */
    prompt: hashText,
    /* Структурированная история. Новый воркер использует её вместо
     * `prompt`; хеш всё равно считается по `prompt`, чтобы сверка не
     * зависела от версии воркера.
     *
     * Условие — `canonicalPrompt`, а не наличие `messages`. Сервер собирает
     * `messages` И для старого входа `prompt` (один ход user): это удобно
     * внутри кода, но выгружать это в тело нельзя — тогда запрос,
     * присланный без истории, получил бы поле, которого в контракте
     * 2.28.4 не было. Тест поймал ровно это: обещанная байт-в-байт
     * совместимость нарушалась в самом теле задачи. */
    ...(typeof canonicalPrompt === 'string' && Array.isArray(messages) && messages.length
      ? { messages }
      : {}),
    /* P1.1b: схемы инструментов для модели. Едут ВНУТРИ зашифрованного
     * тела — как и промпт: набор разрешённых агенту инструментов говорит
     * о его правах, и открытым текстом в кадре это лишняя утечка.
     *
     * Пустой массив не отправляем: воркер тогда не добавляет `tools` в
     * запрос к Ollama, и поведение остаётся байт-в-байт прежним. */
    ...(Array.isArray(tools) && tools.length ? { tools } : {}),
    maxTokens: Number(maxTokens) > 0 ? Math.trunc(Number(maxTokens)) : CONFIG.MAX_TOKENS_PER_TASK,
  });
  /* Тот же потолок кладём в строку: на приёме результата его надо СВЕРИТЬ с
   * заявленными токенами. Одно число на задачу — один источник истины;
   * пересчёт по зашифрованному телу на приёме потребовал бы ключа сессии,
   * которого к тому моменту может уже не быть (он удаляется при чтении). */
  const taskMaxTokens = Number(maxTokens) > 0
    ? Math.trunc(Number(maxTokens))
    : CONFIG.MAX_TOKENS_PER_TASK;
  run(
    `INSERT INTO worker_tasks (taskId, encryptedPayload, model, tier, status, createdAt, expiresAt, intendedWorker, maxTokens, promptHash, signedBound)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
    [taskId, encryptWithKey(taskBody, sessionKey), model || null, tier || null, now, now + WORKER_TASK_TTL_MS,
      workerAddress ? String(workerAddress).toLowerCase() : null, taskMaxTokens, promptHash,
      signedBound ? 1 : 0],
  );

  /* Коллбек отдаёт taskId СРАЗУ после INSERT, а не в resolve. Private Swarm
   * отменяет проигравшую задачу, пока победитель ещё думает; из resolve он
   * узнал бы его только после ответа, то есть когда отменять уже бессмысленно. */
  if (typeof onEnqueued === 'function') {
    try { onEnqueued(taskId); } catch (_e) { /* коллбек не должен ломать отправку */ }
  }

  /* --- Гибридная отправка: WS, если есть кому, иначе poll ---
   *
   * Задача уже лежит в worker_tasks строкой 'pending' — это и есть путь
   * отступления. Дальше пробуем отдать её сразу по сокету.
   *
   * Порядок принципиален: сначала атомарный claim, потом отправка. Если
   * отправить и оставить 'pending', воркер мог бы получить её дважды —
   * кадром и ближайшим /worker/poll — и посчитать дважды. Между UPDATE и
   * send есть окно, но оно безопасно: строка уже 'claimed', и poll её не
   * увидит; если send упадёт, мы вернём 'pending' и полл подхватит. */
  /* `forceWsAddr` — отдать задачу ИМЕННО этому сокету, без повторного выбора.
   * Нужен только Private Swarm: адреса там выбираются заранее (два разных), и
   * второй pickLeastBusy мог бы вернуть того же воркера, которого уже занял
   * первый вызов — особенно если первый к этому моменту стал наименее занятым.
   *
   * `excludeWsAddr` — адрес, которому задачу отдавать НЕЛЬЗЯ. Простая защита
   * на случай вызова без forceWsAddr: две задачи на один промпт обязаны уйти
   * разным воркерам, иначе «параллельно двум» окажется дважды одному. */
  const excludeSet = excludeWsAddr ? new Set([String(excludeWsAddr).toLowerCase()]) : null;
  const wsAddr = forceWsAddr
    ? String(forceWsAddr).toLowerCase()
    : wsInbound.pickLeastBusy(tier, excludeSet, model || null);

  /* КЛЮЧ СЕССИИ В WS-КАДРЕ ЗАПЕЧАТАН, А НЕ ПЕРЕДАН ОТКРЫТЫМ.
   *
   * Что было. Здесь стояло `sessionKey: sessionKey.toString('base64')` —
   * голый ключ рядом с шифротекстом в одном и том же кадре. То есть шифрование
   * промпта не защищало ничего: перехвативший кадр (или посредник, или лог
   * прокси на пути сокета) получал и замок, и ключ к нему. `/worker/poll` этот
   * класс закрыл раньше — там ключ печатается на публичный ключ воркера
   * (`box:v1`), — а WS-путь остался с прошлым поведением. Один транспорт
   * обязан быть не мягче другого, поэтому дыра закрывается здесь тем же
   * механизмом `worker-box`, а не вторым, «похожим».
   *
   * Почему это всегда возможно именно на WS. Адрес сюда попадает только из
   * `wsInbound.workers`, а туда воркер попадает единственным путём — через
   * рукопожатие с подписью, где `ws_worker_auth` фиксирует его `pubkeyHex`
   * (`ws-inbound.js:345-357`). Значит привязанный ключ есть по построению.
   *
   * Почему при неудаче печати задача НЕ уходит по WS. Соблазн был повторить
   * поведение poll: отдать голый base64 с честным `keyEncryption: 'none'`.
   * Но это означало бы, что дыра, которую мы закрываем, продолжает жить в
   * аварийной ветке, — а аварийная ветка и есть то, что срабатывает при
   * поломке. Вместо этого кадр не отправляется вовсе: строка остаётся
   * `pending`, и задачу заберёт `/worker/poll` своим путём. Задача не теряется
   * (TTL 150 с, воркер опрашивает), а открытый ключ не уезжает никогда. */
  let wsKeyField = null;
  if (wsAddr) {
    try {
      const boundWs = pollBoundKey(wsAddr);
      if (boundWs && boundWs.pubkeyHex) {
        wsKeyField = workerBox.sealToWorker(boundWs.pubkeyHex, sessionKey.toString('base64'));
      } else {
        console.log(`ws: у ${String(wsAddr).slice(0, 10)}… нет привязанного ключа — задача уйдёт через poll`);
      }
    } catch (e) {
      console.log(`ws: ключ сессии не запечатан (${e.message}) — задача уйдёт через poll`);
    }
  }

  if (wsAddr && wsKeyField) {
    const claimed = run(
      `UPDATE worker_tasks SET status = 'claimed', claimedAt = ?, workerAddress = ?, intendedWorker = ?,
             dispatchedVia = 'ws'
       WHERE taskId = ? AND status = 'pending'`,
      [now, wsAddr, String(wsAddr).toLowerCase(), taskId],
    );
    if (claimed && Number(claimed.changes) === 1) {
      const sent = wsInbound.sendTask(wsAddr, {
        taskId,
        /* То же тело, что ушло в worker_tasks: промпт и maxTokens вместе.
         * Раньше здесь шифровался голый prompt, и после перехода на объект
         * воркер получил бы по WS старый формат, а по poll — новый. Один
         * транспорт не должен знать больше другого. */
        encryptedPayload: encryptWithKey(taskBody, sessionKey),
        /* Запечатанный ключ + формат, чтобы клиент знал, как читать. */
        sessionKey: wsKeyField,
        keyEncryption: 'box:v1',
        encryption: 'aes-256-gcm',
        model: model || null,
        tier: tier || null,
        createdAt: now,
        expiresAt: now + WORKER_TASK_TTL_MS,
        deadlineMs: WORKER_TASK_TTL_MS,
      });
      if (!sent) {
        /* Сокет закрылся между выбором и отправкой. Возвращаем строку в
         * очередь — иначе задача провисит 'claimed' до TTL и упадёт по
         * таймауту, хотя рабочий воркер есть. */
        /* Задачу никто не получил — привязку снимаем, иначе строка останется
         * нацеленной на сокет, которого уже нет, и poll её не отдаст. */
        /* Подписанная под этого воркера задача не уходит в общий пул:
         * подпись содержит его адрес (2.29.30, пункт 4). */
        if (failSignedBound(taskId, 'SIGNED_WORKER_LOST')) {
          return;
        }
        run(`UPDATE worker_tasks SET status = 'pending', claimedAt = NULL, workerAddress = NULL,
               intendedWorker = NULL, dispatchedVia = NULL
             WHERE taskId = ? AND status = 'claimed'`, [taskId]);
      }
    }
  }

  /* --- P2P-маршрут: после WS, до ожидания результата ---
   *
   * Условие — состояние СТРОКИ, а не признак «WS не сработал»:
   * WS-ветка возвращает задачу в `pending` при закрытом сокете, и
   * именно там P2P ещё может её доставить. Если строка уже `claimed`,
   * второй маршрут не пробуем — это дало бы двойную генерацию.
   *
   * Не await: /inference ждёт результат из БД, а не возврата этой
   * функции. Ожидание здесь задержало бы ответ на генерацию, которую
   * ждёт тот же цикл. */
  if (P2P_TASK_ROUTING) {
    const rowNow = get('SELECT status FROM worker_tasks WHERE taskId = ?', [taskId]);
    if (rowNow && rowNow.status === 'pending') {
      /* `preferAddress` — тот же адрес, что уже записан в `intendedWorker`
       * (или выбран рукой роя). Без него P2P-ветка брала первый канал и
       * молча подменяла адресата. */
      dispatchTaskOverP2p({
        taskId, taskBody, sessionKey, model, tier, excludeSet,
        preferAddress: forceWsAddr || workerAddress,
      })
        .catch((e) => console.log(`p2p: маршрут упал для ${taskId}: ${e.message}`));
    }
  }

  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const row = get('SELECT * FROM worker_tasks WHERE taskId = ?', [taskId]);
      if (!row) return reject(new Error('worker task disappeared'));
      if (row.status === 'done') {
        let usage = null;
        try { usage = row.usageJson ? JSON.parse(row.usageJson) : null; } catch (_e) { usage = null; }
        /* В БД лежит шифротекст ответа (или plaintext от старого воркера).
         * Расшифровываем ключом сессии, пока он ещё в памяти. */
        const key = workerTaskKeys.get(taskId);
        let plain = row.response;
        if (key && typeof row.response === 'string' && row.response.startsWith('enc:v1:')) {
          const dec = decryptWithKey(row.response, key);
          if (dec === null) return reject(new Error('worker response failed to decrypt'));
          plain = dec;
        }
        /* Сразу чистим и текст, и ключ: ответ уже в переменной и уйдёт клиенту,
         * а шаблон стенда повторяет промпт в ответе — хранить его дальше нельзя. */
        run(`UPDATE worker_tasks SET response = NULL WHERE taskId = ?`, [taskId]);
        workerTaskKeys.delete(taskId);
        return resolve({
          taskId,
          response: plain,
          tokensGenerated: row.tokensGenerated,
          usage,
          model: row.model,
          source: row.source,
          /* Причина заглушки от воркера (OLLAMA_NOT_RUNNING и т.п.).
           * null — воркер причину не назвал. */
          error: row.error || null,
          /* Дословный текст причины, когда воркер его прислал. PWA показывает
           * его рядом с переводом кода: код говорит, что делать, текст —
           * что именно случилось на этом ПК. */
          errorDetail: row.errorDetail || null,
          workerAddress: row.workerAddress,
          /* Чем задача фактически ушла воркеру (2.29.27): 'ws' | 'p2p' |
           * 'poll'. null — строка старше учёта или задача ещё не доставлена.
           * Клиенту нужно это поле, чтобы отчёт «работает по WebRTC» или
           * «доставлено каналом» опирался на факт, а не на обещание. */
          dispatchedVia: row.dispatchedVia || null,
          /* Три состояния, как и в БД (2.23.3): true — хеш сошёлся,
           * false — не прислан или не сошёлся, null — задача старше
           * механизма, сверять было нечего. Схлопывать null в false здесь
           * нельзя: /inference передаёт это значение в recordWork, и старые
           * задачи начали бы валить spot-check на пустом месте. */
          promptHashVerified: row.promptHashVerified === null || row.promptHashVerified === undefined
            ? null : Number(row.promptHashVerified) === 1,
          /* P1.1b: вызовы, которые породила САМА модель. Пустой массив —
           * честный ответ «модель ничего не просила», а не отсутствие
           * поля: цикл должен отличать «нет вызовов» от «канал не умеет». */
          toolCalls: parseToolCallsJson(row.toolCallsJson),
        });
      }
      if (row.status === 'failed') return reject(new Error('worker reported failure'));
      /* Задачу снял Private Swarm: победил другой воркер, и эта больше не нужна.
       * Отдельная ветка, а не общий таймаут: истёкшая по TTL и отменённая —
       * разные причины, и вызывающий должен их различать, иначе «swarm отменил»
       * выглядело бы как мёртвый воркер. */
      if (row.status === 'cancelled') return reject(new Error('task cancelled'));
      if (Date.now() > row.expiresAt) {
        run(`UPDATE worker_tasks SET status = 'expired' WHERE taskId = ?`, [taskId]);
        return reject(new Error('worker timeout'));
      }
      if (Date.now() - started > WORKER_TASK_TTL_MS + 5000) {
        return reject(new Error('worker timeout'));
      }
      setTimeout(tick, 100);
    };
    tick();
  });
}

/* Rate limit на /worker/submit: endpoint открыт наружу, его можно заспамить.
 * Не более 10 задач в минуту с одного адреса. */
const submitLog = new Map();
function submitRateLimited(workerAddress) {
  const now = Date.now();
  const windowStart = now - 60000;
  const hits = (submitLog.get(workerAddress) || []).filter(t => t > windowStart);
  if (hits.length >= 10) {
    submitLog.set(workerAddress, hits);
    return true;
  }
  hits.push(now);
  submitLog.set(workerAddress, hits);
  return false;
}

/* Воркер забирает одну задачу. Пусто = задач нет, это не ошибка. */

/* --- Публикация списка пиров для моста ---
 *
 * Мост пускает к задачам только тех, кто подписал `hello` ключом из
 * `ws_worker_auth`. Базы у моста нет и не должно появиться, поэтому связка
 * «адрес → ключ» выгружается в файл, который мост перечитывает на каждый
 * новый поток.
 *
 * Файл пишется ЦЕЛИКОМ через временный + rename. Мост читает его в момент
 * рукопожатия; дописывание на месте дало бы окно, в котором он видит
 * половину JSON и отвечает `ALLOWLIST_BAD_JSON` живому воркеру. rename в
 * пределах одной ФС атомарен, поэтому читатель видит либо старую версию,
 * либо новую, но не обрывок.
 *
 * Ошибку записи не пробрасываем в маршрут: привязка ключа уже состоялась и
 * записана в базу. Упавший диск — причина не пустить воркера в P2P, но не
 * причина отменить саму привязку и вернуть ему 500.
 */
const P2P_ALLOWLIST_PATH = process.env.P2P_ALLOWLIST
  || path.join(__dirname, 'p2p-node', 'data', 'authorized-peers.json');

function publishPeerAllowlist() {
  try {
    const rows = all(
      `SELECT workerAddress, pubkeyHex FROM ws_worker_auth
        WHERE pubkeyHex IS NOT NULL AND LENGTH(pubkeyHex) = 64`
    );
    const peers = {};
    for (const r of rows) {
      const addr = String(r.workerAddress || '').toLowerCase();
      const key = String(r.pubkeyHex || '').toLowerCase();
      /* Фильтр, а не доверие: строка с мусором в базе превратилась бы в
       * пира, которого мост никогда не пустит, и это выглядело бы как
       * сломанная подпись у живого воркера. */
      if (!/^0x[0-9a-f]{40}$/.test(addr) || !/^[0-9a-f]{64}$/.test(key)) continue;
      peers[addr] = key;
    }

    fs.mkdirSync(path.dirname(P2P_ALLOWLIST_PATH), { recursive: true, mode: 0o700 });
    const tmp = `${P2P_ALLOWLIST_PATH}.tmp-${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ updatedAt: new Date().toISOString(), peers }, null, 2),
      { mode: 0o600 }
    );
    fs.renameSync(tmp, P2P_ALLOWLIST_PATH);
    return Object.keys(peers).length;
  } catch (e) {
    console.log(`🌐 allowlist: запись не удалась (${P2P_ALLOWLIST_PATH}) — ${e.message}`);
    return null;
  }
}

/* --- Подпись опроса ---
 *
 * Одной привязки задачи к адресу НЕДОСТАТОЧНО: адрес узла виден в /nodes, и
 * злоумышленник просто называет себя им. Проверено на копии БД уже после
 * введения intendedWorker — подмена адреса забрала задачу и расшифровала
 * промпт. Адрес нельзя считать личностью, пока он ничем не подтверждён.
 *
 * Подтверждение — тот же Ed25519-ключ, что воркер уже предъявляет в WS-
 * рукопожатии (ws_worker_auth, TOFU). Если ключ к адресу привязан, опрос без
 * подписи отвергается: иначе «закрытие» сводится к переименованию атаки.
 *
 * Если ключа нет — опрос пропускается. Это осознанный компромисс, а не
 * недосмотр: привязывать ключ из poll значило бы дать злоумышленнику
 * возможность занять чужой адрес ПЕРВЫМ и навсегда выпереть владельца
 * (ADDRESS_KEY_MISMATCH — отказ, а не перезапись). Остаточная дыра честно
 * названа в отчёте: воркер, который никогда не подключается по WS, остаётся
 * без подтверждения враждебного к нему опроса. */
const POLL_AUTH_PREFIX = 'TARNET_WORKER_POLL';
const POLL_AUTH_SKEW_MS = Number(process.env.POLL_AUTH_SKEW_MS || 300000);

function pollBoundKey(workerAddress) {
  if (!workerAddress) return null;
  return get(
    'SELECT pubkeyHex FROM ws_worker_auth WHERE LOWER(workerAddress) = LOWER(?) LIMIT 1',
    [String(workerAddress)],
  );
}

/* Привязка ключа к адресу БЕЗ WebSocket.
 *
 * Зачем. После `403 HANDSHAKE_REQUIRED` воркер, у которого WS не поднимается
 * (старый Node, firewall, прокси), не смог бы получить работу вообще. Но и
 * разрешать привязку «по заявленному адресу» нельзя: это ровно та дыра, из-за
 * которой адрес вида `0xd11f08…` можно занять чужим ключом, а вместе с ним
 * получить очередь настоящего узла.
 *
 * Поэтому адрес здесь НЕ принимается от клиента — он ВЫВОДИТСЯ из публичного
 * ключа (`address = 0x + sha256(SPKI)[0:20]`). Ключ и адрес связаны
 * криптографически: предъявить один и назвать другой невозможно. Подпись
 * проверяет владение секретом, TOFU фиксирует первый ключ навсегда.
 *
 * `claimedAddress` в теле игнорируется намеренно. Если он не совпадает с
 * выведенным — это попытка занять чужой адрес, и такой запрос отвергается с
 * кодом 409, а не «молча привязывается к выведенному»: клиент должен узнать,
 * что его модель идентичности расходится с серверной. */
app.post('/worker/handshake', (req, res) => {
  const body = req.body || {};
  const pubkeyHex = typeof body.pubkey === 'string' ? body.pubkey.trim() : '';
  const signature = typeof body.signature === 'string' ? body.signature : '';
  const timestamp = Number(body.timestamp);

  if (!/^[0-9a-fA-F]{64}$/.test(pubkeyHex)) {
    return res.status(400).json({ error: 'BAD_PUBKEY', note: 'нужен 64 hex-символа — сырой Ed25519-ключ' });
  }
  if (!signature.length) {
    return res.status(400).json({ error: 'SIGNATURE_REQUIRED', auth_payload_template: `${POLL_AUTH_PREFIX}:<address>:<timestampMs>` });
  }
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > POLL_AUTH_SKEW_MS) {
    return res.status(401).json({ error: 'TIMESTAMP_OUT_OF_WINDOW', got: timestamp, server: Date.now(), skew_ms: POLL_AUTH_SKEW_MS });
  }

  /* Адрес берётся ИЗ ЗАЯВКИ и привязывается к ключу по TOFU — ровно так же,
   * как это делает WS-рукопожатие (`ws-inbound.js`).
   *
   * Почему не "вывести адрес из ключа", хотя это строже. Замерено на проде:
   * у живого воркера адрес `0xe56c…`, а из его же ключа выводится `0xb31f…` —
   * потому что демо-воркер исторически брал адрес случайными байтами. Строгий
   * вывод означал бы, что единственный работающий узел не может привязаться,
   * а его накопленная история начислений пропадает.
   *
   * Что при этом не теряется: заявить ЧУЖОЙ адрес по-прежнему нельзя, если к
   * нему уже привязан ключ (ниже — ADDRESS_KEY_MISMATCH). Захват свободного
   * адреса не даёт доступа к работе: задача выдаётся только по intendedWorker,
   * а адрес, который никто не использовал, задач не имеет. */
  const claimed = typeof body.claimedAddress === 'string' ? body.claimedAddress.trim().toLowerCase() : '';
  let address;
  if (claimed) {
    if (!/^0x[0-9a-f]{40}$/.test(claimed)) {
      return res.status(400).json({ error: 'BAD_ADDRESS', note: 'claimedAddress: 0x + 40 hex' });
    }
    address = claimed;
  } else {
    /* Заявки нет — тогда выводим из ключа. Клиент, который хочет
     * криптографическую привязку адреса, получает её, просто не присылая
     * claimedAddress. */
    try {
      address = tarIdentity.addressFromRawPubkey(Buffer.from(pubkeyHex, 'hex'));
    } catch (_e) {
      return res.status(400).json({ error: 'BAD_PUBKEY' });
    }
  }

  const payload = `${POLL_AUTH_PREFIX}:${address}:${timestamp}`;
  let ok = false;
  try {
    ok = tarIdentity.verifyWithPubkey(pubkeyHex, payload, signature);
  } catch (_e) {
    ok = false;
  }
  if (!ok) {
    return res.status(401).json({ error: 'BAD_SIGNATURE', auth_payload_template: `${POLL_AUTH_PREFIX}:<address>:<timestampMs>` });
  }

  const bound = pollBoundKey(address);
  if (bound && String(bound.pubkeyHex).toLowerCase() !== pubkeyHex.toLowerCase()) {
    return res.status(409).json({
      error: 'ADDRESS_KEY_MISMATCH',
      note: 'К адресу уже привязан другой ключ. Восстановление — отдельная процедура у оператора.',
    });
  }
  run(`INSERT INTO ws_worker_auth (workerAddress, pubkeyHex, firstSeenAt, lastSeenAt)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workerAddress) DO UPDATE SET lastSeenAt = excluded.lastSeenAt`,
    [address, pubkeyHex.toLowerCase(), Date.now(), Date.now()]);

  /* Публикуем ДО ответа: воркер сразу после 200 идёт открывать поток задач,
   * и если файл ещё старый, мост закроет соединение как неавторизованное.
   * Со стороны воркера это выглядело бы как «привязка прошла, а доступа
   * нет» — самая неприятная форма поломки, потому что обе стороны правы. */
  publishPeerAllowlist();

  res.json({ ok: true, address, boundAt: Date.now() });
});

app.get('/worker/poll', (req, res) => {
  const workerAddress = typeof req.query.workerAddress === 'string' ? req.query.workerAddress : null;
  const model = typeof req.query.model === 'string' ? req.query.model : null;
  const now = Date.now();

  /* Проверка подписи до выдачи задачи и до записи присутствия: неподписанный
   * опрос не должен ни получать работу, ни делать воркера «живым» — иначе
   * чужой человек бесплатно подтверждает существование узла и получает
   * право на его очередь. */
  const boundKey = pollBoundKey(workerAddress);
  /* Нет привязанного ключа — работа не выдаётся ВООБЩЕ.
   *
   * Раньше здесь стояло `if (boundKey)`, то есть отсутствие ключа означало
   * «проверять нечего, проходи». Замерено на проде: свежий адрес без
   * WS-истории получал `HTTP 200` и, если бы в очереди была задача, забрал бы
   * её вместе с `sessionKey`. Привязка ключа — не усиление подписи, а условие
   * допуска: без неё подписывать нечем, и проверять не у чего.
   *
   * 403, а не 401: 401 значит «не указан/не принят секрет», а здесь секрета
   * ещё не существует — воркер не проходил handshake. Разные коды нужны,
   * чтобы клиент не пытался чинить подпись там, где нужно сначала привязать
   * ключ (`POST /worker/handshake` или WS-сессия). */
  if (!boundKey) {
    return res.status(403).json({
      error: 'HANDSHAKE_REQUIRED',
      note: 'Ключ не привязан к адресу. Пройдите WS-handshake или POST /worker/handshake.',
      handshake: 'POST /worker/handshake { pubkey, timestamp, signature: sign("TARNET_WORKER_POLL:<address>:<timestampMs>"), claimedAddress? }',
      /* Подсказка отражает ДВЕ допустимые модели: адрес можно заявить
       * (claimedAddress, как в WS) или не заявлять вовсе — тогда он будет
       * выведен из ключа. Раньше здесь был только второй вариант, и воркер
       * со случайным адресом читал его как единственный и не мог привязаться. */
      address_rule: 'claimedAddress — привязка к заявленному адресу (TOFU, как в WS); без него адрес выводится из ключа',
    });
  }
  if (boundKey) {
    const ts = Number(req.query.ts);
    const sig = typeof req.query.sig === 'string' ? req.query.sig : '';
    if (!Number.isFinite(ts) || !sig) {
      return res.status(401).json({
        error: 'SIGNATURE_REQUIRED',
        note: 'К этому адресу привязан ключ: опрос без ts и sig не принимается',
        auth_payload_template: `${POLL_AUTH_PREFIX}:<workerAddress>:<timestampMs>`,
        skew_ms: POLL_AUTH_SKEW_MS,
      });
    }
    /* Окно шире, чем у WS: опрос идёт раз в секунду, но часы домашнего ПК
     * плывут, а повторы здесь не опаснее, чем в рукопожатии. */
    if (Math.abs(now - ts) > POLL_AUTH_SKEW_MS) {
      return res.status(401).json({
        error: 'TIMESTAMP_OUT_OF_WINDOW',
        got: ts, server: now, skew_ms: POLL_AUTH_SKEW_MS,
      });
    }
    const payload = `${POLL_AUTH_PREFIX}:${workerAddress}:${ts}`;
    let ok = false;
    try {
      ok = tarIdentity.verifyWithPubkey(boundKey.pubkeyHex, payload, sig);
    } catch (_e) {
      ok = false;
    }
    if (!ok) {
      return res.status(401).json({
        error: 'BAD_SIGNATURE',
        note: 'Подпись не соответствует ключу, привязанному к этому адресу',
        auth_payload_template: `${POLL_AUTH_PREFIX}:<workerAddress>:<timestampMs>`,
      });
    }
  }

  /* Список моделей из пульса. Разбираем аккуратно: строка пришла из query,
   * и битый JSON не должен ронять опрос — воркер тогда просто не отдал бы
   * задачу из-за чужих данных в адресной строке.
   *
   * Отсутствие параметра и пустой массив — РАЗНОЕ (см. ensureColumn выше):
   * отсутствие — NULL (старый воркер), `[]` — воркер сказал «ничего нет». */
  let installedModels; // undefined = не присылали
  if (typeof req.query.installedModels === 'string') {
    try {
      const parsed = JSON.parse(req.query.installedModels);
      if (Array.isArray(parsed)) {
        /* Только строки, только непустые, только разумной длины: поле идёт
         * в ответ PWA, и мусор в нём — это мусор в селекте моделей. */
        installedModels = parsed
          .filter(m => typeof m === 'string' && m.length && m.length <= 200)
          .slice(0, 64);
      }
    } catch (_e) { installedModels = undefined; }
  }
  const ollamaOnline = req.query.ollamaOnline === '1' ? 1
    : req.query.ollamaOnline === '0' ? 0
    : undefined;
  /* Облачный бэкенд. Пустая строка — ЗНАНИЕ «облака нет», отсутствие
   * параметра — «не сообщал». Смешать их значило бы выдать старого воркера
   * за проверенного. */
  const cloudBackend = typeof req.query.cloudBackend === 'string'
    ? req.query.cloudBackend.slice(0, 32)
    : undefined;

  /* Пульс присутствия. Пишется на КАЖДЫЙ опрос, даже если задач нет —
   * иначе /inference никогда не узнает, что воркер жив, и режим worker
   * не включится. Без адреса пульс не пишется: анонимный опрос не делает
   * воркера участником сети. */
  if (workerAddress) {
    run(
      `INSERT INTO worker_presence (workerAddress, model, lastSeenAt, polls, installed_models, ollama_online, cloud_backend)
       VALUES (?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(workerAddress) DO UPDATE SET
         lastSeenAt = excluded.lastSeenAt,
         model = COALESCE(excluded.model, worker_presence.model),
         polls = worker_presence.polls + 1,
         /* COALESCE, а не прямое присваивание: опрос без параметров не должен
          * СТИРАТЬ ранее присланный список. Иначе старый воркер, опрашивающий
          * раз в секунду, обнулял бы данные, полученные от нового. */
         installed_models = COALESCE(excluded.installed_models, worker_presence.installed_models),
         ollama_online = COALESCE(excluded.ollama_online, worker_presence.ollama_online),
         cloud_backend = COALESCE(excluded.cloud_backend, worker_presence.cloud_backend)`,
      [workerAddress, model, now,
        installedModels === undefined ? null : JSON.stringify(installedModels),
        ollamaOnline === undefined ? null : ollamaOnline,
        cloudBackend === undefined ? null : cloudBackend],
    );
  }

  /* Пульс без выдачи задачи. Нужен воркеру, пока он считает: иначе присутствие
   * истекает за WORKER_ACTIVE_WINDOW_MS прямо во время генерации, и /inference
   * принимает работающий воркер за отсутствующий. Задачу не забирает, поэтому
   * пульс не может «украсть» работу у другого опроса. */
  if (String(req.query.heartbeat || '') === '1') {
    /* Тот же пульс продлевает и WS-сокет, если он есть.
     *
     * Одного ping/pong протокола оказалось мало: на живом ПК сокет разорвали
     * через 44 с молчания, пока модель считала задачу. Воркер шлёт этот пульс
     * каждые 7 с из того же процесса, поэтому он доказывает жизнь ровно в тот
     * момент, когда ping/pong молчит. */
    if (workerAddress) wsInbound.touchAddress(workerAddress);
    return res.json({
      ok: true,
      heartbeat: true,
      present: Boolean(workerAddress),
      active_window_ms: WORKER_ACTIVE_WINDOW_MS,
    });
  }

  /* Задача отдаётся только тому, кому назначена.
   *
   * Раньше здесь стоял `LIMIT 1` без единого условия на адрес: задачу брал
   * первый спросивший, и вместе с ней получал sessionKey. Проверено на копии
   * БД — чужой адрес забрал задачу и расшифровал промпт, честный воркер
   * остался с пустой очередью. Привязка по адресу закрывает именно это.
   *
   * NULL в intendedWorker — осиротевшая задача (воркер потерян) или строка до
   * миграции: её может взять любой, иначе она истечёт при живых узлах. */
  const task = get(
    `SELECT taskId, encryptedPayload, model, tier, createdAt, expiresAt
     FROM worker_tasks
     WHERE status = 'pending' AND expiresAt > ?
       AND (intendedWorker IS NULL OR intendedWorker = LOWER(?))
     ORDER BY createdAt ASC LIMIT 1`,
    [now, String(workerAddress || '')],
  );
  if (!task) {
    return res.json({
      task: null,
      note: 'Очередь пуста. Опросите снова.',
      present: Boolean(workerAddress),
    });
  }

  /* Ключ живёт в памяти. После рестарта процесса его нет — выдать задачу,
   * которую некому расшифровать, значило бы отдать воркеру мусор и держать
   * /inference в ожидании до таймаута. Такая задача истекает сразу. */
  const sessionKey = workerTaskKeys.get(task.taskId);
  if (!sessionKey) {
    run(`UPDATE worker_tasks SET status = 'expired' WHERE taskId = ?`, [task.taskId]);
    return res.json({
      task: null,
      note: 'Задача истекла: ключ сессии потерян при перезапуске сервера.',
      present: Boolean(workerAddress),
    });
  }

  /* Промпт уходит шифротекстом: канал может быть TLS, но задача обязана быть
   * нечитаемой и в логах прокси, и в памяти посредника.
   *
   * КЛЮЧ СЕССИИ ЗАПЕЧАТАН НА КЛЮЧ ВОРКЕРА (`box:v1:...`). Раньше он ехал
   * рядом с шифротекстом открытым: один перехваченный ответ давал и замок, и
   * ключ. Привязка ключа к адресу обязательна выше (иначе 403), поэтому
   * публичный ключ здесь всегда есть.
   *
   * ЗАПЕЧАТКА ИДЁТ ДО `claimed`, А НЕ ПОСЛЕ. Раньше строка помечалась
   * занятой, и только потом ключ пытались запечатать; при отказе печати
   * оставалось два плохих выбора — отдать ключ открытым или оставить задачу
   * в 'claimed' до самого TTL, хотя воркер её не получил. Теперь порядок
   * обратный: сначала доказательство, что ключ можно спрятать, потом claim.
   *
   * FAIL-CLOSED. Прежний fallback отдавал плain base64 с `keyEncryption:
   * 'none'` — то есть в аварийной ветке открытым ключом уходило ровно то,
   * что шифрование должно защищать, и срабатывала эта ветка именно при
   * поломке. Задача теперь НЕ выдаётся (500 `KEY_ENCRYPTION_FAILED`) и
   * остаётся 'pending': следующий полл попробует снова, а нечитаемого
   * ключа не увидит никто. */
  let keyField = null;
  try {
    const bound = pollBoundKey(workerAddress);
    if (!bound || !bound.pubkeyHex) {
      return res.status(500).json({
        error: 'KEY_ENCRYPTION_FAILED',
        detail: 'нет привязанного ключа воркера: ключ сессии не на что запечатать',
        retry: true,
      });
    }
    keyField = workerBox.sealToWorker(bound.pubkeyHex, sessionKey.toString('base64'));
    if (!keyField) throw new Error('sealToWorker вернул пусто');
  } catch (e) {
    /* Никакого «отдам как есть»: это и было дырой. */
    console.log(`poll: ключ сессии не запечатан (${e.message}) — задача остаётся pending`);
    return res.status(500).json({
      error: 'KEY_ENCRYPTION_FAILED',
      detail: `ключ сессии не запечатан: ${e.message}`,
      retry: true,
    });
  }

  const claimed = run(`UPDATE worker_tasks SET status = 'claimed', claimedAt = ?, workerAddress = ?,
         dispatchedVia = 'poll'
       WHERE taskId = ? AND status = 'pending'`,
    [now, workerAddress, task.taskId]);
  if (!claimed || Number(claimed.changes) !== 1) {
    /* Между SELECT и UPDATE задачу забрал другой полл (или отменил swarm).
     * Ответ «выдаю» был бы ложью: ключ уже запечатан, но строка не наша. */
    return res.json({
      task: null,
      note: 'Задача ушла другому запросу. Опросите снова.',
    });
  }

  res.json({
    task: {
      taskId: task.taskId,
      encryptedPayload: task.encryptedPayload,
      sessionKey: keyField,
      keyEncryption: 'box:v1',
      encryption: 'aes-256-gcm',
      model: task.model,
      tier: task.tier,
      deadlineMs: Math.max(0, task.expiresAt - now),
    },
  });
});

/* Разбор результата воркера — ОДНА функция на два транспорта.
 *
 * Здесь был соблазн оставить WS-путь отдельным: он «свой», кадр уже прошёл
 * handshake, зачем перепроверять. Ровно так один транспорт становится мягче
 * другого, и подписавшийся воркер получает право прислать задачу без модели
 * или после истечения TTL. Проверки обязаны быть одинаковыми, поэтому
 * HTTP-эндпоинт ниже стал тонкой обёрткой, а вся логика — здесь.
 *
 * Возвращает { status, body } — HTTP-код и тело для /worker/submit; WS-путь
 * игнорирует status и просто отвечает кадром ACK/ERROR. */
function ingestWorkerResult(body) {
  const taskId = typeof body.taskId === 'string' ? body.taskId : null;
  const workerAddress = typeof body.workerAddress === 'string' ? body.workerAddress : null;
  const plainResponse = typeof body.response === 'string' ? body.response : null;
  const encryptedResponse = typeof body.encryptedResponse === 'string' ? body.encryptedResponse : null;

  if (!taskId) return { status: 400, body: { error: 'taskId is required' } };
  if (!workerAddress) return { status: 400, body: { error: 'workerAddress is required' } };
  if (!plainResponse && !encryptedResponse) {
    return { status: 400, body: { error: 'response is required' } };
  }
  if (submitRateLimited(workerAddress)) {
    return { status: 429, body: { error: 'Too many submissions — limit is 10 per minute' } };
  }

  const row = get('SELECT * FROM worker_tasks WHERE taskId = ?', [taskId]);
  if (!row) return { status: 404, body: { error: 'Unknown taskId' } };
  if (row.status === 'done') return { status: 409, body: { error: 'Task already submitted', taskId } };
  /* Прислать результат вправе только тот, кому задача ВЫДАНА.
   *
   * Выдача уже ограничена `intendedWorker` (см. /worker/poll), но приём не
   * проверял ничего: зная taskId, результат мог отправить любой адрес, в том
   * числе по НЕвыданной задаче в статусе 'pending'. Задача выдаётся ровно
   * одному воркеру, и `workerAddress` записывается в строку в момент
   * 'claimed' — это и есть доказательство, что результат принадлежит ему.
   *
   * Сверяем с `workerAddress`, а не с `intendedWorker`: после requeue
   * `intendedWorker` сброшен в NULL, а статус вернулся в 'pending', и такая
   * задача ещё никому не выдана — принимать по ней результат не от кого.
   *
   * Оба случая — 409, а не 403: адрес не «не тот ключ», а задача не в том
   * состоянии, в котором её можно закрыть. */
  if (row.status !== 'claimed') {
    return { status: 409, body: { error: 'Task is not claimed', taskId, status: row.status } };
  }
  if (!row.workerAddress || String(row.workerAddress).toLowerCase() !== workerAddress.toLowerCase()) {
    return { status: 409, body: { error: 'Task was issued to another worker', taskId } };
  }
  if (Date.now() > row.expiresAt) {
    run(`UPDATE worker_tasks SET status = 'expired' WHERE taskId = ?`, [taskId]);
    return { status: 410, body: { error: 'Task expired', taskId } };
  }
  /* Воркер обязан объявить модель: иначе в /health нечего показать, а в
   * отчёте нечем объяснить, откуда взялся ответ. */
  if (typeof body.model !== 'string' || !body.model.length) {
    return { status: 400, body: { error: 'model is required — worker must declare the model it ran' } };
  }

  /* ===== Целостность промпта (2.23.3) =====
   *
   * Воркер обязан вернуть `promptHash` — sha256 текста, на котором он
   * реально считал. Сервер сверит с тем, что записал при выдаче задачи.
   *
   * ПОЧЕМУ ЭТО НЕ ЛОМАЕТ СТАРЫЕ ВОРКЕРЫ. Отсутствие поля НЕ отклоняет
   * результат: текст ответа уже посчитан и оплачен трудом, а 400 заставило
   * бы пересчитывать работу, которая физически сделана. Вместо отказа —
   * флаг `promptHashVerified = 0` и запись в ответе: клиент видит, что по
   * этой задаче целостность не подтверждена.
   *
   * ПОЧЕМУ `null`, А НЕ `0`, КОГДА ЗАДАЧА СТАРАЯ. У строки, созданной до
   * 2.23.3, нет `promptHash` вовсе — сверять нечего, и называть это
   * провалом значило бы наказывать за то, чего сервер не спрашивал.
   *
   * ЧЕГО ЭТА ПРОВЕРКА НЕ ДЕЛАЕТ: не доказывает, что модель работала, и не
   * мешает воркеру соврать про хеш (подпись результата его не покрывает).
   * Полноценная верификация — Фаза 3. */
  const declaredPromptHash = typeof body.promptHash === 'string' ? body.promptHash.trim().toLowerCase() : null;
  let promptHashVerified = null;
  if (typeof row.promptHash === 'string' && row.promptHash.length) {
    promptHashVerified = declaredPromptHash !== null && declaredPromptHash === String(row.promptHash).toLowerCase();
  }

  /* Расшифровка ответа. Если воркер прислал шифротекст — он обязан сойтись:
   * битый authTag означает, что ответ подменён или собран не той сессией,
   * и такой результат нельзя засчитывать как работу. */
  let storedResponse = plainResponse;
  if (encryptedResponse) {
    const key = workerTaskKeys.get(taskId);
    if (!key) {
      return { status: 409, body: { error: 'Session key expired — task must be requeued', taskId } };
    }
    const decrypted = decryptWithKey(encryptedResponse, key);
    if (!decrypted || !decrypted.length) {
      return { status: 400, body: { error: 'encryptedResponse failed to decrypt', taskId } };
    }
    /* В БД кладём ШИФРОТЕКСТ, а не расшифрованный текст: иначе промпт
     * вернулся бы на диск открытым через ответ. Расшифрует его читатель
     * (enqueueWorkerTask), у которого ключ ещё в памяти. */
    storedResponse = encryptedResponse;
  }

  /* ===== Потолок токенов (2.19.2, аудит Manus P1) =====
   *
   * ДО этой правки число токенов сервер брал с потолка воркера: `usage`
   * приходил в теле ответа, и `Math.max(1, ...)` принимал любое значение.
   * От этого числа напрямую считается награда (`recordWork`), поэтому воркер
   * мог заявить 10^9 токенов на задачу, которую сервер ограничил 512. Подпись
   * результата это не ловит: подпись подтверждает, что число объявил именно
   * этот воркер, а не что число правдоподобно.
   *
   * Теперь сверху лежит потолок, который сервер САМ назвал в задаче
   * (`worker_tasks.maxTokens`, едет и в зашифрованном теле, и в строке).
   * Превышение НЕ отклоняется целиком: текст ответа уже посчитан, ссылаться
   * на него клиент вправе, а 400 заставил бы воркер пересчитывать работу,
   * которая физически сделана. Награда обрезается до потолка — платим за
   * то, что заказали, а не за то, что воркер решил себе выписать.
   *
   * NULL в колонке — задача из очереди, созданная до деплоя. Для неё
   * потолком становится глобальный `MAX_TOKENS_PER_TASK`: он и так выше
   * любого значения, которое /inference пропускает, так что старые задачи
   * не получают ни послабления, ни отказа. */
  const tokenCap = Math.max(1, Math.trunc(Number(row.maxTokens) > 0
    ? Number(row.maxTokens) : CONFIG.MAX_TOKENS_PER_TASK));
  const declaredTokens = Math.max(1,
    Math.floor(Number(body.usage?.completion_tokens || body.tokensGenerated) || 0));
  const tokens = Math.min(declaredTokens, tokenCap);
  /* Флаг уходит и в ответ, и в лог: без него расхождение «заявлено / оплачено»
   * видно только тем, кто вручную сравнил usage с maxTokens задачи. */
  const tokensClamped = declaredTokens > tokenCap;
  /* Источник объявляет воркер. Необязателен: старая версия worker.js его не
   * присылает, и такой ответ считается настоящим — иначе уже работающие
   * воркеры разом попали бы в model_unavailable. */
  const declaredSource = typeof body.source === 'string' && body.source.length ? body.source : null;
  /* Код ошибки от воркера. Необязателен: старые воркеры его не шлют.
   * Сохраняем как есть — перевод в человеческий текст делает PWA, чтобы
   * формулировки жили в одном месте и менялись без передеплоя воркера. */
  const declaredError = typeof body.error === 'string' && body.error.length ? body.error : null;
  /* Дословная причина от воркера. Отдельным полем, а не склейкой с кодом:
   * PWA переводит код по своему словарю, и суффикс в строке сломал бы
   * совпадение — человек увидел бы сырое «OLLAMA_HTTP_ERROR: ...» вместо
   * инструкции. */
  const declaredErrorDetail = typeof body.errorDetail === 'string' && body.errorDetail.length
    ? body.errorDetail.slice(0, 200) : null;
  /* P1.1b: вызовы инструментов, которые прислал воркер.
   *
   * ПОЧЕМУ ПРИНИМАЕМ, А НЕ ПРОВЕРЯЕМ ЗДЕСЬ. Проверка политики и исполнение
   * живут в цикле агента, где есть каталог, allowlist и счётчик вызовов.
   * Здесь только сохранение: приём результата не должен знать про политику,
   * иначе одна и та же проверка заведётся в двух местах и разойдётся.
   *
   * `normalizeToolCalls` терпит три формы (Ollama / OpenAI / своя), но
   * сохраняет только имя и аргументы: id и индексы от провайдера нам не
   * нужны, а в БД они — мусор, который потом никто не прочтёт.
   *
   * Пустой массив — валидное значение: «канал был, вызовов не было».
   * Отсутствие поля — null: старый воркер, который про tools не знает. */
  const declaredToolCalls = Array.isArray(body.toolCalls)
    ? agentRuntime.normalizeToolCalls(body.toolCalls).map(c => ({ toolId: c.toolId, args: c.args ?? null, ...(c.parseError ? { parseError: c.parseError } : {}) }))
    : null;
  /* encryptedPayload стирается сразу по получении результата: задача
   * завершена, хранить шифротекст больше не для чего. */
  run(
    `UPDATE worker_tasks SET status = 'done', response = ?, tokensGenerated = ?,
       usageJson = ?, model = ?, source = ?, error = ?, errorDetail = ?, finishedAt = ?, encryptedPayload = NULL,
       promptHashVerified = ?, toolCallsJson = ?
     WHERE taskId = ?`,
    [storedResponse, tokens, JSON.stringify(body.usage || null), body.model, declaredSource,
      declaredError, declaredErrorDetail, Date.now(),
      promptHashVerified === null ? null : (promptHashVerified ? 1 : 0),
      declaredToolCalls === null ? null : JSON.stringify(declaredToolCalls),
      taskId],
  );
  /* Ключ НЕ удаляем здесь: его ещё нужен читателю, чтобы расшифровать ответ
   * при выдаче клиенту. Удаление — в enqueueWorkerTask после расшифровки. */

  return {
    status: 200,
    body: {
      taskId, accepted: true, tokensGenerated: tokens, workerAddress,
      /* Отдельное поле, а не только внутри `quality` у чека: воркер и
       * клиент должны видеть результат сверки сразу, не дожидаясь
       * расчёта вознаграждения. */
      promptHashVerified,
      /* Потолок и факт заявки — рядом с оплаченным числом. Клиент видит,
       * что воркер превысил лимит, и что платёж считался не по его цифре. */
      ...(tokensClamped ? {
        tokens_clamped: true,
        tokens_declared: declaredTokens,
        maxTokens: tokenCap,
        note: 'Воркер заявил больше токенов, чем разрешено задачей: награда урезана до maxTokens.',
      } : {}),
    },
  };
}

/* Воркер присылает результат. Токены считаются по его usage, а не по вере
 * на слово: tokensGenerated обязателен и должен быть положительным.
 *
 * ===== Подпись результата (2.19.0) =====
 * ЧТО БЫЛО. Приём сверял только совпадение `workerAddress` из тела с тем,
 * кому выдана задача. Это защищало от чужого адреса, но не от подделки
 * запроса: тот, кто ЗНАЛ taskId, мог прислать свой текст от имени воркера.
 * А по этому тексту клиент читает ответ и считается работа.
 *
 * ПОЧЕМУ В ПОДПИСЬ ВХОДЯТ ТОКЕНЫ И ХЕШ, А НЕ ТОЛЬКО taskId. Токены — это
 * ровно то, из чего считается награда. Подпись над одним taskId подтверждала
 * бы «этот воркер отвечал», но не мешала бы вставить любое число токенов.
 * Хеш ответа приковывает к подписи содержимое, так что заменить текст после
 * подписи нельзя даже на один символ.
 *
 * ПОЧЕМУ ПОДПИСЬ НЕ ТРЕБУЕТСЯ НА WS-ПУТИ. Сокет уже аутентифицирован на
 * рукопожатии той же Ed25519-подписью, и кадр идёт внутри этого канала.
 * Требовать вторую подпись там значило бы просить доказательство дважды ради
 * симметрии, а не ради защиты. Проверка стоит в HTTP-обёртке — там, где
 * канал ничем не подтверждён. */
const SUBMIT_SIG_PREFIX = 'TARNET_WORKER_SUBMIT';

/* Токены считаются ЗДЕСЬ, и HTTP-обёртка и сохранение берут одно и то же
 * число. Если бы каждая сторона считала по своему, подпись сходилась бы на
 * тексте и расходилась на оплате — худший вид расхождения. */
function submitTokensOf(body) {
  return Math.max(1, Math.floor(Number(body?.usage?.completion_tokens || body?.tokensGenerated) || 0));
}

function submitResponseHashOf(body) {
  const text = typeof body?.response === 'string' ? body.response
    : (typeof body?.encryptedResponse === 'string' ? body.encryptedResponse : '');
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function verifySubmitSignature(body) {
  const workerAddress = typeof body?.workerAddress === 'string' ? body.workerAddress : null;
  const taskId = typeof body?.taskId === 'string' ? body.taskId : null;
  if (!workerAddress || !taskId) return { ok: true }; /* пусть 400 скажет ingest */

  const sig = body.submitSignature ?? body.signature;
  const ts = Number(body.signedAt ?? body.timestamp);
  const tokens = submitTokensOf(body);
  const responseHash = submitResponseHashOf(body);
  const payload = [SUBMIT_SIG_PREFIX, workerAddress.toLowerCase(), taskId, tokens, responseHash].join(':');

  if (!sig || !Number.isFinite(ts)) {
    return {
      ok: false, status: 403,
      body: {
        error: 'SIGNATURE_REQUIRED',
        detail: 'нужны submitSignature и signedAt: результат должен быть подписан ключом воркера',
        payload_template: `${SUBMIT_SIG_PREFIX}:<workerAddress>:<taskId>:<tokens>:<sha256(response)>`,
      },
    };
  }
  if (Math.abs(Date.now() - ts) > POLL_AUTH_SKEW_MS) {
    return {
      ok: false, status: 403,
      body: { error: 'TIMESTAMP_OUT_OF_WINDOW', got: ts, server: Date.now(), skew_ms: POLL_AUTH_SKEW_MS },
    };
  }

  const wk = pollBoundKey(workerAddress);
  if (!wk || !wk.pubkeyHex) {
    return {
      ok: false, status: 403,
      body: {
        error: 'DEVICE_KEY_UNKNOWN',
        detail: 'у адреса нет привязанного ключа: сначала POST /worker/handshake или WS-handshake',
      },
    };
  }
  const pem = tarIdentity.rawPubToPem(Buffer.from(String(wk.pubkeyHex), 'hex'));
  if (!verifyPayload(payload, String(sig), pem)) {
    return {
      ok: false, status: 403,
      body: {
        error: 'SIGNATURE_INVALID',
        detail: 'подпись не сходится с ключом воркера',
        /* Строка в ответе: иначе расхождение в порядке полей или в подсчёте
         * токенов ищется угадыванием. */
        signed_payload: payload,
      },
    };
  }
  return { ok: true };
}

app.post('/worker/submit', (req, res) => {
  const body = req.body || {};
  const gate = verifySubmitSignature(body);
  if (!gate.ok) return res.status(gate.status).json(gate.body);
  const { status, body: out } = ingestWorkerResult(body);
  res.status(status).json(out);
});

/* Состояние очереди для наблюдаемости. */
app.get('/worker/status', async (_req, res) => {
  const cutoff = Date.now() - WORKER_ACTIVE_WINDOW_MS;
  const pending = get(`SELECT COUNT(*) AS c FROM worker_tasks WHERE status = 'pending'`).c;
  const snapshots = activeWorkerSnapshots(cutoff);
  /* Режим считается ТЕМ ЖЕ путём, что в /health (llmStatus), а не вторым
   * вызовом `describeMode`. Раньше здесь был отдельный расчёт — и после
   * появления P2P-ветки /worker/status начал бы отвечать `fallback` там,
   * где /health уже говорит `worker`. Два соседних экрана показывали бы
   * разное состояние одной системы: ровно тот дефект «два пути разбора»,
   * который мы ловили весь день. */
  const modeInfo = llmStatus(await p2pStatusFact());
  res.json({
    active_workers: snapshots.length,
    pending_tasks: Number(pending),
    mode: modeInfo.llm_mode,
    /* Причина режима видна снаружи: без неё «почему не worker» требует
     * чтения кода вместо одного запроса. */
    mode_reason: modeInfo.llm_mode_reason,
    /* Те же два факта, что в /health: сколько P2P-воркеров готовы принять
     * задачу и сколько записей видит DHT. Без них «почему не worker» при
     * живом канале читалось бы только в одну сторону. */
    active_p2p_workers: modeInfo.active_p2p_workers,
    p2p_worker_records: modeInfo.p2p_worker_records,
    /* `installedModels` — то, что PWA использует как ЕДИНСТВЕННЫЙ источник
     * правды для селекта локальных моделей. Раньше его не было, и выбирать
     * приходилось из каталога сети — а он знает модели вообще, а не модели
     * этого ПК. Отсюда и брались `ollama HTTP 404`. */
    workers: all(
      `SELECT workerAddress, model, lastSeenAt, polls, installed_models, ollama_online, cloud_backend FROM worker_presence
       WHERE lastSeenAt >= ? ORDER BY lastSeenAt DESC`,
      [cutoff],
    ).map(w => ({
      workerAddress: w.workerAddress,
      model: w.model,
      lastSeenAgoMs: Date.now() - Number(w.lastSeenAt),
      polls: Number(w.polls),
      /* null — воркер не присылал список (старая версия); [] — прислал пустой.
       * Клиент обязан различать эти два случая, иначе старый воркер получит
       * совет «запустите Ollama», хотя он про Ollama и не спрашивал. */
      installedModels: parseInstalledModels(w.installed_models),
      ollamaOnline: w.ollama_online === null || w.ollama_online === undefined
        ? null : Boolean(w.ollama_online),
      /* Бэкенд, которым воркер реально отвечает: 'groq' | 'openrouter' | ''
       * (нет) | null (старая версия). Без него «почему не worker» на машине
       * с облачным ключом и без Ollama читалось бы как «модели нет». */
      cloudBackend: typeof w.cloud_backend === 'string' ? w.cloud_backend : null,
      /* Лимит параллельно загруженных моделей (OLLAMA_MAX_LOADED_MODELS).
       * null — воркер про лимит не сообщает (старая версия).
       * 0 — лимит выключен (OLLAMA_MAX_LOADED_MODELS не задан или 0).
       * N > 0 — лимит установлен N моделями. */
      maxConcurrent: w.max_concurrent !== null ? Number(w.max_concurrent) : null,
    })),
  });
});

/* Состояние входящего WS. Отдельный эндпоинт, а не поле в /health: /health
 * — про инвариант сохранения, и добавлять туда транспортные счётчики значило
 * бы смешать две разные группы ответственности. */
app.get('/worker/ws', (_req, res) => {
  res.json(wsInbound.snapshot());
});

/* --- Inference Engine ---
 * Промпт принимается ТОЛЬКО в теле POST: в URL он попал бы в логи сервера,
 * историю прокси и логи туннеля.
 * Один вызов: выбрать воркера -> инференс -> CWU -> начисление -> чек. */
async function runInference(req, res) {
  const body = req.body || {};
  /* Вход — `prompt` ИЛИ `messages[]` (2.29.1).
   *
   * ПОЧЕМУ НЕ «ПРОСТО ДОБАВИТЬ ВТОРОЕ ПОЛЕ». До этой версии `messages`
   * отбивался с 400 намеренно: пустой `prompt` раньше молча подменялся на
   * 'Hello from TarNet!', и запрос с одной историей получал 200 и ответ на
   * ДРУГОЙ вопрос. Теперь `messages` — полноценный вход, а `prompt` остаётся
   * совместимым: 1266 тестов и все установленные воркеры шлют именно его.
   *
   * `conversationFromBody` решает три случая: только история; только вопрос;
   * оба сразу. В третьем случае `prompt` обязан совпасть с последним ходом
   * пользователя — расхождение это отказ, а не выбор победителя молча:
   * одобрение HITL связывается хешем с содержимым, и подменить историю,
   * оставив старый `prompt`, значило бы обойти это связывание. */
  const conv = conversation.conversationFromBody(body);
  if (!conv.ok) {
    return res.status(400).json({
      error: conv.error,
      message: conv.error === 'PROMPT_MESSAGES_MISMATCH'
        ? '`prompt` не совпадает с последним сообщением пользователя в `messages`'
        : 'передайте `prompt` (строка) или `messages` (массив {role, content})',
      received: body.messages !== undefined
        ? (Array.isArray(body.messages) ? `messages[${body.messages.length}]` : typeof body.messages)
        : null,
    });
  }
  /* `prompt` — канонический текст разговора. Дальше он используется везде,
   * где раньше стояла одна строка: PII-проверка, хеш промпта, лог, буфер
   * дистилляции. Менять там тип на массив значило бы тронуть сверку хешей
   * на воркере — а она снимается с расшифрованного текста и обязана
   * совпасть байт-в-байт. */
  const messages = conv.messages;
  const prompt = conv.prompt;
  /* Обрезка под бюджет контекста — ТОЛЬКО для входа через `messages`.
   *
   * ПОЧЕМУ НЕ ДЛЯ `prompt`. Длинный однократный запрос — это не история,
   * которую нужно прореживать: обрезав его на 3072 токенах, мы бы молча
   * выкинули часть файла/кода, который человек попросил разобрать, и он
   * получил бы ответ на обрывок. Для `prompt` потолок один и прежний —
   * `MAX_TOKENS_PER_TASK` в теле задачи.
   *
   * ПРИОРИТЕТЫ ОБРЕЗКИ (system → первый user → последний user → пары LIFO)
   * живут в `conversation.js`, чтобы сервер и воркер резали одинаково.
   * Разойдись они — воркер хешировал бы другой текст, и `promptHashVerified`
   * стал бы false на ровном месте. */
  const history = conv.from === 'messages'
    ? conversation.truncateMessages(messages, conversation.DEFAULT_BUDGET_TOKENS)
    : messages;
  /* Канонический текст для хеша — ТОЛЬКО когда история пришла массивом.
   *
   * Для входа через `prompt` возвращается `null`, и выше хешируется голая
   * строка, как в 2.28.4. Если бы канонизация применялась всегда,
   * `prompt:"привет"` давал бы хеш от `"user: привет"` — то есть форма
   * задачи изменилась бы для всех 1266 тестов и всех установленных
   * воркеров ради фичи, которую они не просили. */
  const canonicalPrompt = conv.from === 'messages'
    ? conversation.messagesToPrompt(history)
    : null;
  /* --- Явный отказ на прямой транспорт (2.29.27, Этап 10 п. 5) ---
   *
   * ПОЧЕМУ ОТКАЗ, А НЕ МОЛЧАЛИВЫЙ ФОЛБЭК. Клиент мог бы попросить
   * `transport:'webrtc'`, поверить ответу 200 и считать, что задача ушла
   * по DataChannel, — а на деле она бы ушла WS-кадром или опросом.
   * Молчаливая подмена транспорта — тот же класс лжи, что и выдача
   * заглушки за ответ модели.
   *
   * ПОЧЕМУ ИМЕННО 501. Это не ошибка клиента (400) и не отказ сервера
   * по нагрузке (503): возможность объявлена в плане, но не реализована
   * в коде — стандартный смысл 501 Not Implemented. Ответ несёт
   * `implemented: false` и список того, что есть, чтобы клиент не
   * догадывался.
   *
   * ЧТО ЕСТЬ СЕЙЧАС. Три реальных транспорта доставки задачи воркеру:
   * `ws` (сокет), `p2p` (libp2p-канал) и `poll` (HTTP-опрос). Фактический
   * транспорт пишется в `worker_tasks.dispatchedVia` и отдаётся в ответе
   * как `dispatched_via`. */
  const requestedTransport = typeof body.transport === 'string'
    ? body.transport.trim().toLowerCase()
    : null;
  if (requestedTransport === 'webrtc' || requestedTransport === 'datachannel') {
    console.log(`inference: отказ по транспорту '${requestedTransport}' — ` +
      'WebRTC-доставка задачи не реализована (есть ws, p2p, poll)');
    return res.status(501).json({
      error: 'TRANSPORT_NOT_IMPLEMENTED',
      code: 'TRANSPORT_NOT_IMPLEMENTED',
      requested_transport: requestedTransport,
      implemented: false,
      /* Явный перечень того, что работает: клиент не должен угадывать. */
      available_transports: ['ws', 'p2p', 'poll'],
      /* Почему отказ, а не тихий переход на WS: подмена транспорта сделала
       * бы отчёт «работает по WebRTC» неправдой без единого сигнала. */
      note: 'Задача по WebRTC-DataChannel не доставляется: серверного пути нет. ' +
        'Уберите поле `transport` или укажите ws|p2p|poll.',
    });
  }
  if (requestedTransport && !['ws', 'p2p', 'poll', 'http'].includes(requestedTransport)) {
    return res.status(400).json({
      error: 'UNKNOWN_TRANSPORT',
      code: 'UNKNOWN_TRANSPORT',
      requested_transport: requestedTransport,
      available_transports: ['ws', 'p2p', 'poll'],
    });
  }
  const adapterId = typeof body.adapterId === 'string' && body.adapterId.length ? body.adapterId : BASE_MODEL;
  /* let, а не const: при фолбэке Tier 6 на локальный воркер тир
   * переписывается на base (external-тир не имеет κ). С const это
   * падало бы в рантайме уже на первом фолбэке. */
  let tier = String(body.tier ?? 'base').toLowerCase();
  /* tier === '6' — внешний провайдер по ключу пользователя. Числовой тир
   * приходит строкой, и normalizeTier его не знает намеренно: в
   * TIER_WEIGHTS только локальные тиры с κ. Отшивать 6 здесь значило бы
   * никогда не дойти до ветки Tier 6 ниже: гейт стоит раньше неё. */
  if (tier !== '6' && !normalizeTier(tier)) {
    return res.status(400).json({ error: `tier must be one of ${TIERS.join('|')}|6`, received: tier });
  }

  /* Способ оплаты. $TAR — единственный работающий: им платит текущая
   * экономика, и он же остаётся значением по умолчанию, чтобы старые
   * клиенты ничего не заметили. FIAT объявлен, но не реализован: отвечаем
   * 501 до выбора воркера, а не списываем деньги по неизвестному курсу. */
  const paymentMethod = typeof body.paymentMethod === 'string' && body.paymentMethod.length
    ? body.paymentMethod.toUpperCase()
    : 'TAR';
  if (paymentMethod !== 'TAR' && paymentMethod !== 'FIAT' && paymentMethod !== 'BYOK') {
    return res.status(400).json({ error: 'paymentMethod must be TAR, FIAT or BYOK', received: body.paymentMethod });
  }
  if (paymentMethod === 'FIAT') {
    return res.status(501).json({
      error: 'FIAT payments: [SPEC Phase 2.5]',
      note: 'Оплата в фиате не реализована. Используйте paymentMethod "TAR".',
      paymentMethod,
      implemented: false,
    });
  }
  /* BYOK распознан, но не реализован: ключ пользователя должен приходить в
   * заголовке и не попадать в логи, а этого контура ещё нет. Отвечаем 501
   * ДО выбора модели, чтобы клиент не решил, что ключ куда-то ушёл. */
  if (paymentMethod === 'BYOK') {
    return res.status(501).json({
      error: 'BYOK payments: [SPEC Phase 2.5]',
      note: 'Свой ключ провайдера не принимается: контура для него нет. Используйте paymentMethod "TAR".',
      paymentMethod,
      implemented: false,
    });
  }

  /* --- Явный выбор модели из каталога (Волна 2) ---
   * modelId не заменяет tier: tier задаёт κ (сколько заплачено за работу),
   * а modelId — какая модель её сделала. Это разные оси, и склеивать их
   * нельзя: при склейке одна и та же работа на разной модели платилась бы
   * по-разному, и формула перестала бы быть проверяемой. */
  const modelId = typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : null;
  let modelRow = null;
  if (modelId) {
    modelRow = get(`SELECT modelId, provider, tier, costPer1M, reserveRequiredUsd,
        isFree, isAvailable, allowsTraining, license, strengths
      FROM model_registry WHERE modelId = ?`, [modelId]);
    if (!modelRow) {
      return res.status(400).json({
        error: 'unknown_model',
        note: 'Модели нет в каталоге. Список: GET /models',
        modelId,
      });
    }
    /* Отказ, а не подмена на первую доступную: клиент назвал модель, и
     * молча подсунуть другую — это обман, который всплывёт только по
     * качеству ответа. */
    if (Number(modelRow.isAvailable) !== 1) {
      return res.status(409).json({
        error: 'model_not_available',
        note: 'Модель есть в каталоге, но помечена недоступной',
        modelId,
      });
    }
    /* Порядок ворот: существование (400) → доступность (409) → тир 6 →
     * резерв (402). Для тира > 6 (не существует) по-прежнему 501. */
    const modelTier = Number(modelRow.tier);
    if (modelTier > 6) {
      return res.status(501).json({
        error: 'Tier > 6: [SPEC / ROADMAP] — not implemented',
        note: 'Тиры выше 6 не описаны ни кодом, ни манифестом.',
        modelId,
        tier: modelTier,
        implemented: false,
      });
    }
    if (modelTier === 6) {
      /* ===== Tier 6: внешний провайдер по ключу ПОЛЬЗОВАТЕЛЯ =====
       *
       * Ключ берётся только из X-Provider-Key. Серверных ключей нет: это
       * явное требование директивы (BYOK-only), и оно же закрывает вопрос
       * «кто платит провайдеру» — платит владелец ключа, не протокол.
       *
       * ПОРЯДОК ВОРОТ ЗДЕСЬ ВАЖЕН:
       *   1. PII первым: если промпт нельзя выпускать наружу, то наличие
       *      ключа нерелевантно, и клиент должен увидеть причину отказа,
       *      а не «вставьте ключ».
       *   2. Ключ вторым: 401 без него, до любого сетевого вызова.
       *   3. Только потом — сеть.
       * Если поменять 1 и 2 местами, клиент без ключа получит 401 вместо
       * PII_BLOCKED и решит, что дело в ключе. */
      const byokKey = typeof req.get('x-provider-key') === 'string'
        ? req.get('x-provider-key').trim()
        : '';

      /* Клиент для Tier 6 резолвится ЗДЕСЬ, а не переиспользуется из общего
       * потока: общая переменная clientAddress объявлена ниже по функции
       * (после выбора воркера), и обращение к ней отсюда — TDZ-ошибка,
       * которая упала бы ровно на первом же запросе с tier: 6.
       * Кошелёк здесь НЕ создаётся: Tier 6 не обязан платить из своего
       * баланса, и молчаливая выдача нового адреса исказила бы /summary. */
      const tier6Client = typeof body.clientAddress === 'string' && body.clientAddress.length
        ? body.clientAddress
        : null;


      /* Проверка PII: порог 0.95 из конфига. Фильтр эвристический (0 МБ RAM),
       * но правило бинарное: нашлось совпадение — наружу не уходит. */
      const pii = LLM.piiCheck(prompt);
      if (pii.blocked) {
        LLM.notePiiBlock();
        return res.status(422).json({
          error: 'PII_BLOCKED',
          note: 'Промпт содержит персональные данные и не может быть отправлен внешнему провайдеру.',
          matches: pii.matches,
          pii_free_confidence: pii.confidence,
          required_confidence: LLM.TIER6_MIN_CONFIDENCE,
          modelId,
          tier: 6,
        });
      }

      if (!byokKey) {
        return res.status(401).json({
          error: 'AUTH_MISSING_KEY',
          note: 'Вставьте ключ в настройках PWA',
          modelId,
          tier: 6,
          byok_required: true,
        });
      }

      /* ===== Резерв комиссии до сетевого вызова =====
       * Клиент обязателен: комиссию платит он, а не протокол. Раньше без
       * баланса вызов помечался funded_by: emission — credit() без debit(),
       * то есть печать денег на каждом запросе. Теперь нет денег — нет
       * вызова, и «эмиссии» в Tier 6 не существует как класса.
       *
       * ПЛАТЕЛЬЩИК — не всегда тот, кто вызвал. PWA шлёт адрес УСТРОЙСТВА
       * (случайный кошелёк из localStorage), а деньги обычно лежат на
       * аккаунте TarNet ID. Поэтому при нехватке на устройстве комиссия
       * уходит на владельца из `device_links` — иначе облачный контур
       * недоступен на свежем ПК при полном балансе аккаунта (ровно так и
       * возникал 402 INSUFFICIENT_FUNDS при 0.009995 TAR у владельца). */
      if (!tier6Client) {
        return res.status(402).json({
          error: 'CLIENT_REQUIRED',
          note: 'Tier 6 списывает комиссию с баланса клиента: передайте clientAddress.',
          modelId, tier: 6,
        });
      }
      sweepExpiredTier6Reserves();

      /* ===== Агентский шлюз ДО любого сетевого вызова (P0.3.2) =====
       *
       * ПОЧЕМУ ЗДЕСЬ, А НЕ В ОБЩЕМ ШЛЮЗЕ. Общий агентский шлюз стоит ПОСЛЕ
       * выбора воркера, а ветка Tier 6 завершается своим `return` раньше
       * него. Значит без этой проверки `agentId` на tier 6 не ограничивал
       * ничего: лимит на задачу, дневной лимит и порог HITL не применялись
       * вовсе. Воспроизведено живьём: один и тот же агент с лимитом 100
       * токенов получал `402 per_task_limit_exceeded` на tier base и
       * `401 AUTH_MISSING_KEY` на tier 6.
       *
       * ПОЧЕМУ СВОЙ maxTokens. Общий `maxTokens` объявлен НИЖЕ по функции
       * (после выбора воркера), и обращение к нему отсюда — TDZ-ошибка,
       * падающая ровно на первом запросе с tier: 6. Тот же капкан, из-за
       * которого `tier6Client` резолвится отдельной переменной. */
      const t6MaxTokens = Math.trunc(Number(body.maxTokens ?? 512));
      if (!Number.isFinite(t6MaxTokens) || t6MaxTokens <= 0) {
        return res.status(400).json({ error: 'maxTokens must be a positive integer', got: body.maxTokens ?? null, tier: 6 });
      }
      if (t6MaxTokens > CONFIG.MAX_TOKENS_PER_TASK) {
        return res.status(400).json({
          error: 'max_tokens_exceeds_limit',
          requestedTokens: t6MaxTokens,
          maxAllowedTokens: CONFIG.MAX_TOKENS_PER_TASK,
          hint: `один запрос не может превышать ${CONFIG.MAX_TOKENS_PER_TASK} токенов`,
          tier: 6,
        });
      }

      const t6ActionId = typeof body.actionId === 'string' && body.actionId.length
        ? body.actionId
        : 'inf_' + crypto.randomBytes(12).toString('hex');
      const t6Gate = agentGateForTier6({
        body,
        clientAddress: tier6Client,
        maxTokens: t6MaxTokens,
        prompt,
        actionId: t6ActionId,
      });
      if (!t6Gate.ok) return res.status(t6Gate.status).json(t6Gate.body);

      /* Резерв токенов, взятый шлюзом, обязан быть снят на ЛЮБОМ выходе —
       * и на отказе провайдера, и на успехе. Брошенный резерв навсегда
       * съел бы дневной лимит агента, и он «закончился» бы, ничего не сделав. */
      const t6AgentReservationId = t6Gate.ctx ? t6Gate.ctx.reservationId : null;
      const releaseAgentHold = (worked) => {
        if (!t6AgentReservationId) return;
        try {
          settleAgentReservation(t6AgentReservationId, {
            agentId: t6Gate.ctx.agentId,
            tokens: t6Gate.ctx.maxTokens,
            tar: worked ? Number(t6Gate.ctx.projectedTar) || 0 : 0,
            settled: Boolean(worked),
            worked,
          });
        } catch (_e) { /* учёт не должен ломать ответ клиенту */ }
      };

      /* Идемпотентность: ключ даёт клиент. Сервер не отличает ретрай от
       * нового намерения, если о ретрае не сказали, — поэтому без ключа
       * чеком становится свежий UUID, и защита от double-spend просто не
       * включается (списать дважды по одному запросу нечего). */
      const idemKey = String(body.clientRequestId || req.get('x-request-id') || '').trim();
      const receiptId = idemKey || crypto.randomUUID();
      const prevUse = get('SELECT clientAddress, callerAddress FROM tier6_receipts WHERE receiptId = ?', [receiptId]);
      if (prevUse) {
        /* Сравниваем с ВЫЗВАВШИМ, а не с плательщиком: при оплате с кошелька
         * владельца clientAddress — это владелец, и проверка «тот же клиент»
         * по нему отдавала бы устройству 403 на его же повтор. У старых строк
         * callerAddress NULL — там роли совпадали, берём clientAddress. */
        const prevCaller = String(prevUse.callerAddress || prevUse.clientAddress);
        const sameClient = prevCaller === String(tier6Client);
        return res.status(sameClient ? 400 : 403).json({
          error: sameClient ? 'RECEIPT_ALREADY_USED' : 'RECEIPT_FOREIGN',
          note: sameClient
            ? 'Этот чек уже погашен: повтор не спишет комиссию второй раз.'
            : 'Чек принадлежит другому клиенту.',
          receipt_id: receiptId, tier: 6,
        });
      }
      /* Платёж пробуем по цепочке: устройство → его владельцы из
       * `device_links`. Бронь ставится на ПЕРВОМ, у кого хватает свободного
       * остатка, и именно он списывается на settle. Так пустое устройство
       * при полном владельце проходит ворота денег, а «все пусты» — по-прежнему
       * 402, причём в ответе видно, у кого сколько было. */
      const payerChain = tier6PayerChain(tier6Client);
      let payer = null;
      let reserve = { ok: false, reason: 'insufficient_balance' };
      const payerAttempts = [];
      for (const candidate of payerChain) {
        const attempt = reserveTier6Fee(receiptId, candidate, TIER6.ORCHESTRATION_FEE_TAR);
        if (attempt.ok) {
          payer = candidate;
          reserve = attempt;
          break;
        }
        /* Чек уже забронирован (ретрай того же запроса) — дальше пробовать
         * бессмысленно: это не нехватка денег, а повтор. */
        if (attempt.reason === 'duplicate_receipt') { reserve = attempt; break; }
        payerAttempts.push({
          address: candidate,
          available_tar: attempt.availableTar,
          needed_tar: attempt.neededTar,
        });
        reserve = attempt;
      }
      if (!reserve.ok) {
        /* Причина, по которой владелец НЕ был проверен, названа явно. Без
         * этого человек с деньгами на аккаунте и пустым кошельком ПК видел
         * бы 402 и не понимал, почему fallback не сработал: в интерфейсе ПК
         * привязан, а платит он сам. */
        const ownerLinked = TIER6_OWNER_FALLBACK_ENABLED
          ? false
          : Boolean(get(`SELECT 1 AS ok FROM device_links WHERE lower(deviceAddress) = ?`,
            [String(tier6Client).toLowerCase()]));
        return res.status(402).json({
          error: reserve.reason === 'insufficient_balance' ? 'INSUFFICIENT_FUNDS' : 'RESERVE_FAILED',
          note: payerAttempts.length > 1
            ? 'Недостаточно свободного баланса ни у устройства, ни у владельца аккаунта для комиссии Tier 6.'
            : (ownerLinked
              ? 'На кошельке этого ПК нет свободного баланса. Оплата с баланса владельца аккаунта отключена (2.19.2): пополните кошелёк ПК faucet\'ом или переводами.'
              : 'Недостаточно свободного баланса для комиссии Tier 6.'),
          needed_tar: reserve.neededTar ?? TIER6.ORCHESTRATION_FEE_TAR,
          available_tar: reserve.availableTar,
          /* Полная картина, а не первый отказ: иначе видно только устройство
           * и остаётся неясным, смотрел ли сервер на владельца вообще. */
          checked_payers: payerAttempts,
          /* Владелец привязан, но его деньги не тронуты. Поле нужно, чтобы
           * PWA мог объяснить это одной строкой, а не заставлять выяснять
           * причину из /config. */
          owner_payment_available: TIER6_OWNER_FALLBACK_ENABLED,
          ...(ownerLinked ? { owner_linked: true } : {}),
          /* Кнопка Faucet: 402 у нового кошелька — это нехватка тестовых
           * денег, и лечится она одним действием. */
          faucet: { endpoint: '/faucet/claim', amount_tar: FAUCET.AMOUNT_TAR },
          clientAddress: tier6Client,
          modelId, tier: 6,
        });
      }
      /* Кто заплатил: 'device' — сам вызвавший, 'owner' — владелец из привязки.
       * Различие нужно и в ответе, и в журнале: «списали с аккаунта» — факт,
       * который человек должен видеть, а не догадываться о нём. */
      const payerIsOwner = payer !== tier6Client;
      /* Любой выход ниже без списания обязан снять бронь, иначе деньги
       * висят до TTL и клиент видит занятый баланс без причины. */
      const dropReserve = (why) => releaseTier6Reserve(receiptId, why);

      const provider = LLM.providerForModel(modelId) || modelRow.provider;

      /* Fallback-цепочка. ЧЕСТНО О ЕЁ ГРАНИЦАХ: с BYOK-ключом одного
       * провайдера переключиться на ДРУГОГО облачного нельзя — ключ Groq
       * не работает на OpenRouter. Поэтому реальная цепочка — «провайдер
       * пользователя → локальный узел», а не «OpenRouter → Groq → Gemini»,
       * как было в ТЗ. Обещать три облака с одним ключом значило бы врать
       * в описании и получить 401 на втором шаге в бою. */
      let apiResult = null;
      let fallbackReason = null;
      try {
        apiResult = await LLM.callExternalProvider({
          provider, modelId, prompt, maxTokens: Number(body.maxTokens) || 512, byokKey,
        });
      } catch (e) {
        fallbackReason = e.code || 'PROVIDER_ERROR';
        /* Ключ плох — это ошибка клиента, а не повод молча считать локально:
         * он просил именно внешнюю модель. Возвращаем без списаний. */
        if (e.code === 'PROVIDER_AUTH_FAILED' || e.code === 'AUTH_MISSING_KEY') {
          dropReserve('provider_auth_failed');
          releaseAgentHold(false);
          return res.status(401).json({
            error: e.code,
            note: 'Проверьте ваш API-ключ провайдера',
            /* details — причина от адаптера: какой провайдер отказал и
             * какой формат ключа он ждёт. Без этого поля клиент видел
             * только PROVIDER_AUTH_FAILED и не мог понять, что вставил
             * ключ не того провайдера. */
            details: e.details || e.message,
            provider,
            modelId,
            byok_required: e.code === 'AUTH_MISSING_KEY' || undefined,
            tier: 6,
          });
        }
        if (e.code === 'PROVIDER_RATE_LIMIT') {
          dropReserve('provider_rate_limit');
          releaseAgentHold(false);
          return res.status(429).json({
            error: 'PROVIDER_RATE_LIMIT',
            note: 'Лимит провайдера исчерпан. Повторите позже или используйте локальную модель.',
            provider, modelId, tier: 6,
            retry_after_ms: 60000,
          });
        }
        /* Timeout / 5xx / сеть: клиент не виноват, и работа может быть
         * выполнена локально. Уходим в воркер, если он есть. */
        if (e.code !== 'PROVIDER_TIMEOUT' && e.code !== 'PROVIDER_NETWORK' &&
            e.code !== 'PROVIDER_HTTP_ERROR' && e.code !== 'PROVIDER_EMPTY') {
          dropReserve('provider_error');
          releaseAgentHold(false);
          return res.status(Number(e.status) || 502).json({
            error: e.code || 'PROVIDER_ERROR', note: e.message, provider, modelId, tier: 6,
          });
        }
      }

      if (!apiResult) {
        /* Облако не ответило — пробуем локальный узел. Это не "тихий"
         * фолбэк: source будет worker, и клиент увидит, что модель была не
         * та, что он просил. */
        dropReserve('provider_unavailable');
        /* Агентский резерв снимаем ПЕРЕД уходом на локальный путь: ниже
         * сработает общий агентский шлюз, и он проверит лимиты заново.
         * Оставленный резерв был бы посчитан в heldTokens дважды — агент
         * получил бы daily_limit_exceeded на задачу, которая ещё не шла. */
        releaseAgentHold(false);
        const localPick = pickWorker('base');
        if (!localPick) {
          return res.status(503).json({
            error: 'TIER6_NO_FALLBACK',
            note: 'Провайдер недоступен и локальных воркеров нет.',
            provider, modelId, tier: 6,
            fallback_reason: fallbackReason,
          });
        }
        /* Передаём дальше как обычный запрос к воркеру, но тиром base:
         * external-тир не имеет κ, и считать его по весам локальных тиров
         * нельзя. Ответ честно помечен source: worker_fallback. */
        body.workerAddress = localPick.address;
        body.tier = 'base';
        /* Локальная переменная тоже переписывается: ниже recordWork берёт
         * ИМЕННО её, а не body.tier. Пока правился только body, фолбэк
         * доходил до recordWork со значением '6' и падал BAD_TIER —
         * то есть фолбэк-путь не работал вообще. */
        tier = 'base';
        body.__tier6Fallback = { reason: fallbackReason, provider, modelId };
      } else {
        /* ===== Успех: экономика Tier 6 =====
         * Комиссия 0.0005 делится на burn, treasury и кэшбэк так, чтобы
         * сумма равнялась ровно ей (см. config.js, TIER6).
         * `funded_by` больше не бывает 'emission': деньги обязаны прийти от
         * клиента, иначе вызов не состоялся (402 выше). */
        const fee = round(TIER6.ORCHESTRATION_FEE_TAR);
        const cashback = round(TIER6.CASHBACK_TAR);
        const rest = round(fee - cashback);
        const burnTar = round(rest / 2);
        const treasuryTar = round(rest - burnTar);
        const callId = receiptId;

        /* Гашение брони, списание и отметка чека — одной транзакцией: либо
         * все три факта, либо ни одного. Иначе чек может оказаться
         * погашенным без списания (кэшбэк бесплатно) или наоборот. */
        try {
          tx(() => {
            const settled = settleTier6Reserve(callId);
            if (!settled.ok) throw new Error('RESERVE_NOT_HELD');
            /* Списываем с того, с кого забронировано, а не с вызвавшего:
             * при платеже владельцем это разные адреса. */
            const funding = debit(payer, fee, 'spend', callId, TREASURY_ADDRESS);
            if (!funding.charged) throw new Error('INSUFFICIENT_FUNDS_AT_SETTLE');
            /* clientAddress — ФАКТИЧЕСКИЙ плательщик; callerAddress — кто
             * вызвал. По этой паре видно и списание, и владельца запроса. */
            run(`INSERT INTO tier6_receipts (receiptId, clientAddress, callerAddress, usedAt)
                 VALUES (?, ?, ?, ?)`,
              [callId, payer, tier6Client, new Date().toISOString()]);
          });
        } catch (e) {
          dropReserve('settle_failed');
          releaseAgentHold(false);
          return res.status(409).json({
            error: 'RESERVE_NOT_SETTLEABLE',
            note: 'Резерв не удалось погасить — комиссия не списана, повтор безопасен.',
            detail: e.message,
            modelId, tier: 6,
          });
        }
        const fundedBy = 'client';

        /* training_allowed — тремя условиями одновременно: модель разрешает
         * обучение, пользователь дал согласие, PII не найден. Любое
         * отсутствие — false. */
        const consentRow = body.userId
          ? get('SELECT is_opt_in FROM user_consent WHERE userId = ?', [String(body.userId)])
          : null;
        const trainingAllowed = Boolean(
          Number(modelRow.allowsTraining) === 1 &&
          Number(consentRow?.is_opt_in) === 1 &&
          !pii.blocked,
        );

        if (trainingAllowed) {
          try {
            /* Шифруем до записи (2.23.3). null означает «ключа нет» — тогда
             * НЕ пишем вовсе: молчаливая запись открытым текстом была бы
             * возвратом того же дефекта через второй путь. */
            const encPrompt = encryptSecret(prompt);
            const encResponse = encryptSecret(apiResult.text);
            if (encPrompt && encResponse) {
              run(`INSERT INTO distillation_buffer
                     (id, promptHash, promptText, response, rating, modelId, domain, userId, timestamp)
                   VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
                [crypto.randomUUID(),
                  crypto.createHash('sha256').update(prompt).digest('hex'),
                  encPrompt, encResponse, modelId,
                  (classifyDomain(prompt) || 'general'), String(body.userId), Date.now()]);
            }
          } catch (_e) { /* буфер — не повод терять уже полученный ответ */ }
        }

        tx(() => {
          run(`INSERT INTO tier6_calls
                 (id, clientAddress, provider, modelId, tokensUsed, feeGrossTar,
                  blockRewardTar, cashbackTar, burnTar, treasuryTar, fundedBy,
                  trainingAllowed, createdAt)
               VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
            /* clientAddress — ФАКТИЧЕСКИЙ плательщик, а не вызвавший: по этому
             * полю потом считается, с каких кошельков уходили деньги. */
            [callId, payer, apiResult.provider, modelId,
              apiResult.usageTokens, fee, cashback, burnTar, treasuryTar,
              fundedBy, trainingAllowed ? 1 : 0, new Date().toISOString()]);
          /* Кэшбэк возвращается плательщику: если комиссию заплатил владелец
           * аккаунта, возврат на устройство был бы подарком устройству из
           * денег владельца. */
          /* fromAddress у cashback не заполняется — по той же причине, что у
           * burn. Кэшбэк не движение с баланса казны: он возвращается из уже
           * списанной с плательщика комиссии (строка `spend`). Раньше здесь
           * стоял TREASURY_ADDRESS, и любой расчёт расходов казны видел
           * 0.0006 несуществующих списаний — именно из-за них
           * treasuryAudit.holds был false на проде 29.10:
           *   0.186313 начислено + 0.006762 казна-как-воркер = 0.193075,
           *   а «списаний» насчитывалось 0.0006 при фактических нуле.
           * toAddress остаётся плательщиком: по нему видно, кому вернули. */
          if (cashback > 0 && payer) {
            credit(payer, cashback, 'cashback', callId, null);
          }
          if (treasuryTar > 0) credit(TREASURY_ADDRESS, treasuryTar, 'treasury', callId, TREASURY_ADDRESS);
          /* Burn пишется без fromAddress: комиссия уже списана строкой
           * `spend` с плательщика, и повторное указание его адреса в строке
           * сжигания удваивало расход в любом расчёте вида SUM(to)−SUM(from). */
          if (burnTar > 0) recordBurn(burnTar, callId);
        });

        releaseAgentHold(true);

        return res.status(200).json({
          source: 'external_api',
          provider: apiResult.provider,
          model: apiResult.model || modelId,
          response: apiResult.text,
          training_allowed: trainingAllowed,
          cashback_tar: cashback,
          tokens_used: apiResult.usageTokens,
          tokens_source: apiResult.usageSource,
          funded_by: fundedBy,
          /* Кто фактически заплатил. Клиент шлёт адрес устройства, но деньги
           * могли уйти с кошелька владельца из `device_links`; без этого поля
           * пользователь видел бы списание «из ниоткуда» на балансе аккаунта. */
          paid_by: payerIsOwner ? 'owner' : 'device',
          payer_address: payer,
          economics: {
            fee_gross_tar: fee,
            cashback_tar: cashback,
            burn_tar: burnTar,
            treasury_tar: treasuryTar,
            /* Сумма частей обязана равняться комиссии — то же тождество,
             * что проверяет /health, но для одного вызова. */
            delta: round((cashback + burnTar + treasuryTar) - fee),
          },
          receipt: (() => {
            /* Чек Tier 6 обязан проверяться тем же `/receipt/verify`, что и
             * локальный, и для этого он должен САМ нести все поля, из
             * которых собирается подписанная строка.
             *
             * Здесь было два дефекта, и каждый в одиночку делал проверку
             * невозможной:
             *
             *  1. `timestamp` вызывался ДВАЖДЫ — один раз в чеке, другой раз
             *     внутри payload. Подпись считалась по другому числу, чем
             *     лежало в чеке, поэтому верная подпись не сходилась никогда.
             *  2. В чеке были только snake_case-поля внешнего API
             *     (`burned_tar`), а `ledger.verify` читает `burnTar`,
             *     `cwu`, `rewardTar`, `workerAddress`. Отсутствие
             *     `workerAddress` вдобавок уезжало в SQL-параметр и давало
             *     500 вместо ответа «подпись неверна».
             *
             * Теперь поля считаются ОДИН раз и попадают в чек целиком:
             * snake_case оставлен для читателей внешнего контракта (PWA
             * показывает `burned_tar`), канонические имена — для верификатора. */
            const ts6 = Date.now();
            const epoch6 = epochIndex();
            const payload6 = {
              seq: 0,
              workerAddress: tier6Client || '',
              cwu: 0,
              rewardTar: 0,
              cumulativeTotal: 0,
              burnTar, treasuryTar,
              royaltyTar: 0,
              epoch: epoch6,
              timestamp: ts6,
              prevSignature: '',
            };
            return {
              receipt_id: callId,
              tier: 6,
              tokens_used: apiResult.usageTokens,
              cost_tar: fee,
              burned_tar: burnTar,
              treasury_tar: treasuryTar,
              cashback_tar: cashback,
              conservation: { delta: round((cashback + burnTar + treasuryTar) - fee) },
              /* Канонические поля — их читает `ledger.verify`. Значения те же,
               * что ушли в подпись, иначе проверка снова разъедется. */
              seq: payload6.seq,
              workerAddress: payload6.workerAddress,
              cwu: payload6.cwu,
              rewardTar: payload6.rewardTar,
              cumulativeTotal: payload6.cumulativeTotal,
              burnTar: payload6.burnTar,
              treasuryTar: payload6.treasuryTar,
              royaltyTar: payload6.royaltyTar,
              epoch: epoch6,
              timestamp: ts6,
              prevSignature: payload6.prevSignature,
              signatureAlg: 'ed25519',
              signature: signPayload(receiptPayload(payload6), GATEWAY.privateKeyPem),
            };
          })(),
        });
      }
    }

    /* Резерв: платная модель не должна вызываться на пустой казне. Проверка
     * до вызова, а не после: списать по факту нельзя, а отказать после
     * ответа значит либо недоплатить, либо раздать чужое.
     *
     * Известное ограничение: в текущем каталоге все модели тира ≤ 3
     * бесплатные (local), поэтому на боевом стенде эта ветка не срабатывает
     * ни разу — она ждёт первой платной локальной или гибридной модели.
     * Тест проверяет её на фикстуре в собственной БД, а не на проде. */
    const needUsd = Math.max(Number(modelRow.reserveRequiredUsd) || 0, CONFIG.RESERVE_OPEX_USD);
    if (Number(modelRow.costPer1M) > 0 && needUsd > 0) {
      const haveUsd = Number(get('SELECT reserveUsdc FROM treasury_state WHERE id = 1')?.reserveUsdc ?? 0);
      if (haveUsd < needUsd) {
        return res.status(402).json({
          error: 'reserve_insufficient',
          note: 'Фиатный резерв пуст: платная модель не может быть оплачена [SPEC Phase 2.5]',
          modelId,
          requiredUsd: round(needUsd),
          availableUsd: round(haveUsd),
          tier: Number(modelRow.tier),
          training_allowed: Number(modelRow.allowsTraining) === 1,
        });
      }
    }
  }

  /* ===== Гейт: tier 6 без tier-6 модели =====
   * Сюда доходит запрос с tier: 6, который НЕ попал в ветку выше: либо
   * modelId не передан, либо модель в каталоге локальная (tier 1–3).
   *
   * Без этого гейта '6' проваливался в общий путь, где normalizeTier его
   * не знает → recordWork бросал BAD_TIER → async-роут без catch →
   * unhandled rejection. Express 4 такие ошибки не ловит: процесс падал.
   * Проверено: `curl -d '{"prompt":"hi","tier":6}'` убивал сервер без
   * ключа, модели и баланса — негарантированный DoS на одну строку. */
  if (tier === '6') {
    return res.status(400).json({
      error: 'TIER6_MODEL_REQUIRED',
      note: 'tier 6 — внешний провайдер: нужна модель каталога с tier 6 '
        + '(provider openai/openrouter/groq/gemini). Список: GET /models',
      tier: 6,
      modelId: modelId || null,
      modelTier: modelRow ? Number(modelRow.tier) : null,
    });
  }

  // 1) Воркер: явный адрес или детерминированный взвешенный выбор.
  let workerAddress = typeof body.workerAddress === 'string' && body.workerAddress.length ? body.workerAddress : null;
  let routing = { mode: 'explicit' };
  if (!workerAddress) {
    const picked = pickWorker(tier, null, modelId);
    /* В реестре `nodes` узла может не быть, а канал задач — быть открытым.
     *
     * `pickWorker` читает `nodes` (`routingWeight > 0`), и строка там берётся
     * из `POST /node`. Воркер, поднятый руками и не зарегистрированный, в
     * реестре отсутствует, но мост уже авторизовал его канал и знает адрес.
     * Ответить `503 no_workers` значило бы соврать: работать есть кому, нет
     * только веса маршрутизации для выбора. Адрес берём у моста — он
     * подтверждён подписью `hello`, в отличие от присланного клиентом. */
    const chanAddr = picked
      ? null
      : dispatchGate.channelAddressInRegistry(
        P2P_TASK_ROUTING ? await p2pTaskChannels() : [],
        (addr) => get('SELECT 1 AS ok FROM nodes WHERE LOWER(address) = LOWER(?)', [addr]),
      );
    if (!picked && !chanAddr) return res.status(503).json({
      error: 'No worker nodes available — register a node first',
      fallback_reason: 'no_workers',
      /* Клиент просил параллель — говорим прямо, что её не будет и почему.
       * Без этого поля 503 с fallback_reason:no_workers выглядел так же,
       * как обычный запрос без swarm. Найдено тестом 47.0, а не на глаз: */
      swarm: body.swarm === true
        ? { enabled: false, requested: true, reason: 'no_workers' }
        : null,
    });
    if (picked) {
      workerAddress = picked.address;
      routing = { mode: 'weighted', routingWeight: picked.routingWeight, teeOnly: tier === 'expert', teeFallback: picked.teeFallback };
    } else {
      workerAddress = chanAddr;
      routing = { mode: 'p2p_channel', channelAddress: chanAddr };
      console.log(`[dispatch] узел в реестре есть, но веса маршрутизации нет — адресат из канала ${chanAddr.slice(0, 10)}…`);
    }
  } else {
    const node = get('SELECT routingWeight, isTeeAttested FROM nodes WHERE address = ?', [workerAddress]);
    routing.routingWeight = node?.routingWeight ?? null;
    routing.teeAttested = Boolean(node?.isTeeAttested);
    /* Неизвестный адрес — отказ КЛИЕНТА, а не поломка сервера (дефект
     * 30.11.2026). Клиент назвал `workerAddress`, которого нет в реестре
     * `nodes`: задача ушла бы такому адресу, никто бы её не забрал, а
     * `recordWork` в конце бросил бы `UNKNOWN_WORKER` — и запрос стал бы
     * 500 «Internal server error» ПОСЛЕ всей работы, то есть после лишнего
     * ожидания и вместо понятного ответа.
     *
     * Проверка стоит здесь, ДО выбора клиента, резерва и отправки задачи:
     * отказ на границе входа дешевле отказа после инференса. Сравнение по
     * `address = ?` — тем же запросом, что делает `recordWork`, поэтому
     * пройти проверку и упасть позже нельзя.
     *
     * `charged:false` — денег не тронуто, ничего не зарезервировано: до
     * этой строки ни одной записи не было. */
    if (!node) {
      return res.status(400).json({
        error: 'Unknown worker node — register it via POST /node first',
        code: 'UNKNOWN_WORKER',
        workerAddress,
        charged: false,
      });
    }
  }

  // 2) Клиент: явный кошелёк или свежий демо-кошелёк под этот вызов.
  let clientAddress = typeof body.clientAddress === 'string' && body.clientAddress.length ? body.clientAddress : null;
  let clientProvisioned = false;
  if (!clientAddress) {
    const w = generateWallet();
    storeWallet(w);
    clientAddress = w.address;
    clientProvisioned = true;
  }

  /* Подпись клиента: та же логика, что в `/work` (2.29.25). Если адрес
   * назван клиентом (а не создан сервером), он станет плательщиком — значит
   * подпись обязательна. Пустой кошелёк, созданный сервером под этот вызов,
   * исключением не является только потому, что он наш: платить нечего, но и
   * чужих денег там нет по построению. */
  if (!clientProvisioned && !(body.client_signature ?? body.clientSignature)) {
    const demoStand = CONFIG.DEMO_MODE === true && CONFIG.REQUIRE_PAYMENT === false;
    if (!demoStand) {
      return res.status(401).json({
        error: 'CLIENT_SIGNATURE_REQUIRED',
        code: 'CLIENT_SIGNATURE_REQUIRED',
        message: 'Ошибка подписи. Попробуйте обновить страницу или перезайти в кошелёк. Если не помогает — напишите нам.',
        note: 'clientAddress назван — подпись клиента обязательна',
        charged: false,
      });
    }
  }

  /* Подпись клиента, если передана, обязана сойтись. Проверяем до инференса:
   * после оплаты проверка уже ничего не защищает. */
  const sig = checkInferenceSignature(body, { workerAddress, tier });
  if (!sig.ok) {
    /* Человеческий текст в `message`; машинные `error`/`reason`/`payload`
     * не тронуты — по ним ветвятся тесты и клиенты. */
    return res.status(400).json({
      error: 'client_signature rejected',
      message: 'Ошибка подписи. Попробуйте обновить страницу или перезайти в кошелёк. Если не помогает — напишите нам.',
      reason: sig.reason,
      payload: sig.payload,
    });
  }

  /* ===== 2.5) Агентский шлюз (Волна 4) =====
   * agentId опционален: без него /inference работает как раньше, и старые
   * клиенты ничего не замечают. С ним включаются лимиты в токенах, резерв
   * и подтверждение владельцем.
   *
   * ПОЧЕМУ ПРОВЕРКА ЗДЕСЬ, А НЕ ПОСЛЕ ГЕНЕРАЦИИ: после работы деньги уже
   * обещаны, и любой отказ превратился бы либо в недоплату, либо в дыру.
   * Лимит, проверенный после, не лимит.
   *
   * Резерв берётся по maxTokens, а не по факту: настоящий расход =
   * tokens × κ × γ, где γ (качество) известен только ПОСЛЕ проверки ответа.
   * Факт всегда ≤ maxTokens и γ ≤ 1, поэтому лимит, пройденный по худшему
   * случаю, физически нельзя превысить. */
  const agentIdRaw = typeof body.agentId === 'string' ? body.agentId.trim().toLowerCase() : '';
  let agentCtx = null;
  let reservation = null;
  let reserveTarHeld = 0;

  /* ===== Потолок токенов на задачу =====
   *
   * ОБЪЯВЛЕН ЗДЕСЬ, а не в ветке агента: это число нужно ОБЕИМ ветками —
   * и агентской (резерв бюджета считается по худшему случаю), и обычной
   * (оно едет в задачу воркера и служит потолком оплаты). Объявление внутри
   * `if (agentIdRaw)` делало его невидимым ниже, и /inference падал
   * ReferenceError уже после выдачи задачи — то есть задачи перестали
   * публиковаться вовсе. Поймано тестом 8.7b, а не на глаз.
   *
   * Потолок нужен и без агента: из числа токенов напрямую считается награда
   * (`recordWork`), а воркер сообщает его сам в теле ответа. Без верхней
   * границы он мог заявить 10^9 токенов на задачу, ограниченную 32-мя. */
  const maxTokens = Math.trunc(Number(body.maxTokens ?? 512));
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    return res.status(400).json({ error: 'maxTokens must be a positive integer', got: body.maxTokens ?? null });
  }
  /* Жёсткий потолок на одну задачу. Резерв берётся по maxTokens, поэтому
   * запрос вида maxTokens = 10_000_000 блокировал бы дневной бюджет целиком
   * и всё равно вернул бы обрезку по контексту модели. Отказ явный и с
   * числом, чтобы клиент не гадал, какой предел у сервера. */
  if (maxTokens > CONFIG.MAX_TOKENS_PER_TASK) {
    return res.status(400).json({
      error: 'max_tokens_exceeds_limit',
      requestedTokens: maxTokens,
      maxAllowedTokens: CONFIG.MAX_TOKENS_PER_TASK,
      hint: `один запрос не может превышать ${CONFIG.MAX_TOKENS_PER_TASK} токенов`,
    });
  }

  if (agentIdRaw) {
    if (!/^[0-9a-f]{64}$/.test(agentIdRaw)) {
      return res.status(400).json({
        error: 'agentId must be 64 hex chars',
        got: agentIdRaw.slice(0, 16) + (agentIdRaw.length > 16 ? '…' : ''),
      });
    }

    const agentRow = get(`SELECT a.agentId, a.userId, a.role, a.allowedTools, a.status,
                                 w.maxPerTaskTokens, w.dailyLimitTokens,
                                 w.humanApprovalThresholdTokens, w.allowlistTools
                            FROM agent_registry a
                            LEFT JOIN agent_wallets w ON w.agentId = a.agentId
                           WHERE a.agentId = ?`, [agentIdRaw]);
    if (!agentRow) {
      return res.status(404).json({ error: 'unknown_agent', agentId: agentIdRaw, hint: 'POST /agents' });
    }
    if (agentRow.status !== 'active') {
      return res.status(403).json({ error: 'agent_not_active', status: agentRow.status, agentId: agentIdRaw });
    }

    /* Агент тратит бюджет СВОЕГО владельца. Если clientAddress не совпадает
     * с userId агента, то либо клиент пытается списать чужой бюджет, либо
     * кошелёк не передан вовсе (сервер сгенерировал новый) — в обоих случаях
     * атрибуция расхода была бы ложной. */
    if (!clientAddress || clientAddress !== agentRow.userId) {
      return res.status(403).json({
        error: 'agent_owner_mismatch',
        note: 'agentId тратит бюджет своего владельца: clientAddress должен совпадать с userId агента',
        agentId: agentIdRaw,
        agentUserId: agentRow.userId,
        clientAddress: clientAddress || null,
      });
    }

    const actionIdForApproval = typeof body.actionId === 'string' && body.actionId.length
      ? body.actionId
      : 'inf_' + crypto.randomBytes(12).toString('hex');
    const promptHash = crypto.createHash('sha256').update(String(body.prompt ?? ''), 'utf8').digest('hex');

    /* Порог подтверждения не отказ: задача не отменяется, а ждёт человека.
     * Принимаем только уже одобренное подтверждение того же агента с тем же
     * хешем промпта и той же суммой — иначе одобрение дешёвой задачи
     * открывало бы дорогую. */
    const approvalId = typeof body.approvalId === 'string' ? body.approvalId.trim() : '';
    let usedApproval = null;
    if (approvalId) {
      const ap = expireApprovalIfNeeded(get('SELECT * FROM approvals WHERE approvalId = ?', [approvalId]));
      if (!ap) return res.status(404).json({ error: 'unknown_approvalId', approvalId });
      if (ap.agentId !== agentIdRaw) {
        return res.status(403).json({ error: 'approval_agent_mismatch', approvalId, agentId: ap.agentId });
      }
      if (ap.status !== 'approved') {
        return res.status(409).json({ error: 'approval_not_granted', status: ap.status, approvalId });
      }
      if (ap.payloadHash !== promptHash) {
        return res.status(409).json({
          error: 'approval_payload_mismatch',
          note: 'одобрение выдано на другой промпт', approvalId,
        });
      }
      if (Number(ap.requestedTokens) !== maxTokens) {
        return res.status(409).json({
          error: 'approval_amount_mismatch',
          approvedTokens: Number(ap.requestedTokens), requestedTokens: maxTokens, approvalId,
        });
      }
      usedApproval = ap;
    }

    const limitsCheck = agentRuntime.checkTaskLimits({
      wallet: agentRow,
      maxTokens,
      spentTokensToday: Number(agentSpendOf(agentIdRaw).spentTokens || 0),
      heldTokens: agentHeldTokens(agentIdRaw),
    });

    if (!limitsCheck.ok) {
      const status = limitsCheck.reason === 'invalid_max_tokens' ? 400 : 402;
      return res.status(status).json({
        error: limitsCheck.reason,
        agentId: agentIdRaw,
        ...limitsCheck,
        limits: undefined,
        note: limitsCheck.reason === 'daily_limit_exceeded'
          ? 'дневной лимит агента исчерпан: сумма считается с учётом уже занятых задач'
          : 'задача дороже лимита на одну задачу',
      });
    }

    if (limitsCheck.needsApproval && !usedApproval) {
      const ap = createApproval({
        agentId: agentIdRaw,
        ownerAddress: agentRow.userId,
        actionId: actionIdForApproval,
        payloadHash: promptHash,
        requestedTokens: maxTokens,
        projectedTar: limitsCheck.projectedTar,
      });
      /* 202, а не 402: отказ требует действия человека, а не пополнения.
       * Ничего не списано и не зарезервировано — траты ещё нет. */
      return res.status(202).json({
        error: 'approval_required',
        note: 'сумма выше порога подтверждения: подпишите запрос ключом владельца',
        approvalId: ap.approvalId,
        status: 'pending_approval',
        agentId: agentIdRaw,
        requestedTokens: maxTokens,
        thresholdTokens: limitsCheck.thresholdTokens,
        projectedTar: ap.projectedTar,
        payloadHash: promptHash,
        expiresAt: ap.expiresAt,
        endpoints: { read: 'GET /agents/approvals?userId=…', decide: 'POST /agents/approve' },
      });
    }

    /* Одобрение одноразовое: иначе одну подпись можно было бы предъявлять
     * к каждой следующей задаче с тем же промптом и тем же объёмом. */
    if (usedApproval) {
      run(`UPDATE approvals SET status = 'expired', decidedAt = ?
            WHERE approvalId = ? AND status = 'approved'`,
        [new Date().toISOString(), usedApproval.approvalId]);
    }

    reservation = reserveAgentTokens({
      agentId: agentIdRaw,
      actionId: actionIdForApproval,
      tokens: maxTokens,
      tar: limitsCheck.projectedTar,
    });
    reserveTarHeld = reservation.created ? Number(reservation.reservedTar) || 0 : 0;
    /* Резерв отражается и на счету владельца: до сих пор balances.reservedTar
     * был мёртвым полем, и /health не мог показать занятые деньги. На ретрае
     * (created: false) повторно не начисляем — иначе занято было бы вдвое
     * больше, чем реально зарезервировано. */
    if (reservation.created) {
      run(`INSERT INTO balances (address, balanceTar, stakedTar, reservedTar, updatedAt)
           VALUES (?, 0, 0, ?, ?)
           ON CONFLICT(address) DO UPDATE SET reservedTar = reservedTar + excluded.reservedTar`,
        [clientAddress, reserveTarHeld, new Date().toISOString()]);
    }

    /* P1.1b: схемы инструментов — то, что уедет в теле задачи.
     *
     * Считаются ЗДЕСЬ, а не в цикле, потому что источник один: allowlist
     * агента. Считать в цикле значило бы ходить в БД на каждом шаге за
     * тем, что не меняется внутри задачи.
     *
     * Пустой массив — законное значение: агент без allowedTools получает
     * запрос без `tools`, и воркер не добавляет поле в Ollama. */
    const agentTools = agentRuntime.toolSchemasFor(
      parseJsonList(get('SELECT allowedTools FROM agent_registry WHERE agentId = ?', [agentIdRaw])?.allowedTools));
    agentCtx = {
      agentId: agentIdRaw,
      userId: agentRow.userId,
      maxTokens,
      actionId: actionIdForApproval,
      promptHash,
      usedApproval: usedApproval ? usedApproval.approvalId : null,
      limits: limitsCheck.limits,
      tools: agentTools,
    };
  }

  /* Снятие резерва ровно один раз: и на успешной работе, и на любой ошибке
   * ниже. Без этого брошенный резерв навсегда съел бы дневной лимит. */
  const releaseReserve = (actualTar, worked = true) => {
    if (!reservation) return;
    try {
      if (reserveTarHeld > 0) {
        run(`UPDATE balances SET reservedTar = MAX(0, reservedTar - ?), updatedAt = ?
              WHERE address = ?`, [reserveTarHeld, new Date().toISOString(), agentCtx.userId]);
        reserveTarHeld = 0;
      }
      if (reservation.state === 'held') {
        settleAgentReservation(reservation.reservationId, {
          agentId: agentCtx.agentId,
          tokens: agentCtx.maxTokens,
          tar: Number(actualTar) || 0,
          settled: Boolean(actualTar),
          worked,
        });
      }
    } catch (_e) { /* учёт не должен ломать ответ клиенту */ }
  };

  /* 3) Инференс. Три режима в порядке приоритета:
   *    worker -> external_api -> deterministic_fallback.
   *    Disk footprint нулевой: .gguf не скачиваются, зависимостей нет. */
  let result;
  let piiBlocked = false;
  /* Причина отката на шаблон, видимая клиенту. Без неё "ответ есть, но
   * модель молчит" неотличим от честной работы: source одинаковый. */
  let fallbackReason = null;
  /* Результат попытки Onion-пути. `let`, а не `var`: без объявления
   * присваивание внутри runTransport создало бы ГЛОБАЛЬНУЮ переменную, и
   * второй запрос увидел бы `onionAttempt` от первого — то есть молча пошёл
   * бы мимо Onion (флаг «уже пробовали»). Именно поэтому объявлено здесь,
   * в области видимости запроса, а не рядом с вызовом. */
  let onionAttempt = null;
  /* Метаданные Private Swarm для ответа клиенту. `let` в области видимости
   * ЗАПРОСА, а не внутри try: блок собирается в ветке воркера, а читается при
   * формировании JSON-ответа ниже. Внутри try он был бы не виден снаружи, и
   * клиент не узнал бы, состоялась ли параллель. */
  let swarmBlock = null;

  /* Один шаг транспорта: worker -> external_api -> deterministic_fallback.
   *
   * ПОЧЕМУ ЗАМЫКАНИЕ, А НЕ ОТДЕЛЬНАЯ ФУНКЦИЯ: этот блок уже умеет живой путь
   * (очередь воркера, шифрование промпта, ожидание до 30 с). Второй его
   * экземпляр разошёлся бы с первым при первой же правке — ровно поэтому
   * agent-runtime.js не содержит транспорта и принимает `infer` снаружи.
   * Здесь замыкание заодно видит modelId/tier/routing, которые считаются выше.
   *
   * `const prompt = stepPrompt` — намеренное затенение: тело шага не меняется,
   * но каждый шаг цикла получает свой промпт (наблюдение + задание).
   */
  const runTransport = async (stepPrompt) => {
    const prompt = stepPrompt;

  /* ===== 2.9) Onion-путь (опционально) =====
   *
   * Включается только явным флагом `onion: true` в теле запроса • по
   * умолчанию транспорт прежний. Почему не автоматически: Onion — это три
   * RSA-слоя и три сетевых прыжка на каждый шаг, и включать это молча для
   * всех означало бы замедлить обычный чат без спроса.
   *
   * Если клиент попросил Onion, а маршрут недоступен — отдаём причину, но
   * НЕ падаем и НЕ подменяем маршрут локальным молча: `onion.reason` говорит,
   * что именно помешало, а запрос идёт штатным путём. Молчаливый фолбэк
   * скрыл бы, что приватного маршрута не было. */
  if (body.onion === true && !onionAttempt) {
    onionAttempt = await tryOnionTransport({
      prompt,
      routeNodes: body.onionRoute || body.routeNodes,
      clientAddress: body.clientAddress || null,
      model: modelId || body.model || null,
    });
    if (onionAttempt.delivered) {
      return {
        source: 'onion_mesh',
        provider: 'home_worker',
        model: modelId || body.model || null,
        response: onionAttempt.answer,
        usage: null,
        tokensGenerated: Math.max(1, Math.floor(String(onionAttempt.answer || '').length / 4)),
        emulated: false,
      };
    }
  }

  /* Присутствие в `worker_presence` пишут опрос `/worker/poll` и WS-кадр.
   * Воркер с `--test-p2p` намеренно не делает ни того, ни другого — иначе
   * задача пришла бы не по P2P и проверка транспорта ничего бы не значила.
   * В итоге `hasActiveWorker()` про него молчит, и запрос уходил в шаблон
   * `no_workers`, хотя канал был открыт и воркер ждал работу.
   *
   * Поэтому гейт спрашивает ДВА источника: присутствие и каналы моста.
   * Спрашиваем только когда присутствия нет — лишний поход в сокет на
   * каждом запросе задерживал бы обычный путь без причины. */
  const activeNow = hasActiveWorker();
  const p2pChannelsForGate = activeNow || !P2P_TASK_ROUTING ? [] : await p2pTaskChannels();
  const dispatchSource = dispatchGate.describeWorkerSources({
    activeWorkers: activeNow,
    p2pChannels: p2pChannelsForGate,
  });

  if (dispatchGate.hasWorkerSource({ activeWorkers: activeNow, p2pChannels: p2pChannelsForGate })) {
    if (dispatchSource === 'p2p') {
      console.log(`[dispatch] присутствия нет, но каналов ${p2pChannelsForGate.length} — пробую P2P`);
    }
    // Режим A: домашний узел забирает задачу и присылает результат.
    try {
      /* ===== Private Swarm (2.18.0) =====
       * Две задачи на ОДИН промпт, двум РАЗНЫМ воркерам, параллельно. Первый
       * успешный ответ уходит клиенту, вторая задача снимается.
       *
       * Почему две задачи, а не одна с двумя адресатами. `ingestWorkerResult`
       * принимает результат только от того адреса, что записан в
       * `worker_tasks.workerAddress`: одна строка = один владелец. Отправить
       * одну задачу двоим значило бы, что второй получит 409 и работа
       * пропадёт впустую.
       *
       * Почему это не двойная оплата. `ingestWorkerResult` только СОХРАНЯЕТ
       * ответ; деньги начисляет `recordWork` ниже, ОДИН раз, и адрес берётся
       * у победителя. Проигравший не получает ничего — его ответ не был
       * использован. Цена — потраченное им время, а не деньги клиента.
       *
       * Почему «первый ответ», а не консенсус. Сверять два текста на
       * совпадение бессмысленно: две разные модели никогда не дадут
       * побайтово равный ответ, и «консенсус» превратился бы в лотерею.
       * Здесь заявлена ровно та гарантия, которую код выполняет: отказ
       * одного узла не роняет запрос, пока жив второй. */
      if (body.swarm === true) {
        /* Пара берётся из ДВУХ источников, а не только из WS-реестра.
         *
         * Почему. `pickLeastBusy` перебирает `this.workers`, а туда попадает
         * лишь воркер с ОТКРЫТЫМ сокетом `/p2p/worker`. Воркер, у которого
         * WS не поднялся (штатный откат «работаю на опросе»), в реестре
         * отсутствует, хотя получает задачи опросом и по libp2p. Рой,
         * смотрящий только в `this.workers`, с двумя живыми узлами ответил бы
         * `need_two_workers` — то есть «сеть не умеет рой» при живой сети.
         *
         * Порядок: сначала WS по загрузке, потом P2P-каналы. Повтор адреса
         * отсекает `pickSwarmPair`: две руки на один ПК — не параллель. */
        const wsOrdered = [];
        const taken = new Set();
        for (let i = 0; i < 16; i++) {
          const a = wsInbound.pickLeastBusy(tier, taken);
          if (!a || taken.has(a)) break;
          taken.add(a);
          wsOrdered.push(a);
        }
        let p2pAddrs = [];
        if (P2P_TASK_ROUTING) {
          try {
            p2pAddrs = (await p2pTaskChannels()).map((c) => c.address);
          } catch (_e) { p2pAddrs = []; }
        }
        const pair = channelPick.pickSwarmPair(wsOrdered, p2pAddrs);
        const first = pair[0] || null;
        const second = pair[1] || null;
        /* Режим роя объявлен ЗДЕСЬ, а не внутри проверки пары, и это не
         * стилистика. Блок «swarm не состоялся» ниже читает `swarmMode`,
         * чтобы назвать причину (`need_two_workers` против
         * `both_answers_empty`) — а он лежит СНАРУЖИ проверки пары.
         * Объявление внутри дало бы ReferenceError именно в случае
         * «воркеров меньше двух», то есть на самом частом пути. Ловится
         * не `node --check` (тот видит только синтаксис), а тестами 47.0
         * и 47.1 — они ходят с 0 и 1 воркером. */
        const swarmMode = String(body.swarmMode || '').toLowerCase() === 'synthesis'
          ? 'synthesis'
          : 'race';
        /* Итог сравнения двух ответов. `null` означает «сравнения не было»:
         * гонка, или пара не нашлась, или обе ветки упали. */
        let synthesis = null;
        /* Пара нужна НАСТОЯЩАЯ: два разных адреса. Один воркер, получивший
         * две задачи, — это не параллель, а очередь на одном ПК. */
        if (first && second && first !== second) {
          /* Модели под две ветки. Две разные из каталога, если он даёт пару;
           * иначе обе ветки на одной модели — разные УЗЛЫ всё равно дают
           * независимость от падения одного ПК. */
          let modelsForSwarm = [];
          try {
            const rows = all(`SELECT modelId, tier, isAvailable, isFree, strengths
              FROM model_registry ORDER BY tier, modelId`);
            modelsForSwarm = selectSwarmModels(rows, classifyDomain(prompt), 2);
          } catch (_e) { modelsForSwarm = []; }
          const swarmModelIds = modelsForSwarm.map(m => m.modelId).filter(Boolean);
          const fallbackModel = modelId || body.model || null;

          const taskIds = [];
          const arm = (addr, modelForArm) => enqueueWorkerTask({
            prompt,
            messages: history,
            canonicalPrompt,
            /* P1.1b: схемы инструментов едут в каждую руку роя отдельно:
             * обе руки — один агент, и одна без `tools` дала бы ответ,
             * собранный без инструментов, а другая — с ними. */
            tools: agentCtx ? agentCtx.tools : null,
            model: modelForArm || fallbackModel,
            tier,
            workerAddress: addr,
            forceWsAddr: addr,
            /* Потолок обеих рук — из запроса клиента. Без него каждая рука
             * получала глобальный 8192, и оплата шла по нему, а не по
             * заказу: тот же дефект, что и в одиночной ветке. */
            maxTokens,
            onEnqueued: (tid) => taskIds.push(tid),
          }).then(res => ({ ok: true, res, addr, taskId: res.taskId }))
            .catch(err => ({ ok: false, err, addr }));

          const p1 = arm(first, swarmModelIds[0]);
          const p2 = arm(second, swarmModelIds[1]);

          /* ===== Режим роя (2.19.1) =====
           *
           * `race` (по умолчанию) — первый успешный ответ, как в 2.18.0.
           * `synthesis` — ждём ОБА ответа и выбираем лучший.
           *
           * ПОЧЕМУ СИНТЕЗ НЕ ВКЛЮЧЁН ПО УМОЛЧАНИЮ. Он меняет не только
           * качество, но и время ответа: запрос ждёт самую МЕДЛЕННУЮ ветку, а
           * не самую быструю. Молчаливое включение сделало бы каждый роевой
           * запрос вдвое дольше без согласия вызывающего — это цена, которую
           * должен выбирать клиент, а не сервер за него.
           *
           * ПРИЁМКА 47.3 ТРЕБУЕТ ГОНКУ: там отвечает только один воркер, и
           * запрос обязан завершиться, не дожидаясь второго. Поэтому
           * умолчание — `race`: иначе тест повис бы на TTL. */
          /* Отказ одной ветки не должен ронять Promise.all: приводим оба
           * исхода к значениям. Иначе `synthesis` падал бы на первой же
           * ошибке воркера, хотя вторая ветка жива. */
          const settledArm = (p) => p.then(v => v, v => v);

          let winner = null;

          if (swarmMode === 'synthesis') {
            /* Ждём ОБЕ ветки. Каждая уже ограничена TTL задачи, поэтому
             * отдельный таймер здесь не нужен: зависание невозможно. */
            const both = await Promise.all([settledArm(p1), settledArm(p2)]);
            const okArms = both.filter(a => a && a.ok);

            if (okArms.length === 1) {
              /* Вторая упала — возвращаем живую. Это правило 3 из директивы
               * и оно же поведение гонки: отказ одного узла не роняет запрос. */
              winner = okArms[0];
              synthesis = {
                mode: 'synthesis',
                pick: okArms[0].addr === first ? 'first' : 'second',
                reason: 'one_arm_failed',
                similarity: null,
              };
            } else if (okArms.length === 2) {
              const decision = swarmSynth.synthesize(
                okArms[0].res && okArms[0].res.response,
                okArms[1].res && okArms[1].res.response,
              );
              /* `pick: null` — оба ответа пустые. Тогда брать нечего, и это
               * честнее показать как есть, чем выбрать «первый пустой». */
              const idx = decision.pick === 'second' ? 1 : 0;
              winner = decision.pick ? okArms[idx] : null;
              synthesis = {
                mode: 'synthesis',
                pick: decision.pick,
                reason: decision.reason,
                similarity: decision.similarity,
                lengths: decision.lengths,
                syntax: decision.syntax,
              };
            }
            /* okArms.length === 0 — обе упали; winner остаётся null и ниже
             * сработает общая ветка «swarm не состоялся». */
          } else {
            /* Ждём первую УСПЕШНУЮ ветку. `Promise.any` здесь не годится: он
             * отвергает запрос только когда упали ОБЕ, и мы не узнаём, какая
             * именно победила, — а снять надо именно проигравшую. */
            winner = await new Promise((resolve) => {
              let settled = false;
              let failed = 0;
              const settle = (v) => {
                if (settled) return;
                if (v && v.ok) { settled = true; resolve(v); return; }
                failed += 1;
                if (failed >= 2) { settled = true; resolve(null); }
              };
              p1.then(settle, settle);
              p2.then(settle, settle);
            });
          }

          if (winner) {
            /* Снимаем проигравшую задачу ТОЛЬКО в режиме гонки. В синтезе
             * второго ответа нельзя назвать проигравшим: он был прочитан
             * и взвешен при выборе, его воркер работу выполнил. Отправлять
             * его в `cancelled` значило бы записать в отчёт «задача снята,
             * результат не понадобился» — прямая неправда.
             *
             * В гонке снятие нужно, и вот почему: там ответ проигравшего
             * не читается вообще, а его воркер всё ещё считает — пусть
             * освободит слот. `cancelled` — отдельный статус, чтобы в
             * отчёте было видно «снята swarm», а не «умерла по TTL». */
            const loserIds = swarmMode === 'synthesis'
              ? []
              : taskIds.filter(tid => tid !== winner.taskId);
            /* Кому именно уйдёт CANCEL: адрес проигравшего известен заранее
             * (в ветках он `second`/`first`), но надёжнее взять его из
             * строки задачи: после requeue адрес мог смениться, и кадр,
             * отправленный «тому, кого мы выбирали», ушёл бы не туда. */
            const cancelledAddrs = [];
            for (const tid of loserIds) {
              try {
                const row = get('SELECT workerAddress, status FROM worker_tasks WHERE taskId = ?', [tid]);
                run(`UPDATE worker_tasks SET status = 'cancelled', finishedAt = ?
                     WHERE taskId = ? AND status IN ('pending', 'claimed')`, [Date.now(), tid]);
                workerTaskKeys.delete(tid);
                /* Кадр — ПОСЛЕ снятия строки. Порядок обратный дал бы окно,
                 * в котором воркер успевает прислать результат по уже
                 * отменённой задаче и получить 409; это не ошибка, но
                 * лишний отказ в его логе. */
                if (row && row.status === 'claimed' && row.workerAddress) {
                  const loserAddr = String(row.workerAddress).toLowerCase();
                  /* Сначала WS: это дешёвый путь и он есть у большинства
                   * воркеров. P2P — ТОЛЬКО ЕСЛИ WS КАДР НЕ УШЁЛ.
                   *
                   * Почему не оба сразу: два кадра об одном и том же
                   * (`type:'CANCEL'` и `action:'cancel'`) пришли бы на один
                   * ПК разными путями, и воркер записал бы две отмены на
                   * одну задачу. Вреда нет, но в отчёте «cancelledWorkers»
                   * показывал бы двух адресатов там, где воркер один. */
                  let sent = wsInbound.cancelTask(row.workerAddress, tid, 'swarm_loser');
                  if (!sent) {
                    /* Отменять по P2P имеет смысл только если у воркера нет
                     * живого сокета: при закрытом WS это единственный путь,
                     * по которому сигнал вообще может дойти. */
                    const r = await p2pBridge.cancel(
                      { taskId: tid, address: loserAddr, reason: 'swarm_loser' },
                      { timeoutMs: 1500 },
                    ).catch(() => null);
                    sent = Boolean(r && r.ok && Array.isArray(r.cancelled)
                      && r.cancelled.includes(loserAddr));
                  }
                  /* В список — только реально отправленные. Раньше адрес
                   * писался независимо от исхода, и «ушло» было обещанием
                   * там, где доказательства не было. */
                  if (sent) cancelledAddrs.push(loserAddr);
                }
              } catch (_e) { /* снятие не должно ломать уже полученный ответ */ }
            }
            const w = winner.res;
            result = {
              source: 'live_llm',
              provider: 'home_worker',
              model: w.model || null,
              response: w.response,
              usage: w.usage || null,
              /* Целостность промпта (2.23.3). Переносится из ответа задачи
               * в объект ответа: без этой строки флаг умирал здесь, и
               * /inference отдавал null при уже состоявшейся сверке. */
              promptHashVerified: w.promptHashVerified === undefined ? null : w.promptHashVerified,
              tokensGenerated: Math.max(1, Math.floor(Number(w.tokensGenerated) || 1)),
              /* P1.1b: вызовы от модели едут из результата задачи в объект
               * шага. Без этой строки цепочка рвётся здесь: воркер прислал
               * `tool_calls`, сервер сохранил их в БД, а цикл увидел пусто и
               * остановился как «модель ничего не просила». */
              toolCalls: Array.isArray(w.toolCalls) ? w.toolCalls : [],
              emulated: false,
              workerTaskId: w.taskId,
              /* Тот же перенос, что и в одиночной ветке: транспорт обязан
               * доехать до чека и в роевом ответе. */
              dispatchedVia: w.dispatchedVia || null,
            };
            /* Оплата — победителю, один раз. Это единственное место, где
             * адрес переписывается на фактического исполнителя. */
            if (w.workerAddress) workerAddress = w.workerAddress;
            if (w.source === 'deterministic_fallback') {
              fallbackReason = w.error || 'model_unavailable';
              /* source описывает ПРОИСХОЖДЕНИЕ ответа, а не транспорт. Раньше
               * менялся только emulated, и имя оставалось 'live_llm': любой
               * GROUP BY source завышал живую генерацию — 80 «живых» против
               * 43 настоящих. */
              result.source = 'deterministic_fallback';
              result.emulated = true;
              result.warning = w.error === 'OLLAMA_NOT_RUNNING'
                ? 'Ollama не запущена на ПК воркера — запустите её или выберите «Свой ключ»'
                : 'Воркер подключён, но модель на его ПК не загружена — ответ собран шаблоном воркера';
            }
            swarmBlock = {
              enabled: true,
              parallel: true,
              requested: true,
              /* Режим, в котором рой реально работал. Без него клиент не
               * отличит гонку от синтеза: в обоих случаях `parallel: true`
               * и два воркера, а поведение и время ответа разные. */
              mode: swarmMode,
              workers: [first, second],
              winnerWorker: winner.addr,
              winnerTaskId: winner.taskId,
              loserTaskIds: loserIds,
              cancelled: loserIds.length,
              /* Кому реально ушёл CANCEL. Меньше `cancelled` значит «воркер
               * уже закрыл сокет или задачу забирали по poll» — факт,
               * который иначе выглядел бы как «отмена не работает». */
              cancelledWorkers: cancelledAddrs,
              /* Обоснование выбора — только в синтезе. В гонке обоснования
               * нет: там победило время, а не качество. */
              synthesis,
              models: swarmModelIds.length ? swarmModelIds.slice(0, 2) : [fallbackModel],
            };
          }
        }

        /* Пара не нашлась или обе ветки упали — swarm не состоялся. Запрос
         * при этом не роняем: идём обычным путём и честно говорим, почему
         * параллели не было. Молчаливая подмена на одну задачу выглядела бы
         * как работающий swarm в отчёте. */
        if (!swarmBlock) {
          /* Три разные причины, а не одна «не вышло». В синтезе возможен
           * случай, которого в гонке нет: ОБЕ ветки ответили успешно, но
           * текстом из одних пробелов — `synthesize` вернул `pick: null`.
           * Назвать это `all_swarm_arms_failed` значило бы соврать про
           * причину: воркеры не падали, они ответили пусто. Тот, кто
           * разбирается по логу, ищет разные вещи. */
          const bothEmptied = swarmMode === 'synthesis'
            && synthesis && synthesis.reason === 'both_empty';
          swarmBlock = {
            enabled: false,
            requested: true,
            mode: swarmMode,
            reason: bothEmptied
              ? 'both_answers_empty'
              : ((first && second && first !== second)
                ? 'all_swarm_arms_failed'
                : 'need_two_workers'),
          };
        }
      }

      if (!result) {

      /* modelId имеет приоритет над body.model: клиент назвал модель из
       * каталога, и воркер должен получить именно её имя, а не свободную
       * строку. Иначе выбор из реестра ничего бы не значил.
       *
       * Комментарий здесь был правдой, а код — нет: стояло `body.model ||
       * modelId`, то есть свободная строка перебивала выбор из каталога.
       * Порядок восстановлен, и на нём держится приёмочный тест «два разных
       * modelId дают два разных model в ответе». */
      /* Адрес передаётся обязательно: именно он становится intendedWorker, и
       * по нему /worker/poll решает, кому строку отдавать. Без него задача
       * снова окажется «ничьей» и достанется первому спросившему.
       *
       * maxTokens обязателен так же: без него строка получала глобальный
       * потолок (8192), и воркер мог заявить награду за 8192 токена на
       * задачу, которую клиент ограничил 32-мя. Проверка ниже берёт это
       * число из строки как потолок оплаты — значит, не передав его здесь,
       * мы теряем весь смысл потолка. */
      const w = await enqueueWorkerTask({
        prompt,
        messages: history,
        canonicalPrompt,
        tools: agentCtx ? agentCtx.tools : null,
        model: modelId || body.model || null, tier, workerAddress, maxTokens,
        /* Клиент подписал запрос ПОД этого воркера — задача не переносится
         * на другого при потере узла (2.29.30, пункт 4). Подпись содержит
         * адрес, и на другом адресе она заведомо не сойдётся. */
        signedBound: Boolean(sig.present && sig.valid),
      });
      result = {
        source: 'live_llm',
        provider: 'home_worker',
        model: w.model || null,
        response: w.response,
        usage: w.usage || null,
        /* То же, что и в ветке роя: флаг сверки хеша обязан доехать до
         * recordWork и до ответа клиенту. */
        promptHashVerified: w.promptHashVerified === undefined ? null : w.promptHashVerified,
        tokensGenerated: Math.max(1, Math.floor(Number(w.tokensGenerated) || 1)),
        /* P1.1b: вызовы от модели — тот же перенос, что и в ветке роя. */
        toolCalls: Array.isArray(w.toolCalls) ? w.toolCalls : [],
        emulated: false,
        workerTaskId: w.taskId,
        /* Транспорт доставки — из строки задачи ('ws' | 'p2p' | 'poll').
         * Без переноса здесь он умирал на этом объекте, и чек выпускался
         * без доказательства транспорта: в work_receipts.dispatchedVia
         * оставался NULL у всех 812 чеков, хотя worker_tasks знал правду. */
        dispatchedVia: w.dispatchedVia || null,
      };
      // Оплата уходит тому воркеру, который реально считал.
      if (w.workerAddress) workerAddress = w.workerAddress;
      /* Воркер подключён, но модель на его ПК не загружена: он честно прислал
       * свой шаблон. Считать это работой модели нельзя, и молчать об этом
       * тоже — иначе пользователь видит "живой воркер" с пустым смыслом. */
      if (w.source === 'deterministic_fallback') {
        /* Воркер назвал причину — отдаём её как есть (OLLAMA_NOT_RUNNING).
         * Причина различима в PWA: «запустите Ollama» и «модель не
         * загружена» лечатся разными действиями, и общий код заставлял бы
         * человека угадывать. Неизвестная причина — model_unavailable. */
        fallbackReason = w.error || 'model_unavailable';
        /* Тот же дефект, что и в ветке роя: имя источника обязано меняться
         * вместе с emulated, иначе одиночный путь продолжает врать. */
        result.source = 'deterministic_fallback';
        result.emulated = true;
        result.warning = w.error === 'OLLAMA_NOT_RUNNING'
          ? 'Ollama не запущена на ПК воркера — запустите её или выберите «Свой ключ»'
          : 'Воркер подключён, но модель на его ПК не загружена — ответ собран шаблоном воркера';
      }
      }
    } catch (e) {
      /* Таймаут отделён от прочих сбоёв: "модель думала слишком долго" и
       * "воркер отказал" лечатся разными действиями. */
      fallbackReason = /worker timeout/i.test(e.message) ? 'worker_timeout' : 'worker_error';
      result = LLM.deterministicFallback(prompt, `worker: ${e.message}`);
    }
  } else if (LLM.externalConfigured()) {
    // Режим B: внешний OpenAI-совместимый endpoint.
    // PII-фильтр обязателен ДО выхода в сеть: иначе фича молча нарушает
    // обещание манифеста «никто не читает ваши мысли».
    //
    // Гибридная проверка (Фаза 2.5): структурный regex ловит телефон/email/карту,
    // ONNX NER ловит имена. Итог — минимум из двух уверенностей.
    const pii = await piiClassifier.classify(prompt);
    if (pii.blocked) {
      piiBlocked = true;
      LLM.notePiiBlock();
      result = LLM.deterministicFallback(prompt, 'pii_blocked');
      result.pii_blocked = true;
      result.pii_matches = pii.matches;
      result.pii_entities = pii.entities;
      result.pii_confidence = pii.confidence;
      result.pii_reason = pii.reason;
    } else {
      try {
        const e = LLM.env();
        result = await LLM.callExternal({ prompt, url: e.url, apiKey: e.key, model: body.model || e.model });
      } catch (err) {
        fallbackReason = 'external_api_error';
        result = LLM.deterministicFallback(prompt, `external_api: ${err.message}`);
      }
    }
  } else {
    // Режим C: детерминированный ответ. Честно помечен, не «умная эмуляция».
    fallbackReason = 'no_workers';
    result = LLM.deterministicFallback(prompt, null);
  }

    /* Снимок, а не сам объект: следующий шаг цикла перезапишет `result`, а
     * вызывающему нужен ответ именно этого шага. */
    return result;
  };

  /* ===== 3.5) Агентский цикл (Волна 6) =====
   *
   * ПОЧЕМУ ЦИКЛ ЗДЕСЬ, А НЕ В agent-runtime.js: модуль уже содержит цикл
   * Think→Act→Observe, но не содержит транспорта — он принимает `infer`
   * снаружи (см. шапку agent-runtime.js). Проводка транспорта в цикл — это
   * ровно то, чего не хватало: до Волны 6 /inference вообще не вызывал
   * runAgent, и агент не работал end-to-end.
   *
   * infer получает `runTransport`: тот же живой путь (воркер → внешний API →
   * шаблон), что и без агента. Второй транспорт разошёлся бы с первым.
   *
   * ЧЕСТНОЕ ОГРАНИЧЕНИЕ: воркер пока не порождает toolCalls, поэтому на
   * стенде цикл почти всегда завершается за одну итерацию. Шаги при этом
   * реальные — их число и токены видны в ответе (agent.steps).
   */
  let agentTrace = null;
  /* Реально исполненные в цикле вызовы. Отдельно от body.toolCalls: те —
   * ДЕКЛАРАЦИЯ клиента, эти — ФАКТ исполнения. Списывать надо и то, и
   * другое, но смешать их в одну переменную значило бы потерять разницу
   * между «клиент заявил» и «сервер выполнил». */
  let executedToolCalls = [];
  if (agentCtx) {
    /* Источник данных для ledger_query. Функции, а не готовый снимок: снимок
     * устарел бы между шагами, а чтение внутри шага видит то же состояние,
     * что и ручки /summary, /health, /epoch. Ни одна ветка не пишет. */
    const toolLedgerSource = {
      summary: () => {
        const t = ledger.totals();
        return {
          receipts: Number(t.receipts) || 0,
          cwu: Number(t.cwu) || 0,
          rewardTar: Number(t.rewardTar ?? t.reward) || 0,
          feeGrossTar: Number(t.feeGross) || 0,
          burnTar: Number(t.burn) || 0,
          treasuryTar: Number(t.treasury) || 0,
          royaltyTar: Number(t.royalty) || 0,
        };
      },
      health: () => ({
        status: 'ok',
        buildVersion: BUILD_VERSION,
        schemaVersion: SCHEMA_VERSION,
        timestamp: Date.now(),
      }),
      epoch: (index) => {
        const epoch = Number.isFinite(Number(index)) ? Number(index) : epochIndex();
        const emissionTar = epochEmission(epoch);
        const st = epochState(dbx, epoch, emissionTar);
        return {
          index: epoch,
          emissionTar: Number(emissionTar.toFixed(6)),
          releasedTar: releasedFor(epoch, emissionTar),
          distributedTar: Number(st.distributedTar.toFixed(6)),
        };
      },
      receipt: (id) => {
        const r = ledger.getCumulativeReceipt(String(id));
        return r ? { ...r, verified: ledger.verify(r).signatureValid } : { error: 'receipt_not_found', id };
      },
    };

    agentTrace = await agentRuntime.runAgent({
      agentId: agentCtx.agentId,
      prompt,
      maxTokens: agentCtx.maxTokens,
      infer: async (stepPrompt) => {
        const stepResult = await runTransport(stepPrompt);
        const text = String(stepResult?.response ?? '');
        /* Два источника вызовов, и оба настоящие: структурные toolCalls от
         * воркера (если он их отдаст) и явный маркер в тексте. Свободный
         * текст не разбираем — см. parseToolRequests. */
        const requested = agentRuntime.parseToolRequests(text);
        /* P1.1b: структурные вызовы от модели. Приходят в двух формах —
         * Ollama (`{function:{name, arguments}}`) и наша (`{toolId, args}`),
         * плюс `arguments` строкой у OpenAI-совместимых. Нормализация одна
         * на все три — та же функция, что у приёма результата, иначе воркер
         * и сервер понимали бы форму по-разному. */
        const structural = agentRuntime.normalizeToolCalls(stepResult?.toolCalls);
        return {
          response: text,
          tokens: Math.max(1, Math.floor(Number(stepResult?.tokensGenerated) || 1)),
          toolCalls: [...structural, ...requested],
        };
      },
      /* Политика проверяется здесь, ДО исполнения: то же правило, что и у
       * декларации, иначе модель обошла бы allowlist, просто попросив
       * инструмент в тексте. Отказ возвращается наблюдением, а не бросается
       * наружу: цикл должен увидеть причину и продолжить без инструмента. */
      onToolCall: async (call) => {
        const catalog = all(`SELECT toolId, costPerCallTar, isAvailable FROM tool_registry`);
        const agent = get('SELECT allowedTools FROM agent_registry WHERE agentId = ?', [agentCtx.agentId]);
        const verdict = agentRuntime.checkToolCall({
          toolId: call?.toolId,
          allowedTools: parseJsonList(agent?.allowedTools),
          tools: catalog,
          callsSoFar: executedToolCalls.length,
        });
        if (!verdict.ok) {
          recordAgentToolCall({
            agentId: agentCtx.agentId,
            actionId: agentCtx.actionId,
            toolId: call?.toolId ?? null,
            args: call?.args ?? null,
            ok: false,
            reason: verdict.reason,
            costTar: 0,
            source: 'policy',
          });
          return { ok: false, refused: true, ...verdict, note: 'вызов отклонён политикой, не исполнялся' };
        }
        /* Таймаут на вызов (P1.1b). Инструменты сейчас синхронные, но
         * python_executor будет удалённым; ограничение ставится ДО того,
         * как он появится, иначе первая же медленная реализация повесит
         * цикл на неопределённое время. */
        const startedCall = Date.now();
        const callResult = await agentRuntime.withTimeout(
          agentRuntime.runToolCall({
            toolId: verdict.toolId,
            args: call?.args,
            ledgerSource: toolLedgerSource,
          }),
          CONFIG.AGENT_TOOL_TIMEOUT_MS,
          verdict.toolId,
        );
        const tookMs = Date.now() - startedCall;
        /* Аудит — ДО возврата: если цикл упадёт сразу после вызова,
         * след вызова должен остаться. Пишется и отказ, и успех: иначе
         * нельзя ответить на «почему агент ничего не сделал». */
        recordAgentToolCall({
          agentId: agentCtx.agentId,
          actionId: agentCtx.actionId,
          toolId: verdict.toolId,
          args: call?.args ?? null,
          ok: callResult?.ok !== false,
          reason: callResult?.reason ?? null,
          costTar: verdict.costTar,
          tookMs,
          source: 'model',
        });
        executedToolCalls.push(verdict);
        return callResult;
      },
    });

    /* Ответ клиенту — последний шаг: именно он отвечает на задачу, а
     * промежуточные реплики нужны только как лог. */
    const lastStep = agentTrace.steps[agentTrace.steps.length - 1];
    if (lastStep) {
      /* Служебные маркеры `[[tool:...]]` вырезаются: пользователю незачем
       * видеть протокол вызова. Вырезаются только Распознанные маркеры —
       * кривой маркер останется видимым, чтобы ошибка не исчезла молча. */
      result = { ...result, response: agentRuntime.stripToolRequests(lastStep.response) };
    } else {
      /* Цикл не сделал ни шага (нулевой бюджет или лимит итераций 0).
       * Без этой ветки `result` остался бы undefined, и следующий доступ
       * к result.response уронил бы запрос в 500. Причина честная. */
      result = LLM.deterministicFallback(prompt, agentTrace.stopReason);
      fallbackReason = fallbackReason || agentTrace.stopReason;
    }
  } else {
    /* Присваивание обязательно, а не «вызов ради побочного эффекта»:
     * runTransport возвращает ответ шага (ветка Onion — свой объект, остальные —
     * `result`). Без присваивания результат выбрасывался, `result` оставался
     * undefined, и следующий же доступ `result.tokensGenerated` ронял запрос
     * в 500 — что и случилось с onion: true на проде 29.10. */
    result = await runTransport(prompt);
  }

  /* Токены считаются по сумме шагов, а не по последнему: оплата за работу —
   * это всё, что модель сгенерировала за цикл, а не только финальная реплика.
   * При одной итерации сумма совпадает с прежним поведением. */
  const tokensGenerated = agentTrace
    ? Math.max(1, Math.floor(Number(agentTrace.spentTokens) || 0))
    : Math.max(1, Math.floor(Number(result.tokensGenerated) || 0));

  // 4) Начисление: тот же путь, что и POST /work — расхождений быть не может.
  const outcome = recordWork({
    workerAddress, clientAddress, tokens: tokensGenerated,
    tier, adapterId, response: result.response || `[emulated:${tokensGenerated} tokens]`,
    /* Целостность промпта (2.23.3). Приходит из строки задачи воркера:
     * true/false — сверка была, null — задача старше механизма или ответ
     * получен без воркера (Tier 6 / шаблон). Прямой POST /work этого поля
     * не передаёт вообще, и там проверка неприменима: сервер не отправлял
     * никакого промпта, сверять не с чем. */
    promptHashVerified: result.promptHashVerified === undefined ? null : result.promptHashVerified,
    /* Транспорт, которым задача фактически ушла воркеру ('ws' | 'p2p' |
     * 'poll'). Пишется в чек как доказательство: до этой версии поле
     * заполнял только /p2p/settle, а HTTP-путь терял его по дороге, и по
     * чеку нельзя было отличить P2P от WS. null — задача без воркера
     * (шаблон/облако) или строка старше учёта. */
    dispatchedVia: result.dispatchedVia || null,
    /* Оплата из внутреннего баланса TAR идёт по ставке 2% вместо 5%.
     *
     * Условие строгое: клиент назван, платёж проходит через его баланс, и
     * он явно выбрал TAR_UTILITY. Без clientAddress списывать не с кого, и
     * льготная ставка была бы скидкой в никуда — тогда режим не включается
     * и остаётся обычная ставка. */
    paymentMode: paymentMethod === 'TAR' && clientAddress
      ? (String(body.paymentMode || '').toUpperCase() === 'TAR_UTILITY' ? 'TAR_UTILITY' : null)
      : null,
    /* Анонимный первый запрос: кошелёк создал СЕРВЕР (`clientProvisioned`),
     * а не клиент. Денег в нём нет по определению, поэтому требование оплаты
     * вернуло бы 402 на первый же запрос из PWA. Ответ при этом отдаётся,
     * но воркеру ничего не начисляется: строка 9618 — ответ, не эмиссия.
     *
     * Явно названный клиент (PWA передаёт свой адрес) идёт по строгому пути:
     * его кошелёк может быть пуст — и тогда он получит 402, что честно. */
    allowUnpaid: clientProvisioned === true,
  });

  /* В лог НЕ пишется текст ответа. Он содержит эхо промпта (шаблон стенда
   * повторяет запрос), и именно так закрытая в очереди строка утекала бы в
   * журнал. Для аудита достаточно хеша и длины: они доказывают, что ответ был
   * и что он не менялся, но не раскрывают содержание. */
  const loggedResult = { ...result, response: undefined };
  delete loggedResult.response;
  loggedResult.responseSha256 = crypto.createHash('sha256')
    .update(String(result.response ?? ''), 'utf8').digest('hex');
  loggedResult.responseChars = String(result.response ?? '').length;
  run('INSERT INTO inferenceLogs (workerAddress, tokensGenerated, adapterId, source, emulated, resultJson) VALUES (?, ?, ?, ?, ?, ?)',
    [workerAddress, tokensGenerated, adapterId, result.source, result.emulated ? 1 : 0,
      JSON.stringify({ ...loggedResult, receiptSeq: outcome.receipt ? outcome.receipt.seq : null,
        queued: Boolean(outcome.queued), rejected: Boolean(outcome.rejected),
        reason: outcome.reason ?? null,
        pendingWork: outcome.pending_work ?? null })]);

  /* Короткий ответ модели не даёт чека сам по себе: токены накоплены.
   * Поля receipt/breakdown/conservation при этом остаются null, а не
   * выбрасываются — клиент видит разницу между «начислено» и «в очереди». */
  const queuedBlock = outcome.queued
    ? { queued: true, reason: outcome.reason, pending_work: outcome.pending_work, threshold: outcome.threshold }
    : {};
  /* Провал качества виден явно: без этого inference вернул бы 200 с пустым
   * чеком, и клиент не отличил бы отказ от нулевой выплаты. */
  const rejectedBlock = outcome.rejected
    ? { rejected: true, reason: outcome.reason, quality: outcome.quality }
    : {};

  /* Флаг обучения — решение, а не справка. Источник: model_registry.allowsTraining
   * выбранной модели. Три состояния, а не два:
   *   true  — модель разрешает обучение на своих выходах
   *   false — модель запрещает (proprietary), даже при opt-in пользователя
   *   null  — модель не выбрана явно, то есть какая модель ответила — неизвестно;
   *           считать это согласием было бы выдумкой.
   * Сам по себе флаг ничего не собирает и не копирует: дистилляция — Фаза 2.5. */
  const trainingAllowed = modelRow ? Number(modelRow.allowsTraining) === 1 : null;

  /* Подсказка домена и модели. ВЫЧИСЛЯЕТСЯ, НО НЕ МЕНЯЕТ ВЫБОР воркера:
   * локальный воркер объявляет одну модель в /worker/status, поэтому выбор
   * по реестру ничего бы не изменил — задача всё равно ушла бы тому же ПК
   * с той же моделью. Подсказка полезна клиенту и понадобится, когда воркер
   * научится объявлять список моделей. Пока — только ответ, не поведение. */
  const domain = classifyDomain(prompt);
  const suggested = modelId ? null : selectModel(
    all('SELECT modelId, provider, tier, isFree, isAvailable, strengths FROM model_registry'),
    domain,
  );

  /* ===== Учёт расхода агента =====
   * Резерв снимается ВСЕГДА и ровно один раз: если этого не сделать,
   * брошенный резерв навсегда съест дневной лимит, и агент «закончится»
   * без единой траты.
   *
   * Списываем не maxTokens, а фактическую работу: γ=0 значит «работы не
   * было», и записывать её в расход значило бы отнимать лимит за пустоту.
   * Поэтому actualTar = 0 при провале качества → резерв освобождается, а не
   * тратится. */
  let agentBlock = null;
  let toolCharges = [];
  if (agentCtx) {
    /* Заявленные вызовы инструментов. Проверяются ДО начисления: неизвестный
     * или запрещённый инструмент не должен ни списывать деньги, ни попадать
     * в леджер. Ограничение, которое нельзя замалчивать: это проверка
     * ДЕКЛАРАЦИИ — сервер не докажет, что инструмент действительно вызывался. */
    const declared = Array.isArray(body.toolCalls) ? body.toolCalls : [];
    if (declared.length) {
      const catalog = all(`SELECT toolId, costPerCallTar, isAvailable FROM tool_registry`);
      const agent = get('SELECT allowedTools FROM agent_registry WHERE agentId = ?', [agentCtx.agentId]);
      const allowed = parseJsonList(agent?.allowedTools);
      let accepted = 0;
      for (const call of declared) {
        const verdict = agentRuntime.checkToolCall({
          toolId: call?.toolId,
          allowedTools: allowed,
          tools: catalog,
          callsSoFar: accepted,
        });
        if (!verdict.ok) {
          /* До любого списания: резерв освобождается, деньги не двигаются. */
          releaseReserve(0);
          return res.status(400).json({
            error: verdict.reason,
            ...verdict,
            agentId: agentCtx.agentId,
            note: 'вызов инструмента отклонён до начисления: ничего не списано',
          });
        }
        toolCharges.push(verdict);
        accepted++;
      }
    }

    /* Фактически исполненные в цикле вызовы. Отдельный список, потому что это
     * ДРУГОЙ факт, чем декларация клиента: `executedToolCalls` заполняется
     * только тем, что сервер реально выполнил.
     *
     * ДВОЙНОГО СПИСАНИЯ НЕТ ПО ПОСТРОЕНИЮ. Считаем по инструменту максимум из
     * двух чисел, а не сумму: клиент мог заявить `calculator` в теле и модель
     * могла вызвать его же в цикле — это один и тот же вызов, и брать за него
     * дважды значило бы штрафовать за честную декларацию. Если исполнено
     * больше, чем заявлено, разница оплачивается: она не была в резерве. */
    if (executedToolCalls.length) {
      const declaredCount = new Map();
      for (const c of toolCharges) declaredCount.set(c.toolId, (declaredCount.get(c.toolId) || 0) + 1);
      const executedCount = new Map();
      for (const c of executedToolCalls) executedCount.set(c.toolId, (executedCount.get(c.toolId) || 0) + 1);
      for (const [toolId, execCount] of executedCount) {
        const extra = Math.max(0, execCount - (declaredCount.get(toolId) || 0));
        if (!extra) continue;
        const verdict = executedToolCalls.find(v => v.toolId === toolId);
        for (let k = 0; k < extra; k++) toolCharges.push(verdict);
      }
    }

    const actualTar = outcome.settled ? Number(outcome.settled.fee.gross) || 0 : 0;
    /* worked: провал качества (γ=0) значит «работы не было» — токены за него
     * лимит не отнимают. Всё остальное (чек выпущен ИЛИ работа накоплена в
     * pending_work) — расход, который надо учесть. */
    releaseReserve(actualTar, !outcome.rejected);

    if (toolCharges.length) {
      const costTar = agentRuntime.toolCallsCost(toolCharges);
      /* Инструменты оплачиваются отдельно от инференса: они не создают
       * cwu, но стоят денег в tool_registry. */
      if (costTar > 0) debit(clientAddress, costTar, 'tool_spend', agentCtx.actionId, TREASURY_ADDRESS);
      recordToolSpend({ agentId: agentCtx.agentId, calls: toolCharges.length, tar: costTar });
    }

    agentBlock = {
      agentId: agentCtx.agentId,
      maxTokens: agentCtx.maxTokens,
      tokensUsed: tokensGenerated,
      limits: agentCtx.limits,
      spendToday: agentSpendOf(agentCtx.agentId),
      approvalUsed: agentCtx.usedApproval,
      toolCalls: toolCharges.map(t => ({ toolId: t.toolId, costTar: t.costTar })),
      toolCostTar: agentRuntime.toolCallsCost(toolCharges),
      /* Пошаговый лог Think→Act→Observe (Волна 6). Отдаётся как есть, без
       * склейки в строку: UI решает сам, сколько шагов показывать, а тесты
       * проверяют числа. response оставлен только у последнего шага —
       * промежуточные реплики в ответе не нужны и раздували бы его. */
      steps: (agentTrace?.steps ?? []).map((s) => ({
        iteration: s.iteration,
        tokens: s.tokens,
        toolCalls: s.toolCalls.map((c) => c?.toolId ?? null),
        /* Наблюдения — то, что вернули инструменты. Без них шаг читается как
         * «вызвал и не получил», хотя результат был и повлиял на ответ. */
        observations: (s.observations ?? []).map((o) => ({
          toolId: o?.toolId ?? null,
          ok: o?.result?.ok !== false,
          reason: o?.result?.reason ?? null,
        })),
        response: s.iteration === agentTrace.steps.length ? s.response : undefined,
      })),
      iterations: agentTrace?.iterations ?? 0,
      stopReason: agentTrace?.stopReason ?? null,
    };
  }

  /* Swarm просили, но ветка живых воркеров не выполнялась вообще (0 воркеров,
   * сразу ушли в внешний API или в шаблон). Без этого блока `swarm` оставался
   * null, и клиент не мог отличить «параллель не просили» от «просили, но
   * узлов нет» — два разных факта с одинаковым видом в ответе.
   *
   * Проверено на проде 04.11: POST /inference с swarm:true при 0 воркерах
   * отдавал swarm:null и fallback_reason:no_workers. */
  if (body.swarm === true && !swarmBlock) {
    swarmBlock = { enabled: false, requested: true, reason: 'no_workers' };
  }

  res.json({
    ...result,
    /* Почему ответ не от модели. null = ответ дала живая модель. */
    fallback_reason: fallbackReason,
    /* Выбор модели из каталога (Волна 2). model_id = null означает, что
     * клиент модель не называл и какая именно ответила — неизвестно. */
    model_id: modelId,
    model_tier: modelRow ? Number(modelRow.tier) : null,
    training_allowed: trainingAllowed,
    domain,
    suggested_model: suggested ? suggested.modelId : null,
    worker: workerAddress,
    workerAddress,
    /* Чем задача фактически ушла воркеру (2.29.27). Пришло из строки задачи
     * через resolve — то есть это записанный факт, а не вывод из режима
     * маршрута. null — ветка не через worker_tasks (external_api) или
     * строка старше учёта. */
    dispatched_via: result.dispatchedVia || null,
    routing,
    /* Private Swarm: что реально произошло. null = клиент не просил. При
     * запросе поле есть всегда: либо состоявшаяся параллель с победителем и
     * снятыми задачами, либо честная причина, почему её не было. Молчание
     * здесь выдало бы одну задачу за две. */
    swarm: swarmBlock,
    /* Onion-путь: что реально произошло. null = клиент не просил Onion.
     * Если просил, но не вышло — здесь честная причина, а не тишина:
     * поле попытки важнее красивого маршрута, которого не было. */
    onion: onionAttempt
      ? {
        requested: true,
        delivered: Boolean(onionAttempt.delivered),
        /* hops = 3 только когда пакет РЕАЛЬНО прошёл три слоя. У
         * недоставленного запроса хопов нет — нечего считать. */
        hops: onionAttempt.delivered ? onionAttempt.hops : 0,
        route: onionAttempt.delivered ? onionAttempt.route : null,
        routeAddresses: onionAttempt.routeAddresses ?? null,
        entryNode: onionAttempt.entryNode ?? null,
        packetBytes: onionAttempt.packetBytes ?? null,
        transport: onionAttempt.transport ?? null,
        reason: onionAttempt.delivered ? null : onionAttempt.reason,
        detail: onionAttempt.delivered ? null : onionAttempt.detail ?? null,
        /* Явно: ответ выше пришёл НЕ по луковице. Без этого флага клиент
         * видел бы response и hops:0 без объяснения, что маршрута не было. */
        usedFallbackTransport: !onionAttempt.delivered,
      }
      : null,
    tier,
    adapterId,
    clientAddress,
    clientProvisioned,
    payment: outcome.payment ?? null,
    tokensGenerated,
    ...queuedBlock,
    ...rejectedBlock,
    cumulative_receipt: ledger.getCumulativeReceipt(workerAddress),
    receipt: outcome.receipt,
    breakdown: outcome.settled ? {
      cwu: outcome.settled.cwu.cwu,
      kappa: outcome.settled.cwu.kappa,
      gamma: outcome.settled.cwu.gamma,
      feeRewardTar: outcome.settled.fee.worker,
      blockRewardTar: outcome.settled.block.amount,
      rewardTar: outcome.settled.workerTotal,
      burnTar: outcome.settled.burnTotal,
      treasuryTar: outcome.settled.treasuryTotal,
      royaltyTar: outcome.settled.royaltyTotal,
    } : null,
    batchedFrom: outcome.batchedFrom || [],
    conservation: outcome.conservation ?? null,
    agent: agentBlock,
    /* Целостность промпта (2.23.3) — на уровне ответа, а не только чека.
     * Три состояния, и схлопывать их нельзя:
     *   true  — воркер вернул хеш, и он сошёлся с отправленным;
     *   false — воркер хеш НЕ вернул или вернул чужой;
     *   null  — сверки не было (ответ дал не воркер: внешний API, шаблон).
     * Без этого поля клиент видел бы только `fallback_reason` и не мог бы
     * отличить «модель не считала» от «считала, но не на том промпте». */
    prompt_hash_verified: result.promptHashVerified === undefined ? null : result.promptHashVerified,
  });
}

/* ===== Demo-flush: принудительный чек из pending_work =====
 *
 * Зачем: короткий запрос не выпускает чек, потому что копится в pending_work
 * до порога (50 токенов для base). На демо это выглядит как «экономика не
 * работает»: ответ есть, денег нет. Эндпоинт закрывает разрыв — выпускает чек
 * на накопленное, не дожидаясь порога.
 *
 * Только демо. Условие — DEMO_MODE=1 в окружении процесса, а не флаг в теле
 * запроса: клиентский флаг обошёл бы порог кто угодно, и «демо-режим» стал бы
 * дырой в экономике. При выключенном флаге эндпоинт отвечает 403 и не читает
 * тело вовсе, поэтому его наличие в коде ничего не разрешает.
 *
 * Поток не дублирует экономику: он идёт через тот же recordWork(), поэтому
 * сохранение (delta=0), дебет клиента, эпоха и подпись чека остаются теми же,
 * что у обычного начисления. Отличаются ровно три вещи: порог обходится,
 * quality не перепроверяется (работа уже была принята при накоплении),
 * и чек помечается demo=true. */
app.post('/demo/flush-work', (req, res) => {
  if (process.env.DEMO_MODE !== '1') {
    return res.status(403).json({
      error: 'demo mode is off',
      note: 'Принудительный выпуск чека доступен только при DEMO_MODE=1 в окружении сервера.',
      demoMode: false,
    });
  }

  const body = req.body || {};
  const workerAddress = typeof body.workerAddress === 'string' ? body.workerAddress.trim() : '';
  if (!workerAddress) {
    return res.status(400).json({ error: 'workerAddress is required' });
  }

  /* Накопление лежит с ключом (workerAddress, tier, adapterId), поэтому у
   * одного воркера может быть несколько строк. Тиры не смешиваются: CWU =
   * tokens × κ, и общий чек на 45 nano + 5 expert занизил бы выплату в κ раз.
   * Поэтому без явного фильтра берётся САМАЯ КРУПНАЯ строка, а не сумма:
   * выбор детерминирован и виден в ответе. Остальные строки не удаляются,
   * их число возвращается как remaining_pending_rows. */
  const rows = all(
    'SELECT tier, adapterId, tokens FROM pending_work WHERE workerAddress = ? ORDER BY tokens DESC',
    [workerAddress],
  );
  if (!rows.length) {
    return res.status(404).json({
      error: 'nothing to flush',
      note: 'У этого воркера нет накопленной работы: pending_work пуст.',
      workerAddress,
      pending_work: 0,
    });
  }

  const wantTier = typeof body.tier === 'string' && body.tier ? normalizeTier(body.tier) : null;
  const wantAdapter = typeof body.adapterId === 'string' ? body.adapterId : null;
  const target = rows.find((r) =>
    (!wantTier || r.tier === wantTier) &&
    (wantAdapter === null || (r.adapterId || '') === wantAdapter),
  );
  if (!target) {
    return res.status(404).json({
      error: 'nothing to flush for given tier/adapterId',
      workerAddress,
      available: rows.map((r) => ({
        tier: r.tier, adapterId: r.adapterId || BASE_MODEL, tokens: Number(r.tokens),
      })),
    });
  }

  const pendTokens = Number(target.tokens);
  if (!(pendTokens > 0)) {
    return res.status(409).json({
      error: 'pending work is empty',
      note: 'Записей нет либо объём нулевой — чека не из чего выпускать.',
      workerAddress, pending_work: pendTokens,
    });
  }

  try {
    /* actionId уникален для принудительного выпуска: повтор с тем же ключом
     * вернул бы существующий чек (дедупликация), а нужен новый выпуск. */
    const actionId = `demo-flush-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const outcome = recordWork({
      workerAddress,
      clientAddress: typeof body.clientAddress === 'string' ? body.clientAddress : null,
      /* flush игнорирует переданный объём и берёт ровно накопленное. */
      tokens: pendTokens,
      tier: target.tier,
      adapterId: target.adapterId || null,
      response: typeof body.response === 'string' ? body.response : 'demo flush',
      actionId,
      flush: true,
      demo: true,
    });

    if (!outcome.receipt) {
      /* Сюда можно попасть при нулевой эмиссии эпохи: чек на ноль не
       * выпускается даже в демо. Отвечаем честно, а не пустым чеком. */
      return res.status(409).json({
        error: 'receipt not issued',
        reason: outcome.reason || 'unknown',
        pending_work: outcome.pending_work ?? pendTokens,
        workerAddress,
        receipt: null,
      });
    }

    return res.status(201).json({
      demo: true,
      flushed: true,
      workerAddress,
      tier: target.tier,
      adapterId: target.adapterId || BASE_MODEL,
      pending_work_before: pendTokens,
      threshold: receiptThreshold(target.tier),
      threshold_bypassed: pendTokens < receiptThreshold(target.tier),
      remaining_pending_rows: rows.length - 1,
      actionId,
      receipt: outcome.receipt,
      conservation: outcome.conservation ?? null,
    });
  } catch (e) {
    const code = e.code || 'FLUSH_FAILED';
    const status = code === 'UNKNOWN_WORKER' ? 404 : code === 'BAD_TIER' ? 400 : 500;
    return res.status(status).json({ error: e.message, code });
  }
});

/* ===== Обёртка для async-роутов =====
 * Express 4 не ловит reject из async-функции: он уходит в unhandled
 * rejection, а Node 15+ на нём завершает процесс. Именно так `tier: 6`
 * без модели ронял сервер — запрос без ключа, модели и баланса,
 * то есть негарантированный DoS на одну строку curl.
 * Обёртка превращает reject в next(err), и его забирает error-middleware.
 *
 * Объявлена ДО первого использования: const в TDZ бросил бы ReferenceError
 * прямо на загрузке модуля, то есть сервер не стартовал бы вовсе. */
const wrapAsync = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

app.post('/inference', wrapAsync(runInference));
app.get('/inference', (_req, res) => res.status(405).json({
  error: 'Use POST /inference with JSON body',
  reason: 'Промпт в URL попадает в логи прокси и туннеля',
}));

/* --- Batch Test ---
 * Демо-инструмент: идёт тем же путём начисления, поэтому данные согласованы
 * с /summary. Прогон порционный: пачка BATCH_CHUNK итераций в своей
 * транзакции + setImmediate, поэтому /health отвечает во время прогона. */
const BATCH_MAX_WORKERS = 50;
const BATCH_MAX_ITERATIONS = 5000;
const BATCH_CHUNK = 100;

app.post('/batch-test', wrapAsync(async (req, res) => {
  /* Демо-эндпоинт создаёт синтетических воркеров и пишет чеки в тот же
   * леджер, что и настоящая работа. Открытым он не должен быть ни на проде,
   * ни в чистом локальном запуске: один POST без клиента и без оплаты
   * начислил бы эмиссию в никуда. Поэтому только явный DEMO_MODE=1, та же
   * ручка, что у /demo/flush-work. */
  if (!CONFIG.DEMO_MODE) {
    return res.status(403).json({
      error: 'DEMO_MODE_REQUIRED',
      note: '/batch-test доступен только при DEMO_MODE=1 в окружении сервера',
      demoMode: false,
    });
  }

  const body = req.body || {};
  /* Ключи батча обязаны быть уникальны для каждого запуска. Раньше здесь
   * стоял `batch-${i}` — детерминированный, и после того как POST /work
   * начал дедуплицировать по actionId, второй клик по демо-кнопке находил
   * все ключи уже использованными и падал. Суффикс запуска возвращает
   * прежнее поведение: каждое нажатие — это новая работа, а не ретрай. */
  const batchRun = crypto.randomBytes(8).toString('hex');
  const numWorkers = Math.min(Math.max(Math.trunc(Number(body.numWorkers)) || 3, 1), BATCH_MAX_WORKERS);
  const iterations = Math.min(Math.max(Math.trunc(Number(body.iterations)) || 10, 1), BATCH_MAX_ITERATIONS);

  // Детерминированные узлы: одинаковый вход даёт одинаковую сеть.
  const workers = [];
  for (let i = 1; i <= numWorkers; i++) {
    const addr = '0x' + crypto.createHash('sha256').update(`batch-node-${i}`).digest('hex').slice(0, 40);
    const h = crypto.createHash('sha256').update(`batch-stake-${i}`).digest();
    const stake = 10000 + (h.readUInt32BE(0) % 90000);
    const reputation = 0.7 + ((h.readUInt32BE(4) % 300) / 1000);
    const rw = routingWeight(stake, reputation);
    /* Раньше здесь стояло `i % 3 === 0` — «примерно треть узлов аттестована».
     * Это тот же дефект, что и приём флага из тела POST /node, только другим
     * путём: флаг объявлялся без всякой проверки железа. Демо-батч нарочно
     * синтетический, и выдавать его узлы за аттестованные значит подмешивать
     * в /nodes записи, на которые опирается приватная маршрутизация.
     * Аттестации нет — флаг 0. */
    const tee = 0;
    run('INSERT OR REPLACE INTO nodes (address, stake, reputation, isTeeAttested, routingWeight) VALUES (?, ?, ?, ?, ?)',
      [addr, stake, reputation, tee, rw]);
    workers.push({ address: addr, stake, reputation: Number(reputation.toFixed(2)),
      routingWeight: Number(rw.toFixed(4)), isTeeAttested: !!tee });
  }

  const results = [];
  try {
    for (let start = 0; start < iterations; start += BATCH_CHUNK) {
      const end = Math.min(start + BATCH_CHUNK, iterations);
      /* Одна транзакция на пачку: recordWork внутри видит txDepth>0 и не
       * коммитит сам. Без этого пачка из 100 итераций = 100 fsync и
       * блокировка event loop на сотни миллисекунд. */
      tx(() => {
        for (let i = start; i < end; i++) {
          const worker = workers[i % workers.length];
          const h = crypto.createHash('sha256').update(`batch-work-${i}`).digest();
          const tokens = 1_000_000 + (h.readUInt32BE(0) % 9_000_000);
          const tier = TIERS[i % TIERS.length];
          const adapterId = i % 3 === 0 ? `lora-${i % 7}` : BASE_MODEL;

          const out = recordWork({
            workerAddress: worker.address, tokens, tier, adapterId,
            response: `batch work ${i}`, actionId: `batch-${batchRun}-${i}`,
            /* Синтетика — явно: чек не должен попасть в realReceipts /summary
             * и выглядеть живым трудом. demo снимает гейт оплаты, synthetic
             * размечает запись в леджере. */
            demo: true, synthetic: true,
          });
          results.push({
            iteration: i, tier, adapterId,
            /* В батче tokens ≥ 1e6, порог не достигается, но защита нужна:
             * иначе один короткий тир уронил бы весь прогон на null. */
            queued: Boolean(out.queued),
            rejected: Boolean(out.rejected),
            cwu: out.receipt ? out.receipt.cwu : 0,
            feeRewardTar: out.receipt ? out.receipt.feeRewardTar : 0,
            blockRewardTar: out.receipt ? out.receipt.blockRewardTar : 0,
            rewardTar: out.receipt ? out.receipt.rewardTar : 0,
            cumulativeTotal: out.receipt ? out.receipt.cumulativeTotal : 0,
            burnTar: out.receipt ? out.receipt.burnTar : 0,
            seq: out.receipt ? out.receipt.seq : null,
            /* gamma может отсутствовать: повтор с тем же ключом не проходит
             * проверку заново. Без ?. второй клик по демо-кнопке падал в 500. */
            gamma: out.quality ? out.quality.gamma : null,
          });
        }
      });
      await new Promise(r => setImmediate(r));
    }
  } catch (e) {
    return res.status(500).json({ error: 'Batch run aborted', details: e.message, completed: results.length, requested: iterations });
  }

  const total = results.reduce((a, r) => a + r.rewardTar, 0);
  const burned = results.reduce((a, r) => a + r.burnTar, 0);
  res.json({
    workers,
    requested: iterations,
    completed: results.length,
    totalRewardTar: Number(total.toFixed(6)),
    totalBurnedTar: Number(burned.toFixed(6)),
    meanRewardTar: Number((total / results.length).toFixed(6)),
    zeroRewardCount: results.filter(r => r.rewardTar === 0).length,
    results,
  });
}));

/* --- Static UI --- */
app.use('/', express.static(path.join(__dirname, 'ui')));

/* --- Listen --- */
function routeList() {
  const out = [];
  for (const layer of app._router.stack) {
    if (!layer.route) continue;
    const methods = Object.keys(layer.route.methods).map(m => m.toUpperCase()).join(',');
    out.push(`${methods} ${layer.route.path}`);
  }
  return out;
}

let server = null;
if (require.main === module) {
  server = app.listen(PORT, () => {
    const routes = routeList();
    console.log(`🐝 TarNet / Synapse — dPoUW backend on port ${PORT}`);
    console.log(`📦 ${routes.length} endpoints:`);
    for (const r of routes) console.log(`   ${r}`);
    console.log(`⚙️  Reward mode: ${CONFIG.REWARD_MODE} | no randomness in payouts`);
    console.log(`📐 CWU κ: ${JSON.stringify(TIER_WEIGHTS)} | fee φ=${CONFIG.PROTOCOL_FEE_RATE} (burn ${CONFIG.BURN_RATE}, treasury ${CONFIG.TREASURY_RATE})`);
    /* Формулировка «halving» врала о механике: в economics.js это
     * непрерывная экспонента 50×2^(-epoch/365), а не ступень раз в период. */
    console.log(`🏔️  Emission: E0=${CONFIG.INITIAL_BLOCK_REWARD} TAR/epoch, continuous decay 2^(-epoch/${CONFIG.HALVING_PERIOD_EPOCHS})`);
    console.log(`🔏 Receipt signatures: ed25519 (gateway ${GATEWAY.address.slice(0, 12)}…)`);
    console.log(`🔐 Wallet keys: aes-256-gcm at rest (${reencrypted} legacy keys migrated)`);
    /* WS поднимается ПОСЛЕ того, как HTTP уже слушает: WebSocketServer с
     * опцией server перехватывает upgrade-запросы того же сокета. Отдельный
     * порт потребовал бы правки firewall и второго пункта в /health. */
    wsInbound.attach(server);
    console.log(`🔌 Worker WS inbound: ws://<host>:${PORT}/p2p/worker (maxPayload ${wsInbound.snapshot().max_payload_bytes} B, ping ${wsInbound.snapshot().ping_interval_ms} ms)`);
    console.log(`🖥️  Web UI: http://localhost:${PORT}/index.html`);

    /* Фаза 3, шаг 1 — объявление p2p-мосту.
     *
     * ПОЧЕМУ без await: старт HTTP не должен зависеть от p2p. Если бы
     * здесь стоял await, при медленном или зависшем мосте сервис
     * формально запускался бы, но не обслуживал запросы — а systemd
     * поставил бы `active` и деплой счёл бы раскатку успешной.
     *
     * Ошибку гасим в .catch: announceOnStartup не бросает, но
     * непредвиденная ошибка не должна превращаться в unhandledRejection
     * на старте. */
    p2pBridge.announceOnStartup().catch((e) => {
      console.log(`🌐 p2p bridge: непредвиденная ошибка объявления — ${e.message}`);
    });

    /* Повтор объявления: мост — отдельный процесс со своим Restart=, и его
     * карта объявлений живёт в памяти. После перезапуска моста она пуста,
     * а мы уже объявились и молчим — снаружи это «server.js не видит мост»
     * без единой ошибки в логе. Цикл пишет ТОЛЬКО при смене состояния,
     * поэтому в журнале не будет одинаковой строки каждую минуту. */
    p2pBridge.startAnnounceLoop();

    /* Публикация allowlist при старте: файл мог не успеть обновиться до
     * падения процесса, а без свежего списка мост закрывает потоки уже
     * привязанных воркеров. Пишем ДО объявления — так к моменту, когда
     * воркеры начнут стучаться, список уже на месте. */
    const peerCount = publishPeerAllowlist();
    if (peerCount !== null) {
      console.log(`🌐 allowlist для моста: ${peerCount} пиров (${P2P_ALLOWLIST_PATH})`);
    }
  });
}

app.use((err, req, res, _next) => {
  console.error(err.stack);
  /* Заголовки уже ушли — ответить вторым кодом нельзя, Express на этом
   * бросит ERR_HTTP_HEADERS_SENT и уронит соединение. Отдаём остаток
   * обработчику закрытия и не пытаемся писать тело. */
  if (res.headersSent) return _next(err);
  /* Отказы оплаты — не поломка сервера (2.24.0).
   *
   * Без этой ветки `PAYMENT_FAILED`, брошенный из `recordWork`, доходил
   * сюда и превращался в 500 «Internal server error». Клиент видел аварию
   * вместо «нет денег», а дежурный шёл искать баг там, где всё работает.
   * 402 Payment Required — ровно то, что произошло. */
  if (err && err.code === 'PAYMENT_FAILED') {
    return res.status(402).json({
      error: 'PAYMENT_FAILED',
      code: 'PAYMENT_FAILED',
      reason: (err.payment && err.payment.reason) || 'unknown',
      balanceTar: err.payment ? err.payment.balanceTar : null,
      neededTar: err.payment ? err.payment.neededTar : null,
      charged: false,
    });
  }
  if (err && err.code === 'CLIENT_REQUIRED') {
    return res.status(400).json({
      error: 'CLIENT_REQUIRED',
      code: 'CLIENT_REQUIRED',
      charged: false,
    });
  }
  /* Неизвестный воркер, дошедший до этой точки, — по-прежнему ошибка
   * КЛИЕНТА (дефект 30.11.2026: POST /inference с чужим `workerAddress`
   * отвечал 500 «Internal server error»). Этот код бросается в
   * `recordWork`; у /inference теперь есть ранний отказ, но у других
   * путей начисления его нет. Ветка — предохранитель, а не основной путь:
   * без неё любая такая ветка снова даёт 500 на верный по форме запрос. */
  if (err && err.code === 'UNKNOWN_WORKER') {
    return res.status(400).json({
      error: err.message,
      code: 'UNKNOWN_WORKER',
      charged: false,
    });
  }
  res.status(500).json({ error: 'Internal server error', details: err.message });
});

/* ===== Остановка по SIGTERM/SIGINT (2.29.33) =====
 *
 * ПОЧЕМУ ЭТО НЕ КОСМЕТИКА. До этой правки деплой стоил 90 секунд простоя.
 * systemd слал SIGTERM, `server.close()` ждал закрытия ВСЕХ соединений, а
 * живой воркер держал WebSocket открытым — колбэк не вызывался никогда.
 * Через `TimeoutStopUSec=90s` systemd добивал процесс SIGKILL'ом
 * (`stop-sigterm timed out. Killing`, `status=9/KILL`, 03.12.2026 16:49:40).
 * Цена — не только полторы минуты: SQLite не закрывалась штатно, а воркер
 * видел обрыв сокета вместо закрытия канала.
 *
 * ПОРЯДОК ВАЖЕН. Сначала рвём WS-воркеров (`wsInbound.stop()`), потом
 * закрываем HTTP. Наоборот — `server.close()` снова ждёт вечный сокет.
 * `closeIdleConnections()` снимает keep-alive сразу, `closeAllConnections()`
 * через 2 с добивает тех, кто не отпустил (медленный клиент, висящий
 * запрос). Жёсткий выход на 5 с — страховка от ресурса, о котором мы ещё
 * не знаем: процесс, гарантированно умирающий за 5 с, лучше процесса,
 * которого systemd убивает за 90.
 */
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  const t0 = Date.now();
  const sig = signal || 'shutdown';
  console.log(`[shutdown] ${sig}: закрываю WS и HTTP`);

  /* process.exit, а не «пусть event loop опустеет»: у нас есть таймеры и
   * сокеты, о которых нельзя утверждать, что они unref'нуты все. Явный
   * выход делает поведение предсказуемым. */
  const finish = (why) => {
    try { db.close(); } catch (_e) { /* уже закрыта */ }
    console.log(`[shutdown] выход (${why}) за ${Date.now() - t0} мс`);
    process.exit(0);
  };

  /* WS первым: это и есть тот самый сокет, из-за которого close() не
   * завершался. stop() терминирует клиентов и закрывает wss. */
  try { wsInbound.stop(); } catch (e) { console.log(`[shutdown] ws stop: ${e.message}`); }

  if (!server) return finish('сервер не поднят');

  server.close(() => finish('соединения закрыты'));
  try { if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections(); } catch (_e) { /* старый Node */ }
  const force = setTimeout(() => {
    try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (_e) { /* старый Node */ }
  }, 2000);
  if (force.unref) force.unref();
  const hard = setTimeout(() => finish('по таймауту 5 с'), 5000);
  if (hard.unref) hard.unref();
}
if (require.main === module) {
  /* Обёртки, а не прямая ссылка: слушатель сигнала аргументов не получает,
   * и `shutdown` в логе печатал бы «undefined». */
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  /* ===== Последний рубеж =====
   * Стенд держит экономику в одном процессе: если он падает, /health и
   * /summary исчезают вместе с ним, а systemd поднимает сервис только
   * через несколько секунд. Один кривой запрос не должен стоить дороже
   * одного 500.
   *
   * unhandledRejection — логируем и ЖИВЁМ: это может быть reject любого
   * роута, и падение здесь — худший выбор, чем ответ 500 на один запрос.
   * uncaughtException — тоже логируем и живём по той же логике; сознательный
   * компромисс: состояние может быть несогласованным, но проверка
   * conservation в /health покажет расхождение честно, а не молча. */
  process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason && reason.stack ? reason.stack : reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err && err.stack ? err.stack : err);
  });
}

module.exports = {
  app, db, server, ledger,
  CONFIG, TIER_WEIGHTS,
  CWUCalculator, RewardEngine,
  recordWork, routingWeight, pickWorker, adapterAuthor,
  generateWallet, signPayload, verifyPayload, encryptSecret, decryptSecret, loadPrivateKey, storeWallet,
  epochIndex, epochEmission,
  TREASURY_ADDRESS, GATEWAY, SCHEMA_VERSION,
};
