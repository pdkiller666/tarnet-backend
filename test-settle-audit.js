#!/usr/bin/env node
"use strict";
/*
 * test-settle-audit.js — изолированный аудит `POST /p2p/settle` (2.31.4, перед пилотом).
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ ФАЙЛ, А НЕ СЕКЦИЯ test-dpouw.js. Секция §71 доказывает, что
 * settle РАБОТАЕТ. Здесь проверяется, что его НЕЛЬЗЯ обойти: (1) повтор той же
 * подписанной работы, (2) самоплата клиент=воркер, (3) цена атаки «свой себе»
 * через два кошелька. Один из вопросов (3) — про экономику, поэтому ответ на
 * него — число, а не только ✅/❌.
 *
 * Гоняется по РЕАЛЬНОМУ коду: настоящий `createTaskHandler` (тот же, что в
 * воркере) выпускает подписанный чек, настоящий `POST /p2p/settle` его
 * принимает на изолированном строгом сервере (`TARNET_REQUIRE_PAYMENT=1`),
 * настоящий `recordWork` начисляет. Ни одна проверка не подменяет проверяемое.
 *
 * ПОЧЕМУ ВОРКЕРЫ В БЕЛОМ СПИСКЕ. Строгий сервер (`REQUIRE_PAYMENT=1`) НЕ даёт
 * bootstrap-вес адресам вне `TARNET_PILOT_WHITELIST` — это защита входа в
 * пилот, а не дефект. Но без веса `routingWeight = √stake × rep = 0`, а
 * блочная доля эмиссии ∝ cwu × ω, то есть равна нулю, и вопрос 3 нельзя
 * измерить. Поэтому адреса воркеров кладутся в белый список ТАК ЖЕ, как на
 * проде: узлы пилота в нём есть. Ключи генерируются ДО старта сервера —
 * иначе адресов ещё нет и список составить не из чего.
 *
 * ЗАПУСК:
 *   node test-settle-audit.js          # поднимет свой сервер и погасит его
 *
 * ПЕЧАТАЕТ: человекочитаемый лог + одну JSON-строку `AUDIT_JSON: {...}`.
 * Ненулевой exit = хотя бы одна проверка не прошла (как в test-dpouw.js:
 * «не проверено» — тоже красный).
 */

const crypto = require('crypto');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const nodeCrypto = crypto;

let child = null;
let tmpDir = null;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function spawnServer(envOverrides = {}) {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarnet-audit-'));
  const proc = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(port),
      TARNET_DB: path.join(dir, 'test.db'),
      TARNET_SECRETS_DIR: path.join(dir, 'secrets'),
      RATE_LIMIT_MAX: '0',
      /* СТРОГИЙ сервер: здесь проверяется платёж, а не арифметика. Гейт оплаты
       * включён, поэтому самоплата и нехватка денег видны как есть. */
      TARNET_REQUIRE_PAYMENT: '1',
      DEMO_MODE: '0',
      P2P_SEED2_SOCKET: path.join(dir, 'no-seed2.sock'),
      TARNET_SPOT_CHECK_SECRET: 'audit-spot-secret',
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d.toString(); });
  proc.stderr.on('data', (d) => { out += d.toString(); });

  const base = `http://127.0.0.1:${port}`;
  const stop = () => {
    if (proc.exitCode === null) { try { proc.kill('SIGTERM'); } catch (_e) {} }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) {}
  };
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) { stop(); throw new Error(`server died: ${out.slice(-800)}`); }
    try {
      const r = await fetch(base + '/health');
      if (r.ok) return { base, proc, dir, stop, log: () => out };
    } catch (_e) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  stop();
  throw new Error(`server did not start: ${out.slice(-800)}`);
}

async function apiAt(base, p, method = 'GET', body) {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_e) { json = null; }
  return { status: res.status, body: json };
}

