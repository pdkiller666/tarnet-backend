#!/usr/bin/env node
'use strict';
/* check-shutdown.js — регресс на graceful shutdown (2.29.33).
 *
 * ЧТО ДОКАЗЫВАЕТ. Сервис выходит по SIGTERM за десятки миллисекунд и
 * ШТАТНЫМ путём (`соединения закрыты`), а не по страховочному таймеру.
 * Дефект 03.12.2026: `server.close()` не вызывал callback, пока был открыт
 * upgraded WebSocket. systemd ждал `TimeoutStopUSec`, потом добивал SIGKILL
 * (`stop-sigterm timed out. Killing`, `status=9/KILL`) — 90 с простоя на
 * каждый рестарт и SQLite без штатного закрытия.
 *
 * ПОЧЕМУ ПРОВЕРЯЕТСЯ ПРИЧИНА ВЫХОДА, А НЕ ТОЛЬКО ВРЕМЯ.
 * В `server.js` есть страховочный таймер на 5 с: он завершает процесс, даже
 * если какой-то ресурс завис. Процесс, вышедший по этому таймеру, формально
 * «завершился сам» и уложился в 8 с — но ровно этот путь и был симптомом.
 * Поэтому строка `[shutdown] выход (по таймауту …)` — ПРОВАЛ, а не успех.
 * Иначе тест зеленел бы на неисправленном `ws-inbound.js`.
 *
 * ДВА СЦЕНАРИЯ, ПОТОМУ ЧТО ДЕРЖАТЕЛИ РАЗНЫЕ.
 *   1. `noauth-ws` — сокет прошёл upgrade и не аутентифицировался. Он НЕ
 *      попадает в `workers` (Map заполняется после handshake), поэтому
 *      `stop()`, чистивший только `workers`, его не видел. Это и есть
 *      невидимый держатель event loop.
 *   2. `http-keepalive` — обычное keep-alive соединение без upgrade.
 *      Проверяет, что закрытие HTTP не ждёт простаивающий сокет.
 *
 * ЧТО НЕ ПРОВЕРЯЕТ. Реальный systemd и реальный 90-секундный таймаут — это
 * проверяется на VPS (`systemctl restart tarnet` + журнал).
 *
 * Exit 0 — оба сценария вышли штатным путём, кодом 0, в бюджете.
 * Exit 1 — зависание, SIGKILL, ненулевой код, выход по таймауту, ошибка старта.
 */

const { spawn } = require('child_process');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
/* Бюджет. Штатный путь — десятки миллисекунд; страховочный таймер — 5 с.
 * 4 с не даёт страховке замаскировать зависание и не ловит ложный красный
 * на медленной машине. */
const BUDGET_MS = 4000;
const SHUTDOWN_OK_RE = /\[shutdown\] выход \((соединения закрыты|сервер не поднят)\)/;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitListening(proc, port, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (proc.exitCode !== null) throw new Error(`сервер вышел на старте (код ${proc.exitCode})`);
    const ok = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); resolve(true); });
      s.on('error', () => resolve(false));
    });
    if (ok) return;
    await sleep(100);
  }
  throw new Error(`сервер не слушает порт ${port} за ${timeoutMs} мс`);
}

/* Сокет после 101 Switching Protocols, который никто не закрывает.
 * Сырой `net`, а не библиотека `ws`: клиентская логика `ws` сама шлёт close
 * и мерила бы не то состояние, в котором застал SIGTERM прод. */
function openUpgrade(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let done = false;
    sock.on('error', (e) => { if (!done) reject(e); });
    sock.on('connect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      sock.write(
        'GET /p2p/worker HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    });
    sock.on('data', (chunk) => {
      if (done) return;
      if (!/101/.test(chunk.toString('utf8'))) return;
      done = true;
      resolve(sock);
    });
    setTimeout(() => { if (!done) reject(new Error('нет 101 Switching Protocols')); }, 5000);
  });
}

/* Обычный GET с keep-alive: ответ прочитан, сокет остаётся открытым. */
function openKeepAlive(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let settled = false;
    sock.on('error', (e) => { if (!settled) reject(e); });
    sock.on('connect', () => {
      sock.write(
        'GET /health HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${port}\r\n` +
        'Connection: keep-alive\r\n\r\n',
      );
    });
    sock.on('data', () => {
      if (settled) return;
      settled = true;
      resolve(sock);
    });
    setTimeout(() => { if (!settled) reject(new Error('нет ответа на /health')); }, 5000);
  });
}

async function runScenario(name, open) {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarnet-shutdown-'));
  const proc = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      TARNET_DB: path.join(dir, 'test.db'),
      TARNET_SECRETS_DIR: path.join(dir, 'secrets'),
      RATE_LIMIT_MAX: '0',
      TARNET_REQUIRE_PAYMENT: '0',
      /* Долгое окно auth: сокет должен существовать в момент SIGTERM,
       * а не быть снятым сервером раньше нас. */
      WS_AUTH_TIMEOUT_MS: '600000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d.toString(); });
  proc.stderr.on('data', (d) => { out += d.toString(); });

  try {
    await waitListening(proc, port);
    const sock = await open(port);
    await sleep(300);

    const t0 = Date.now();
    proc.kill('SIGTERM');
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ timedOut: true }), BUDGET_MS + 2000);
      proc.on('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, ms: Date.now() - t0 });
      });
    });

    try { sock.destroy(); } catch (_e) { /* уже закрыт */ }

    if (result.timedOut) {
      try { proc.kill('SIGKILL'); } catch (_e) { /* уже */ }
      throw new Error(`процесс не вышел за ${BUDGET_MS} мс — зависание воспроизведено`);
    }
    if (result.code !== 0) {
      throw new Error(`код выхода ${result.code}, ожидался 0` +
        (result.signal ? ` (signal ${result.signal})` : ''));
    }
    if (result.ms > BUDGET_MS) {
      throw new Error(`выход за ${result.ms} мс — больше бюджета ${BUDGET_MS} мс`);
    }
    /* Главная проверка: штатный путь, а не страховочный таймер. */
    if (!SHUTDOWN_OK_RE.test(out)) {
      const why = /по таймауту/.test(out)
        ? 'вышел по страховочному таймеру — ресурс не отпущен штатно'
        : 'в логе нет строки «[shutdown] выход (соединения закрыты)»';
      throw new Error(`${why} (${result.ms} мс)`);
    }
    return { ms: result.ms };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* временный */ }
    if (proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch (_e) { /* уже */ } }
  }
}

(async () => {
  const scenarios = [
    ['noauth-ws', openUpgrade],
    ['http-keepalive', openKeepAlive],
  ];
  let failed = 0;
  for (const [name, open] of scenarios) {
    try {
      const r = await runScenario(name, open);
      console.log(`✅ ${name.padEnd(15)} штатный выход за ${r.ms} мс (бюджет ${BUDGET_MS} мс)`);
    } catch (e) {
      failed++;
      console.log(`❌ ${name.padEnd(15)} ${e.message}`);
    }
  }
  console.log(`\nИтого: ${scenarios.length - failed} ✅ ${failed} ❌`);
  process.exit(failed ? 1 : 0);
})();