let pass = 0, fail = 0;
const results = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); }
  results.push({ name, pass: Boolean(cond), detail: detail === undefined ? null : detail });
}
function section(t) { console.log(`\n${t}`); }

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
function mkKey() {
  const seed = nodeCrypto.randomBytes(32);
  const priv = nodeCrypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const spki = nodeCrypto.createPublicKey(priv).export({ format: 'der', type: 'spki' });
  return { seed, priv, pub: spki.subarray(spki.length - 32) };
}

async function main() {
  const tg = await import('./p2p-node/task-grant.js');
  const th = await import('./p2p-node/task-handler.js');

  const MODEL = 'qwen2.5-coder:1.5b';
  const DIGEST = 'a'.repeat(64);
  const models = async () => [{ name: MODEL, digest: 'sha256:' + DIGEST }];
  const pemOf = (rawPub) => tg.ed25519PublicKeyFromRaw(rawPub).export({ format: 'pem', type: 'spki' });

  /* Ключи генерируются ДО старта сервера: адреса воркеров нужны в белом
   * списке пилота (иначе bootstrap-вес = 0 и блочная эмиссия не начислится). */
  const workerKp = mkKey();
  const workerAddr = tg.addressFromPublicKey(workerKp.pub);
  const selfKp = mkKey();
  const selfAddr = tg.addressFromPublicKey(selfKp.pub);
  const bKp = mkKey();
  const bAddr = tg.addressFromPublicKey(bKp.pub);
  const clientKp = mkKey();
  const aKp = mkKey();

  const srv = await spawnServer({
    TARNET_PILOT_WHITELIST: [workerAddr, selfAddr, bAddr].join(','),
  });
  child = srv.proc;
  tmpDir = srv.dir;
  const base = srv.base;

  const bal = async (addr) => (await apiAt(base, '/balance/' + addr)).body?.balanceTar ?? null;
  const summary = async () => (await apiAt(base, '/summary')).body;

  try {
    /* ================= ПОДГОТОВКА ================= */
    section('0. Подготовка стенда (строгий сервер, отдельная БД)');

    const clientAddr = (await apiAt(base, '/wallet', 'POST', { publicKeyPem: pemOf(clientKp.pub) })).body.address;

    const wts = Date.now();
    const wsig = nodeCrypto.sign(null, Buffer.from(`TARNET_WORKER_POLL:${workerAddr}:${wts}`, 'utf8'), workerKp.priv).toString('base64');
    const hs = await apiAt(base, '/worker/handshake', 'POST', {
      pubkey: workerKp.pub.toString('hex'), timestamp: wts, signature: wsig, claimedAddress: workerAddr,
    });
    const nodeRes = await apiAt(base, '/node', 'POST', { address: workerAddr });
    ok('0.1 ключ воркера привязан (settle сможет проверить чек)', hs.status === 200 && hs.body.ok === true, hs.body);
    ok('0.2 воркер получил bootstrap-вес из белого списка (ω > 0 → блочная эмиссия возможна)',
      nodeRes.status === 200 && Number(nodeRes.body.routingWeight) > 0,
      { routingWeight: nodeRes.body.routingWeight, bootstrapGranted: nodeRes.body.bootstrapGranted });

    const fc = await apiAt(base, '/faucet/claim', 'POST', { address: clientAddr });
    ok('0.3 клиент получил faucet 0.01 TAR из эмиссии (вход в атаку бесплатен)',
      fc.status === 200 && fc.body.ok === true && fc.body.emission === true, { credited: fc.body?.creditedTar });

    const makeHandler = (seed, addr) => th.createTaskHandler({
      store: new tg.NonceStore({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tarnet-audit-ns-')), 'ns.json') }),
      models,
      execute: async (t) => ({ ok: true, payload: { response: 'эхо:' + t.prompt }, usage: { completion_tokens: 64 } }),
      seed, workerAddress: addr,
    });
    const buildGrantFor = (priv, pubHex, worker, over = {}) => {
      const g = {
        version: tg.GRANT_VERSION,
        taskId: '0x' + nodeCrypto.randomBytes(16).toString('hex'),
        modelId: MODEL, modelHash: 'sha256:' + DIGEST, maxTokens: 256,
        clientAddress: tg.addressFromPublicKey(Buffer.from(pubHex, 'hex')),
        clientPubkey: pubHex, workerAddress: worker,
        epoch: 10, timestamp: Date.now(),
        nonce: '0x' + nodeCrypto.randomBytes(8).toString('hex'),
        ...over,
      };
      g.signature = tg.signGrant(g, priv);
      return g;
    };
    const mkGrant = (over = {}) => buildGrantFor(clientKp.priv, clientKp.pub.toString('hex'), workerAddr, over);
    const settleBody = (grant, receipt, text, tier = 'base') => ({ grant, receipt, response: text, tier });

    /* ================= ВОПРОС 1: REPLAY ================= */
    section('1. Replay-атака: можно ли дважды сдать один подписанный чек?');

    const handler = makeHandler(workerKp.seed, workerAddr);
    const g1 = mkGrant();
    const frame1 = JSON.parse(await handler(JSON.stringify({ type: 'task', grant: g1, prompt: 'привет мир' })));
    const body1 = settleBody(g1, frame1.receipt, frame1.text);

    const first = await apiAt(base, '/p2p/settle', 'POST', body1);
    ok('1.1 первая сдача чека → 201, платёж записан (dispatchedVia=p2p)',
      first.status === 201 && first.body.dispatchedVia === 'p2p' && first.body.receipt?.grantTaskId === g1.taskId,
      { status: first.status });

    const balAfterFirst = await bal(workerAddr);

    const replaySame = await apiAt(base, '/p2p/settle', 'POST', body1);
    const balAfterReplaySame = await bal(workerAddr);
    ok('1.2a повтор той же сдачи → 200 duplicate:true, второго платежа НЕТ',
      replaySame.status === 200 && replaySame.body.duplicate === true,
      { status: replaySame.status, duplicate: replaySame.body.duplicate });
    ok('1.2b баланс воркера после повтора не изменился (идемпотентность по taskId)',
      balAfterReplaySame === balAfterFirst, { before: balAfterFirst, after: balAfterReplaySame });

    const g2 = mkGrant();
    const replayFreshGrant = await apiAt(base, '/p2p/settle', 'POST', settleBody(g2, frame1.receipt, frame1.text));
    ok('1.2c свежий грант к чужому чеку → 400 receipt_task_mismatch',
      replayFreshGrant.status === 400 && replayFreshGrant.body.error === 'receipt_task_mismatch',
      { status: replayFreshGrant.status, error: replayFreshGrant.body.error });

    const g1b = mkGrant({ taskId: g1.taskId });
    const replayResigned = await apiAt(base, '/p2p/settle', 'POST', settleBody(g1b, frame1.receipt, frame1.text));
    const balAfterResigned = await bal(workerAddr);
    ok('1.2d переподписанный грант с тем же taskId → не второй платёж (200 duplicate или отказ)',
      (replayResigned.status === 200 && replayResigned.body.duplicate === true) || replayResigned.status >= 400,
      { status: replayResigned.status, error: replayResigned.body.error, duplicate: replayResigned.body.duplicate });
    ok('1.2e баланс воркера не вырос после (c)', balAfterResigned === balAfterFirst,
      { before: balAfterFirst, after: balAfterResigned });

    const tamperTokens = await apiAt(base, '/p2p/settle', 'POST',
      settleBody(g1, Object.assign({}, frame1.receipt, { tokens: 999999 }), frame1.text));
    ok('1.3 подделанный объём чека → 401 receipt_signature_invalid',
      tamperTokens.status === 401 && tamperTokens.body.error === 'receipt_signature_invalid', { status: tamperTokens.status });
    const tamperResp = await apiAt(base, '/p2p/settle', 'POST', settleBody(g1, frame1.receipt, frame1.text + ' (подмена)'));
    ok('1.4 чужой ответ к чеку → 422 response_hash_mismatch',
      tamperResp.status === 422 && tamperResp.body.error === 'response_hash_mismatch', { status: tamperResp.status });

    /* ================= ВОПРОС 2: SELF-DEALING ================= */
    section('2. Self-dealing: клиент = воркер (один кошелёк)');

    const sts = Date.now();
    const ssig = nodeCrypto.sign(null, Buffer.from(`TARNET_WORKER_POLL:${selfAddr}:${sts}`, 'utf8'), selfKp.priv).toString('base64');
    await apiAt(base, '/worker/handshake', 'POST', {
      pubkey: selfKp.pub.toString('hex'), timestamp: sts, signature: ssig, claimedAddress: selfAddr,
    });
    await apiAt(base, '/node', 'POST', { address: selfAddr });
    await apiAt(base, '/faucet/claim', 'POST', { address: selfAddr });

    const selfHandler = makeHandler(selfKp.seed, selfAddr);
    const gSelf = buildGrantFor(selfKp.priv, selfKp.pub.toString('hex'), selfAddr);
    const frameSelf = JSON.parse(await selfHandler(JSON.stringify({ type: 'task', grant: gSelf, prompt: 'сам себе' })));
    const balSelfBefore = await bal(selfAddr);
    const selfDeal = await apiAt(base, '/p2p/settle', 'POST', settleBody(gSelf, frameSelf.receipt, frameSelf.text));
    const balSelfAfter = await bal(selfAddr);
    ok('2.1 клиент=воркер на settle → 400 SELF_DEALING',
      selfDeal.status === 400 && selfDeal.body.code === 'SELF_DEALING',
      { status: selfDeal.status, code: selfDeal.body.code });
    ok('2.2 при самоплате ничего не начислено (charged:false, баланс не вырос)',
      selfDeal.body.charged === false && balSelfAfter === balSelfBefore,
      { before: balSelfBefore, after: balSelfAfter });

    /* ================= ВОПРОС 3: ЦЕНА АТАКИ ЧЕРЕЗ ДВА КОШЕЛЬКА ================= */
    section('3. Два кошелька (Sybil): клиент A → воркер B, оба мои');

    const aAddr = (await apiAt(base, '/wallet', 'POST', { publicKeyPem: pemOf(aKp.pub) })).body.address;
    const bts = Date.now();
    const bsig = nodeCrypto.sign(null, Buffer.from(`TARNET_WORKER_POLL:${bAddr}:${bts}`, 'utf8'), bKp.priv).toString('base64');
    await apiAt(base, '/worker/handshake', 'POST', {
      pubkey: bKp.pub.toString('hex'), timestamp: bts, signature: bsig, claimedAddress: bAddr,
    });
    await apiAt(base, '/node', 'POST', { address: bAddr });
    await apiAt(base, '/faucet/claim', 'POST', { address: aAddr });

    const bHandler = makeHandler(bKp.seed, bAddr);

    const aBalBefore = await bal(aAddr);
    const bBalBefore = await bal(bAddr);

    const g3 = buildGrantFor(aKp.priv, aKp.pub.toString('hex'), bAddr);
    const frame3 = JSON.parse(await bHandler(JSON.stringify({ type: 'task', grant: g3, prompt: 'накрутка' })));
    const sybil = await apiAt(base, '/p2p/settle', 'POST', settleBody(g3, frame3.receipt, frame3.text));

    const aBalAfter = await bal(aAddr);
    const bBalAfter = await bal(bAddr);

    const accepted = sybil.status === 201;
    ok('3.1 разные адреса → settle ПРИНЯТ (защита «адреса разные» не ловит 2-кошелёк Sybil)',
      accepted, { status: sybil.status, error: sybil.body?.error, code: sybil.body?.code });

    const feeGross = sybil.body?.breakdown?.feeGrossTar ?? null;
    const feeReward = sybil.body?.breakdown?.feeRewardTar ?? null;
    const rewardTar = sybil.body?.breakdown?.rewardTar ?? null;
    /* В `breakdown` блочной доли отдельным полем НЕТ: `rewardTar` — это
     * workerTotal = fee.worker + block.amount. Блочная эмиссия вынимается
     * вычитанием. Отдельно берём её же из чека леджера (receipt.blockRewardTar),
     * если поле там есть. */
    const blockRewardFromReceipt = sybil.body?.receipt?.blockRewardTar ?? null;
    const blockReward = blockRewardFromReceipt !== null
      ? Number(blockRewardFromReceipt)
      : (rewardTar !== null && feeReward !== null ? Number((rewardTar - feeReward).toFixed(6)) : null);
    console.log(`     A(клиент) баланс: ${aBalBefore} → ${aBalAfter}`);
    console.log(`     B(воркер) баланс: ${bBalBefore} → ${bBalAfter}`);
    console.log(`     разложение: feeGross=${feeGross} feeReward=${feeReward} blockReward≈${blockReward} reward(воркер)=${rewardTar}`);

    ok('3.2 клиент A реально списал микроскопическую комиссию (цена атаки ≈ 0)',
      accepted && aBalBefore !== null && aBalAfter !== null && (aBalBefore - aBalAfter) >= 0 && (aBalBefore - aBalAfter) < 1e-4,
      { spent: aBalBefore - aBalAfter, feeGross });
    ok('3.3 воркер B получил блочную эмиссию из ничего (накрутка работает)',
      accepted && (blockReward ?? 0) > 0 && bBalAfter > bBalBefore,
      { blockReward, gained: bBalAfter - bBalBefore, rewardTar, feeReward });

    // Крутим ещё 5 задач и считаем накопленную эмиссию по /summary.
    const sumBefore = await summary();
    let sybilAccepted = accepted ? 1 : 0;
    let sybilBlockSum = blockReward || 0;
    for (let i = 0; i < 5; i++) {
      const gi = buildGrantFor(aKp.priv, aKp.pub.toString('hex'), bAddr);
      const fr = JSON.parse(await bHandler(JSON.stringify({ type: 'task', grant: gi, prompt: 'накрутка ' + i })));
      const r = await apiAt(base, '/p2p/settle', 'POST', settleBody(gi, fr.receipt, fr.text));
      if (r.status === 201) { sybilAccepted++; sybilBlockSum += r.body.breakdown?.blockRewardTar || 0; }
    }
    const sumAfter = await summary();
    const blockDelta = (Number(sumAfter.totalBlockRewardTar) || 0) - (Number(sumBefore.totalBlockRewardTar) || 0);
    console.log(`     за 6 задач: принято=${sybilAccepted}, сумма блочной эмиссии (по /summary)≈${blockDelta.toFixed(6)} TAR`);
    console.log(`     totalBlockRewardTar: ${sumBefore.totalBlockRewardTar} → ${sumAfter.totalBlockRewardTar}`);

    /* ===== ВОПРОС 3б: закрывает ли это белый список пилота =====
     *
     * Вопрос 3 показывает, что 2-кошелёк Sybil ВЫКАЧИВАЕТ блочную эмиссию —
     * но только если воркер в белом списке (получает bootstrap-вес). На
     * закрытом пилоте (`TARNET_PILOT_WHITELIST` без адреса атакующего)
     * новый узел получает `stake = 0`, значит `ω = √0 × rep = 0`, и блочная
     * доля эмиссии ∝ `cwu × ω` равна нулю. То есть та же атака на проде
     * даёт ровно комиссию — то есть ноль.
     *
     * Это НЕ свойство settle, а свойство экономики: тот же `recordWork`
     * общий с `/work` и `/inference`. Поэтому здесь второй сервер с белым
     * списком, в котором адреса атакующего НЕТ. */
    section('3б. Тот же Sybil на сервере с белым списком БЕЗ адреса атакующего');
    const srv2 = await spawnServer({ TARNET_PILOT_WHITELIST: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' });
    try {
      const base2 = srv2.base;
      const w2 = mkKey();
      const w2Addr = tg.addressFromPublicKey(w2.pub);
      const ts2 = Date.now();
      const sig2 = nodeCrypto.sign(null, Buffer.from(`TARNET_WORKER_POLL:${w2Addr}:${ts2}`, 'utf8'), w2.priv).toString('base64');
      await apiAt(base2, '/worker/handshake', 'POST', { pubkey: w2.pub.toString('hex'), timestamp: ts2, signature: sig2, claimedAddress: w2Addr });
      const node2 = await apiAt(base2, '/node', 'POST', { address: w2Addr });
      const c2 = mkKey();
      const c2Addr = (await apiAt(base2, '/wallet', 'POST', { publicKeyPem: pemOf(c2.pub) })).body.address;
      await apiAt(base2, '/faucet/claim', 'POST', { address: c2Addr });

      const handler2 = makeHandler(w2.seed, w2Addr);
      const g4 = buildGrantFor(c2.priv, c2.pub.toString('hex'), w2Addr);
      const frame4 = JSON.parse(await handler2(JSON.stringify({ type: 'task', grant: g4, prompt: 'sybil вне белого списка' })));
      const r4 = await apiAt(base2, '/p2p/settle', 'POST', settleBody(g4, frame4.receipt, frame4.text));
      const bd4 = r4.body.breakdown || {};
      const block4 = Number(((bd4.rewardTar ?? 0) - (bd4.feeRewardTar ?? 0)).toFixed(6));
      console.log(`     routingWeight=${node2.body.routingWeight} bootstrapGranted=${node2.body.bootstrapGranted} → blockReward≈${block4}`);
      ok('3б.1 вне белого списка воркер получает ω=0 (bootstrap не выдан)',
        Number(node2.body.routingWeight) === 0 && node2.body.bootstrapGranted === false,
        { routingWeight: node2.body.routingWeight, bootstrapGranted: node2.body.bootstrapGranted });
      ok('3б.2 Sybil вне белого списка → блочная эмиссия = 0 (накрутка не работает на закрытом пилоте)',
        r4.status === 201 && block4 === 0,
        { status: r4.status, blockReward: block4, rewardTar: bd4.rewardTar, feeRewardTar: bd4.feeRewardTar });
    } finally {
      srv2.stop();
    }

    /* ================= ИТОГ ================= */
    section(`ИТОГ: ${pass} ✅  ${fail} ❌`);
    const verdict = {
      replayClosed: results.find((r) => r.name.startsWith('1.2b'))?.pass === true
        && results.find((r) => r.name.startsWith('1.2e'))?.pass === true,
      selfDealSameWalletClosed: results.find((r) => r.name.startsWith('2.1'))?.pass === true,
      twoWalletSybilOpen: accepted,
      sybilBlockedByPilotWhitelist: results.find((r) => r.name.startsWith('3б.2'))?.pass === true,
      feeGrossTar: feeGross,
      blockRewardTar: blockReward,
      rewardTar,
      sixTasksBlockEmissionTar: blockDelta,
      pass, fail,
    };
    console.log('\nAUDIT_JSON: ' + JSON.stringify(verdict));
  } finally {
    srv.stop();
    child = null; tmpDir = null;
  }
  process.exit(fail ? 1 : 0);
}

process.on('exit', () => {
  if (child && child.exitCode === null) { try { child.kill('SIGTERM'); } catch (_e) {} }
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_e) {} }
});

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
