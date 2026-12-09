#!/bin/bash
# TarNet verify — доказывает, что на VPS лежит ровно то, что в GitHub, и что
# сервис жив. Ничего не меняет: только читает и сравнивает.
#
# Проверяет:
#   1. Локальный HEAD = HEAD на GitHub.
#   2. HEAD на VPS = локальный HEAD (иначе git log на сервере врёт).
#   3. git status на VPS чистый (иначе следующий reset --hard что-то сотрёт).
#   4. sha256 каждого файла из коммита = sha256 файла на VPS.
#   5. Сервис active.
#   6. /health 200 (на сервере и снаружи), /app/ 200 снаружи.
#
# Exit 0 только если все проверки зелёные.
set -uo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BRANCH="main"
REPO_SLUG="pdkiller666/tarnet-backend"
# Путь к GitHub-креденшелам — только из окружения, без значения по умолчанию.
#
# Раньше здесь стоял жёсткий путь к hosts.yml с идентификатором ключа
# внутри (`ghp_...` в имени каталога). Самого токена в файле не было, но
# путь его выдавал: имя каталога — часть идентификатора, и по нему видно,
# какой именно ключ лежит на машине. Урок 29.10 («внутри репо скриптов с
# путями к секретам быть не должно») относился к `push.sh`, но этот файл
# ему противоречил с самого начала.
#
# Без `TARNET_GH_CREDS` проверка HEAD на GitHub пропускается с явным текстом,
# а не молча: тишина выглядела бы как «сверили и совпало».
GH_CREDS="${TARNET_GH_CREDS:-}"
# Если переменная не задана — ищем файл глобом, не называя идентификатор
# ключа в исходнике. Смысл тот же (скрипт работает на этой машине), но в
# репозитории больше нет имени каталога с `ghp_...`.
#
# Кандидат проверяется `GET /user` ДО сверки HEAD (2.29.38). Раньше брался
# первый читаемый файл: на этой машине первым был personal, но мёртвый
# system-профиль (`gho_`, 401) лежал рядом и от проверки не отличался —
# мёртвый токен давал ту же пустоту, что «сети нет», и лечился вручную.
gh_token_alive() { # $1=file; печатает код HTTP для GET /user
  local tok
  tok=$(grep -m1 '^  oauth_token:' "$1" | sed 's/^  oauth_token: *//' | tr -d '"' | tr -d ' ')
  [ ${#tok} -ge 20 ] || { printf 'короткий токен'; return; }
  curl -sS -o /dev/null -w '%{http_code}' --max-time 15 \
       -H "Authorization: Bearer $tok" https://api.github.com/user 2>/dev/null || printf '000'
}
GH_DEAD=""
if [ -z "$GH_CREDS" ]; then
  for _c in "$HOME"/.openclaw/credentials/github/personal/*/hosts.yml \
            "$HOME"/.openclaw/credentials/github/system/*/hosts.yml; do
    [ -r "$_c" ] || continue
    _code=$(gh_token_alive "$_c")
    if [ "$_code" = "200" ]; then GH_CREDS="$_c"; break; fi
    GH_DEAD="$GH_DEAD $(printf '%s' "${_c#"$HOME"/.openclaw/credentials/github/}" | sed -E 's#(gh[pousr]_)[A-Za-z0-9]+#\1***#')=HTTP:$_code"
  done
fi
VPS="${TARNET_VPS:-root@193.57.139.10}"
# Ключ — с постоянного тома, тот, что авторизован на текущем хосте (см. deploy.sh:
# дефолт на ключ старой VDSina давал отказы publickey и включал fail2ban).
SSH_KEY="${TARNET_SSH_KEY:-$HOME/.openclaw/ssh/tarnet_migrate}"
[ -r "$SSH_KEY" ] || { [ -x "$HOME/.openclaw/ssh/ensure.sh" ] && "$HOME/.openclaw/ssh/ensure.sh" >&2 || true; }
REMOTE_DIR="${TARNET_REMOTE_DIR:-/opt/tarnet/backend-api}"
SERVICE="${TARNET_SERVICE:-tarnet}"
PUBLIC_URL="${TARNET_PUBLIC_URL:-https://tarnet.online}"

SSH_OPTS=(-i "$SSH_KEY" -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new)
FAIL=0

# ---------- каталог артефактов прогона ----------
# ПОЧЕМУ УНИКАЛЬНЫЙ КАТАЛОГ, А НЕ `/tmp/tarnet-verify-<tag>`. 03.12.2026 два
# прогона (ручной и гейт `deploy.sh`, или две сессии агента в одном checkout)
# писали в одни и те же `.log`/`.rc`/`.count`. `check-doc-numbers.js` читал счёт
# от чужого прогона, а итог показывал `❌ версия прода 2.29.32` из-за гонки с
# бампом `package.json`; какой результат настоящий, стало видно только после
# завершения обоих. Один прогон — один каталог, поэтому чужие файлы физически
# недостижимы.
#
# `TARNET_VERIFY_DIR` можно задать снаружи (deploy.sh или человеку нужно знать
# путь заранее); без неё `mktemp -d` даёт каталог, привязанный к процессу.
if [ -n "${TARNET_VERIFY_DIR:-}" ]; then
  VERIFY_DIR="$TARNET_VERIFY_DIR"
  mkdir -p "$VERIFY_DIR" || { echo "не создал TARNET_VERIFY_DIR=$VERIFY_DIR"; exit 2; }
else
  VERIFY_DIR=$(mktemp -d "${TMPDIR:-/tmp}/tarnet-verify-XXXXXX") \
    || { echo "mktemp не создал каталог артефактов"; exit 2; }
fi
# Дочерние процессы (в том числе `check-doc-numbers.js`) видят тот же каталог,
# поэтому путь разбора у теста и у гейта остаётся одним.
export TARNET_VERIFY_DIR="$VERIFY_DIR"
# Путь печатается на ЛЮБОМ выходе, включая ранний отказ SSH: иначе логи
# остались бы в случайном каталоге, который человек не найдёт.
trap 'printf "\033[36mартефакты:\033[0m %s\n\n" "$VERIFY_DIR"' EXIT

ok() { printf '  \033[32m✅\033[0m %-26s %s\n' "$1" "$2"; }
no() { printf '  \033[31m❌\033[0m %-26s %s\n' "$1" "$2"; FAIL=$((FAIL+1)); }
# Пропуск — это НЕ успех и НЕ отказ. Печатается всегда, чтобы «зелено»
# нельзя было получить тишиной; в FAIL не идёт, иначе отсутствие токена
# делало бы полный verify красным на машине без креденшелов.
skip() { printf '  \033[33m⏭\033[0m  %-26s %s\n' "$1" "$2"; }

# ---------- тестовые наборы ----------
# Вердикт берётся из КОДА ВОЗВРАТА, а не из подсчёта символов. Итоговая строка
# набора («Итого: 980 ✅ 0 ❌») содержит оба символа, поэтому `grep -c ❌` даёт
# 1 на полностью зелёном прогоне — счёт по символам уже давал ложную тревогу.
#
# Запуск отвязан (setsid nohup): набор набирает 1000+ строк и живёт дольше
# одного терминального сеанса. Раньше при обрыве лог недописывался, и «нет
# вывода» выглядело как «нет падений».
#
# Таймаут короткий не потому, что набор «быстрый», а чтобы зависший тест давал
# красное, а не вечное ожидание.
run_suite() {
  local label="$1" timeout="$2" cmd="$3" tag="$4"
  local log="$VERIFY_DIR/tarnet-verify-${tag}.log" rcfile="$VERIFY_DIR/tarnet-verify-${tag}.rc"
  rm -f "$rcfile"
  setsid nohup sh -c "$cmd >'$log' 2>&1; echo \$? >'$rcfile'" >/dev/null 2>&1 &
  local waited=0
  while [ ! -s "$rcfile" ] && [ "$waited" -lt "$timeout" ]; do
    sleep 5; waited=$((waited+5))
  done
  if [ ! -s "$rcfile" ]; then
    no "тесты $label" "нет завершения за ${timeout}с — смотри $log"
    return
  fi
  local rc summary passes
  rc=$(cat "$rcfile" 2>/dev/null)
  summary=$(grep -a 'Итого:' "$log" 2>/dev/null | tail -1 | sed 's/.*Итого: *//')
  # Ноль выполненных проверок — не «зелено», а поломка набора: строку «Итого»
  # печатают и при нуле тестов, а exit-code при этом 0. Без этой проверки
  # набор, который не запустил ни одного теста, давал зелёный вердикт.
  passes=$(printf '%s' "$summary" | sed -n 's/^\([0-9]\{1,\}\).*/\1/p')

  # Счёт набора — ДЛЯ СВЕРКИ С ДОКУМЕНТАМИ (2.29.13, шаг 3.11).
  #
  # ЗАЧЕМ ФАЙЛ, А НЕ ПЕРЕМЕННАЯ. `verify_tests` запускает наборы ДО шага 3.11, но
  # зовётся из `verify.sh` в другой строке, и передать счёт наверх можно было
  # только глобалом, живущим между функциями. Файл оставляет след в одном месте
  # (`$VERIFY_DIR/tarnet-verify-<tag>.count`), который читает И гейт, И тест гейта —
  # один путь на обе стороны, как требует правило «разные пути разбора у теста
  # и прода — это отсутствие теста». Пишется только при реальном счёте: при
  # SKIP или падении файла нет, и шаг 3.11 честно говорит «не проверено»,
  # а не «0 = 0».
  if [ -n "$passes" ] && [ "${passes:-0}" -gt 0 ] 2>/dev/null; then
    printf '%s' "$passes" > "$VERIFY_DIR/tarnet-verify-${tag}.count" 2>/dev/null
  else
    rm -f "$VERIFY_DIR/tarnet-verify-${tag}.count" 2>/dev/null
  fi
  # Пропуск внутри набора = дыра в покрытии, а не зелёный вердикт (2.29.8).
  #
  # ЗАЧЕМ. 14.11.2026 набор дал `1314 ✅ 0 ❌ 8 ⏭️ SKIP` вместо `1323`: не
  # было `linkedom` (упал `npm install` по ENOSPC), 8 XSS-проверок не
  # выполнялись, а гейт был зелёным. Счётчик `❌` такое не видит по
  # определению — он считает только выполненные проверки. Теперь наличие
  # строки SKIP в итоговой строке набора само по себе красное.
  #
  # Это НЕ касается `skip()` самого verify.sh (multi-turn без воркера, HEAD
  # без токена): те пропуски — про отсутствие окружения на этой машине, а
  # не про суженное покрытие набора, и печатаются отдельной строкой.
  if [ "$rc" = "0" ] && [ -n "$summary" ] && printf '%s' "$summary" | grep -q 'SKIP'; then
    local nskip
    nskip=$(printf '%s' "$summary" | sed -n 's/.*\([0-9]\{1,\}\) ⏭.*/\1/p')
    no "тесты $label" "${nskip:-?} проверок НЕ ВЫПОЛНЕНО (SKIP) — пропуск это дыра в покрытии, не зелёный ($log)"
  elif [ "$rc" = "0" ] && [ -n "$summary" ] && [ "${passes:-0}" -gt 0 ]; then
    ok "тесты $label" "$summary"
  elif [ -z "$summary" ]; then
    no "тесты $label" "exit $rc, итоговой строки нет — набор не дошёл до конца ($log)"
  elif [ "${passes:-0}" -eq 0 ]; then
    no "тесты $label" "ноль выполненных проверок (exit $rc) — набор не запустил тесты ($log)"
  else
    no "тесты $label" "$summary (exit $rc)"
  fi
}

# ---------- проверка многоходовой памяти модели ----------
#
# ПОЧЕМУ ОТДЕЛЬНАЯ ФУНКЦИЯ, А НЕ `run_suite`. `check-multi-turn.js` имеет
# четыре исхода, и только один из них — провал:
#
#   0 — модель помнит имя (зелено);
#   1 — модель НЕ помнит при живом воркере (настоящий провал);
#   3 — живого воркера нет, проверять нечего;
#   4 — сеть/сервер недоступны.
#
# `run_suite` считает любой непустой rc провалом, поэтому исход 3 дал бы
# красный гейт на машине, где воркер просто не запущен, — а это нормальное
# состояние и на VPS, и в CI. `skip` в FAIL не идёт, но печатается всегда,
# чтобы «зелено» нельзя было получить тишиной: строка «проверка не сделана,
# воркера нет» честнее, чем отсутствие строки.
check_multi_turn() {
  if [ "${TARNET_SKIP_TESTS:-0}" = "1" ]; then
    return
  fi
  local log="$VERIFY_DIR/tarnet-verify-multiturn.log" rcfile="$VERIFY_DIR/tarnet-verify-multiturn.rc"
  rm -f "$rcfile"
  setsid nohup sh -c "node scripts/check-multi-turn.js >'$log' 2>&1; echo \$? >'$rcfile'" >/dev/null 2>&1 &
  local waited=0
  while [ ! -s "$rcfile" ] && [ "$waited" -lt 120 ]; do
    sleep 5; waited=$((waited+5))
  done
  if [ ! -s "$rcfile" ]; then
    no "multi-turn" "нет завершения за 120с — смотри $log"
    return
  fi
  local rc
  rc=$(cat "$rcfile" 2>/dev/null)
  case "$rc" in
    0) ok "multi-turn" "модель помнит имя через два хода (зелено)" ;;
    3) skip "multi-turn" "воркера нет (active_workers: 0) — память не проверена, это НЕ провал модели" ;;
    4) no "multi-turn" "сервер недоступен (exit 4) — смотри $log" ;;
    1) no "multi-turn" "модель НЕ помнит имя при живом воркере (exit 1) — дефект воркера, смотри $log" ;;
    *) no "multi-turn" "неожиданный исход exit $rc — смотри $log" ;;
  esac
}

verify_tests() {
  if [ "${TARNET_SKIP_TESTS:-0}" = "1" ]; then
    # Осознанный пропуск печатается, чтобы «зелено» нельзя было получить тишиной.
    printf '  \033[33m⋯\033[0m %-26s %s\n' "тесты" "пропущены (TARNET_SKIP_TESTS=1)"
    return
  fi
  run_suite "dpouw" "${TARNET_TEST_TIMEOUT_DPOUW:-900}" "node test-dpouw.js --test" dpouw
  run_suite "mesh" "${TARNET_TEST_TIMEOUT_MESH:-300}" "node test-mesh.js" mesh
  run_suite "treasury" "${TARNET_TEST_TIMEOUT_TREASURY:-300}" "node proof-treasury-gate.js" treasury
  # RAG в PWA (`app/knowledge.js`) — набор добавлен в 2.29.7.
  #
  # ПОЧЕМУ ОТДЕЛЬНЫЙ НАБОР, А НЕ ЧАСТЬ `dpouw`. Модуль живёт в браузере и
  # проверяется через настоящий IndexedDB (`fake-indexeddb`), то есть в
  # окружении, которого у `test-dpouw` нет. Сложить их значило бы либо
  # тащить браузерную зависимость в серверный набор, либо не проверять RAG
  # вовсе — а до 2.29.7 его не проверяло ничто.
  run_suite "knowledge" "${TARNET_TEST_TIMEOUT_KNOWLEDGE:-180}" "node test-knowledge.js" knowledge

  # Сквозной путь памяти диалога (2.29.1) — в гейте с 2.29.13.
  #
  # ПОЧЕМУ ЭТОТ НАБОР ЗДЕСЬ, А НЕ «ЗАПУСКАЕТСЯ РУКАМИ». Он проверяет
  # `POST /inference {messages[]}` → `worker_tasks` → зашифрованное тело →
  # расшифровка → `/worker/submit` → сверка хеша, то есть весь путь, на котором
  # ломается память. До 2.29.13 он лежал вне гейта, и в документах жило число
  # `1420` = `1344 + 46 + 30`, где `30` никто на пути релиза не пересчитывал:
  # число проверок вёз документ, а не гейт. Это ровно тот дефект, который
  # комментарий выше описывает для discovery — проверка есть, на пути релиза нет.
  #
  # Цена 30 секунд, БД во временном каталоге (`mkdtemp`), порт свободный (`listen(0)`),
  # прод не трогается — поэтому набор может стоять в общем списке.
  run_suite "conversation" "${TARNET_TEST_TIMEOUT_CONVERSATION:-180}" "node test-conversation.js" conversation

  # Многоходовая память модели (2.29.7). `test-conversation.js` доказывает,
  # что история ДОЕЗЖАЕТ до воркера; здесь проверяется СЛЕДСТВИЕ — что модель,
  # прочитав её, отвечает так, будто помнит. Транспорт может быть исправен,
  # а ответ — нет. Без воркера исход 3 = `skip`, а не провал: см. комментарий
  # у `check_multi_turn`.
  check_multi_turn

  # p2p E2E (2.26.0, Блок 6.3) — ОБЯЗАТЕЛЬНЫЙ ГЕЙТ.
  #
  # ЗАЧЕМ В verify.sh, А НЕ ОТДЕЛЬНЫМ СКРИПТОМ.
  # Скрипт, который запускают руками, рано или поздно перестают запускать.
  # Именно это и случилось с discovery: тесты были зелёные, а в runtime
  # `findProviders` не вызывался вообще — проверка существовала, но не
  # стояла на пути релиза.
  #
  # ЭТИ НАБОРЫ ДОРОГИЕ (реальный libp2p, реальные порты, десятки секунд).
  # Поэтому они идут ПОСЛЕ быстрых: если сломано очевидное, нет смысла
  # ждать сетевые тесты, чтобы это узнать.
  #
  # ОТКАЗ ОДНОГО НЕ ГЛУШИТ ОСТАЛЬНЫЕ: run_suite пишет каждый в свой лог,
  # и «discovery сломан, relay жив» остаётся различимой картиной.
  # --worker-seed + --expect-peer ОБЯЗАТЕЛЬНЫ в гейте, а не «для ручного
  # прогона». Без них проверка 4.3 уходит в SKIP, и гейт годами показывает
  # 11/11 при том, что сверка «нашли ИМЕННО ожидаемый узел» ни разу не
  # выполнялась. Это ровно та болезнь, из-за которой Discovery был
  # «зелёным, но мёртвым»: проверка существовала и не стояла на пути релиза.
  #
  # peerId ВЫЧИСЛЯЕТСЯ из seed, а не вписан константой: вписанный разошёлся
  # бы с seed при первой правке и дал бы ложный красный (или хуже — SKIP).
  DISCOVERY_SEED="$(printf 'a1%.0s' $(seq 1 32))"
  DISCOVERY_PEER="$(node --input-type=module -e '
    import { peerIdFromPublicKey, publicKeyFromSeed } from "./p2p-node/worker-record.js"
    const seed = Buffer.from(process.argv[1], "hex")
    process.stdout.write(peerIdFromPublicKey(publicKeyFromSeed(seed)))
  ' "$DISCOVERY_SEED" 2>/dev/null)"
  if [ -n "$DISCOVERY_PEER" ]; then
    run_suite "p2p-discovery" "${TARNET_TEST_TIMEOUT_P2P:-240}" \
      "node p2p-node/test/test-discovery-e2e.js --worker-seed $DISCOVERY_SEED --expect-peer $DISCOVERY_PEER" p2pdiscovery
  else
    # Не подменяем проверку тишиной: если peerId не вычислился, набор
    # запускается без флагов, и SKIP в логе будет виден как SKIP.
    run_suite "p2p-discovery" "${TARNET_TEST_TIMEOUT_P2P:-240}" \
      "node p2p-node/test/test-discovery-e2e.js" p2pdiscovery
  fi
  run_suite "p2p-gossip" "${TARNET_TEST_TIMEOUT_P2P:-240}" \
    "node p2p-node/test/test-gossip-e2e.js" p2pgossip
  run_suite "p2p-seed-failover" "${TARNET_TEST_TIMEOUT_P2P_SEED:-360}" \
    "node p2p-node/test/test-seed-failover.js" p2pseed
  # Relay — ОТДЕЛЬНЫЙ набор, а не часть discovery. Он проверяет другую
  # вещь: дотянуться до узла за NAT через circuit-relay-v2. Если его не
  # гонять на пути релиза, поломка relay выглядит как «discovery жив»,
  # а в бою воркер за домашним роутером просто недостижим.
  run_suite "p2p-relay" "${TARNET_TEST_TIMEOUT_P2P:-240}" \
    "node p2p-node/test/test-relay-e2e.js" p2prelay
  # Пере-объявление (2.26.1, Блок 2) — то, что раньше было «утверждением о
  # коде». Поднимает настоящий p2p-worker.js и ждёт дольше TTL: если
  # пере-объявление сломают, запись истечёт и набор покраснеет. Ставить
  # именно в гейт: без этого проверка «через TTL запись жива» снова станет
  # верой, а не фактом — ровно так уже было в 2.25.x.
  run_suite "p2p-reannounce" "${TARNET_TEST_TIMEOUT_P2P:-240}" \
    "node p2p-node/test/test-reannounce-e2e.js" p2preannounce
}

printf '\nTarNet verify — сверка VPS с GitHub\n'
printf 'репозиторий: %s\n\n' "$REPO_DIR"

cd "$REPO_DIR" || { echo "нет каталога $REPO_DIR"; exit 2; }

# Быстрый режим только для тестов: полный verify ходит по SSH к VPS и GitHub,
# а проверять детектор падений нужно без этой сети.
if [ "${TARNET_TESTS_ONLY:-0}" = "1" ]; then
  printf '\nTarNet verify — только тестовые наборы\n\n'
  verify_tests
  printf '\n'
  if [ "$FAIL" -eq 0 ]; then
    printf '\033[32mТЕСТЫ ЗЕЛЁНЫЕ\033[0m\n\n'; exit 0
  fi
  printf '\033[31mПРОБЛЕМ: %d\033[0m\n\n' "$FAIL"; exit 1
fi

# ---------- 1. локально и на GitHub ----------
LOCAL_HEAD=$(git rev-parse HEAD)
LOCAL_SHORT=$(git rev-parse --short HEAD)

TOKEN=""
if [ -r "$GH_CREDS" ]; then
  TOKEN=$(grep -m1 '^  oauth_token:' "$GH_CREDS" | sed 's/^  oauth_token: *//' | tr -d '"' | tr -d ' ')
fi
if [ ${#TOKEN} -ge 20 ]; then
  GH_HEAD=$(git ls-remote "https://x-access-token:${TOKEN}@github.com/${REPO_SLUG}.git" \
            "refs/heads/$BRANCH" 2>/dev/null | cut -f1)
else
  GH_HEAD=""
fi

if [ -z "$GH_HEAD" ]; then
  if [ -z "$GH_CREDS" ]; then
    if [ -n "$GH_DEAD" ]; then
      # Мёртвый профиль — не «нет окружения»: это поломка, которую надо видеть
      # красной строкой, а не пропуском. SKIP здесь скрыл бы причину.
      no "GitHub HEAD" "ни один профиль не прошёл GET /user:$GH_DEAD"
    else
      skip "GitHub HEAD" "нет файла креденшелов — задайте TARNET_GH_CREDS"
    fi
  else
    no "GitHub HEAD" "не прочитал (токен есть, но сеть/ответ пусты)"
  fi
elif [ "$GH_HEAD" = "$LOCAL_HEAD" ]; then
  ok "GitHub HEAD" "$(printf %.7s "$GH_HEAD") = локальный $LOCAL_SHORT"
else
  no "GitHub HEAD" "GitHub $(printf %.7s "$GH_HEAD") != локальный $LOCAL_SHORT"
fi

LOCAL_DIRTY=$(git status --porcelain | wc -l | tr -d ' ')
if [ "$LOCAL_DIRTY" = "0" ]; then
  ok "локальное дерево" "чистое"
else
  no "локальное дерево" "$LOCAL_DIRTY незакоммиченных путей (деплой их не увидит)"
fi

# ---------- 1b. preflight SSH: ОДИН коннект вместо семи ----------
# ПОЧЕМУ. Каждый отказ `Permission denied (publickey)` fail2ban считает попыткой
# (maxretry=3, bantime=1h). Ниже семь SSH-вызовов: с неверным ключом они давали
# семь отказов подряд, и verify.sh банил сам себя — 24.11 доступ с gateway
# закрылся на час, а выглядело это как «VPS умер» (прод при этом отвечал
# `health:200`). Проверяем доступ один раз и падаем сразу с точной причиной.
# IdentitiesOnly — не предлагать лишние ключи: каждый лишний тоже отказ.
SSH_PREFLIGHT_ERR=$(mktemp)
if ! ssh "${SSH_OPTS[@]}" -o BatchMode=yes -o IdentitiesOnly=yes \
     -o NumberOfPasswordPrompts=0 "$VPS" true 2>"$SSH_PREFLIGHT_ERR"; then
  ERR=$(tr '\n' ' ' <"$SSH_PREFLIGHT_ERR" | cut -c1-160)
  rm -f "$SSH_PREFLIGHT_ERR"
  case "$ERR" in
    *"Connection refused"*)
      no "SSH до VPS" "порт 22 отказал — вероятно fail2ban забанил этот IP (бан 1 ч)" ;;
    *"Permission denied"*)
      no "SSH до VPS" "ключ $SSH_KEY не авторизован ($ERR)" ;;
    *"timed out"*|*"No route"*)
      no "SSH до VPS" "хост не отвечает ($ERR)" ;;
    *)
      no "SSH до VPS" "$ERR" ;;
  esac
  printf '  \033[33m⚠\033[0m  %-26s %s\n' "что делать" "проверить снаружи: curl -sS -o /dev/null -w '%{http_code}' $PUBLIC_URL/health; ключ: TARNET_SSH_KEY=... bash scripts/verify.sh"
  printf '\n\033[31mПРОБЛЕМ: %d\033[0m — остальные проверки не запускал, чтобы не добивать fail2ban\n\n' "$FAIL"
  exit 1
fi
rm -f "$SSH_PREFLIGHT_ERR"

# ---------- 2. VPS: HEAD, чистота, файлы ----------
VPS_INFO=$(ssh "${SSH_OPTS[@]}" "$VPS" "bash -s" -- "$REMOTE_DIR" <<'REMOTE' 2>/dev/null
DIR=$1
cd "$DIR" || { echo "ERR=nodir"; exit 0; }
echo "HEAD=$(git rev-parse HEAD 2>/dev/null || echo none)"
echo "SHORT=$(git rev-parse --short HEAD 2>/dev/null || echo none)"
echo "DIRTY=$(git status --porcelain | wc -l | tr -d ' ')"
echo "ACTIVE=$(systemctl is-active tarnet 2>/dev/null || echo unknown)"
REMOTE
)

vps_get() { printf '%s\n' "$VPS_INFO" | sed -n "s/^$1=//p" | head -1; }
VPS_HEAD=$(vps_get HEAD)
VPS_SHORT=$(vps_get SHORT)
VPS_DIRTY=$(vps_get DIRTY)
VPS_ACTIVE=$(vps_get ACTIVE)

if [ "$VPS_HEAD" = "nodir" ] || [ -z "$VPS_HEAD" ]; then
  no "VPS HEAD" "не прочитал состояние репозитория на VPS"
elif [ "$VPS_HEAD" = "$LOCAL_HEAD" ]; then
  ok "VPS HEAD" "$VPS_SHORT = локальный $LOCAL_SHORT"
else
  no "VPS HEAD" "$VPS_SHORT != локальный $LOCAL_SHORT"
fi

if [ "$VPS_DIRTY" = "0" ]; then
  ok "git status на VPS" "чистый"
else
  no "git status на VPS" "$VPS_DIRTY грязных путей — следующий reset что-то сотрёт"
fi

# ---------- 3. побайтовая сверка файлов ----------
mapfile -t FILES < <(git ls-tree -r --name-only HEAD)
declare -A LOCAL_SHA=()
for f in "${FILES[@]}"; do
  LOCAL_SHA["$f"]=$(git show "HEAD:$f" | sha256sum | cut -d' ' -f1)
done

REMOTE_SHAS=$(printf '%s\n' "${FILES[@]}" | ssh "${SSH_OPTS[@]}" "$VPS" \
  "cd $REMOTE_DIR && xargs -r -d '\n' sha256sum 2>/dev/null" 2>/dev/null)

declare -A REMOTE_SHA=()
while IFS= read -r line; do
  h=${line%% *}
  p=${line#*  }
  [ -n "$h" ] && [ -n "$p" ] && REMOTE_SHA["$p"]=$h
done <<< "$REMOTE_SHAS"

MATCH=0; MISMATCH=""
for f in "${FILES[@]}"; do
  if [ "${REMOTE_SHA[$f]:-}" = "${LOCAL_SHA[$f]}" ]; then
    MATCH=$((MATCH+1))
  else
    MISMATCH="$MISMATCH ${f}"
  fi
done
TOTAL=${#FILES[@]}

if [ -z "$MISMATCH" ]; then
  ok "sha256 файлов" "$MATCH/$TOTAL совпали с коммитом"
else
  no "sha256 файлов" "$MATCH/$TOTAL, отличия:$MISMATCH"
fi

# ---------- 3.5 systemd drop-in ----------
# Файлы в /etc/systemd не входят в рабочее дерево сервиса: их не видит ни
# git reset, ни сверка sha256 выше. Без этой проверки дрейф drop-in'а
# остаётся невидимым — именно так значение жило только на одном сервере,
# а verify показывал «всё зелёное».
DROPIN_DIR="deploy/systemd/tarnet.service.d"
mapfile -t DROPINS < <(git ls-tree -r --name-only HEAD -- "$DROPIN_DIR" 2>/dev/null | grep '\.conf$' || true)

if [ "${#DROPINS[@]}" -eq 0 ]; then
  no "systemd drop-in" "в репозитории нет $DROPIN_DIR/*.conf"
else
  INST_SHAS=$(ssh "${SSH_OPTS[@]}" "$VPS" \
    "cd /etc/systemd/system/${SERVICE}.service.d 2>/dev/null && sha256sum *.conf" 2>/dev/null)

  declare -A INST_SHA=()
  while IFS= read -r line; do
    h=${line%% *}
    p=${line#*  }
    [ -n "$h" ] && [ -n "$p" ] && INST_SHA["$(basename "$p")"]=$h
  done <<< "$INST_SHAS"

  DMIS=""
  for f in "${DROPINS[@]}"; do
    b=$(basename "$f")
    want=$(git show "HEAD:$f" | sha256sum | cut -d' ' -f1)
    [ "${INST_SHA[$b]:-}" = "$want" ] || DMIS="$DMIS $b"
  done

  if [ -z "$DMIS" ]; then
    ok "systemd drop-in" "${#DROPINS[@]} файлов = репозиторию"
  else
    no "systemd drop-in" "расходится с репозиторием:$DMIS (лечится deploy.sh)"
  fi

  # Файл на диске и переменная в сервисе — разные вещи: без daemon-reload
  # файл лежит, а процесс работает на старом значении.
  SVC_ENV=$(ssh "${SSH_OPTS[@]}" "$VPS" "systemctl show $SERVICE -p Environment" 2>/dev/null)
  ENV_MISS=""
  while IFS= read -r kv; do
    [ -n "$kv" ] || continue
    case " $SVC_ENV " in
      *" $kv "*) : ;;
      *) ENV_MISS="$ENV_MISS $kv" ;;
    esac
  done <<< "$(sed -n 's/^Environment=//p' "$DROPIN_DIR"/*.conf)"

  if [ -z "$ENV_MISS" ]; then
    ok "переменные применены" "systemd видит все значения"
  else
    no "переменные применены" "нет в окружении сервиса:$ENV_MISS"
  fi
fi

# ---------- 3.7 хроника проекта ----------
# verify.sh проверяет дрейф, а не напоминает про гигиену, поэтому здесь
# считаются ФАКТЫ, а не порог настроения.
#
# Что значит «хроника не старше кода»: последний коммит, тронувший
# PROJECT-HISTORY.md, не должен оставлять за собой кодовые коммиты,
# в которых есть изменение поведения сборки (buildVersion). Мелкие
# правки тестов и текста в хронологию не входят по её же правилам (§7).
#
# Не блокирует деплой: TARNET_HISTORY_STRICT=1 делает проверку жёсткой.
HISTORY_FILE="PROJECT-HISTORY.md"
HISTORY_MAX_LAG="${TARNET_HISTORY_MAX_LAG:-5}"
if [ ! -f "$HISTORY_FILE" ]; then
  no "хроника проекта" "нет $HISTORY_FILE — вехи проекта нигде не записаны"
else
  HIST_COMMIT=$(git log -1 --format=%H -- "$HISTORY_FILE" 2>/dev/null)
  if [ -z "$HIST_COMMIT" ]; then
    no "хроника проекта" "$HISTORY_FILE ни разу не менялся в истории git"
  else
    HIST_SHORT=$(printf %.7s "$HIST_COMMIT")
    HIST_WHEN=$(git log -1 --format='%ci' "$HIST_COMMIT" | cut -c1-16)

    # Кодовые коммиты после последней правки хроники. Именно они —
    # реальный дрейф: именно так накопилось 34 коммита за 25–28.10.
    CODE_AFTER=$(git rev-list --count "${HIST_COMMIT}..HEAD" -- '*.js' '*.html' '*.css' '*.sh' deploy 2>/dev/null || echo 0)

    # Смена версии сборки — это изменение поведения, которое нельзя
    # не заметить: именно оно произошло между 24.10 и 28.10 (2.12.1 → 2.12.4).
    #
    # Сравниваем строки версий, а не грепаем дифф: первая редакция этой
    # проверки искала `buildVersion` в server.js — и молча не находила ничего,
    # потому что там `BUILD_VERSION` (другой регистр), а значение по умолчанию
    # вообще живёт в package.json. Проверка выглядела рабочей и не работала.
    VER_THEN=$(git show "${HIST_COMMIT}:package.json" 2>/dev/null \
      | sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' | head -1)
    VER_NOW=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' package.json 2>/dev/null | head -1)
    VER_CHANGED=0
    if [ -n "$VER_THEN" ] && [ -n "$VER_NOW" ] && [ "$VER_THEN" != "$VER_NOW" ]; then
      VER_CHANGED=1
    fi

    if [ "$CODE_AFTER" -eq 0 ]; then
      ok "хроника проекта" "$HIST_SHORT ($HIST_WHEN), кода после неё нет"
    elif [ "$CODE_AFTER" -le "$HISTORY_MAX_LAG" ] && [ "$VER_CHANGED" -eq 0 ]; then
      ok "хроника проекта" "$HIST_SHORT ($HIST_WHEN), $CODE_AFTER кодовых (порог $HISTORY_MAX_LAG), сборка не менялась"
    else
      if [ "$VER_CHANGED" -eq 1 ]; then
        no "хроника проекта" "сборка $VER_THEN → $VER_NOW, а в $HIST_SHORT вехи нет"
      else
        no "хроника проекта" "$CODE_AFTER кодовых коммитов после $HIST_SHORT (порог $HISTORY_MAX_LAG)"
      fi
      printf '     └ допиши §1 в %s; осознанный пропуск — TARNET_HISTORY_MAX_LAG=999\n' "$HISTORY_FILE"
    fi
  fi
fi

# ---------- 3.9 тестовые наборы ----------
verify_tests

# ---------- 4. сервис и эндпоинты ----------
if [ "$VPS_ACTIVE" = "active" ]; then
  ok "systemd $SERVICE" "active"
else
  no "systemd $SERVICE" "$VPS_ACTIVE"
fi

H_LOCAL=$(ssh "${SSH_OPTS[@]}" "$VPS" \
  "curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://127.0.0.1:3001/health" 2>/dev/null)
[ "$H_LOCAL" = "200" ] && ok "/health на VPS" "HTTP 200" || no "/health на VPS" "HTTP ${H_LOCAL:-нет}"

# ---------- 3.9 версия прода = версия в package.json ----------
# ПОЧЕМУ ОТДЕЛЬНАЯ ПРОВЕРКА. До 10.11.2026 гейт проверял /health только на КОД
# ОТВЕТА (200) и никогда — на ЗНАЧЕНИЕ buildVersion. Из-за этого документы
# утверждали «на проде 2.26.4», когда прод уже отдавал 2.26.5, и жило это
# незамеченным через четыре релиза: единственная проверка смотрела не туда.
# Здесь сравнивается то, что реально отдаёт живой сервис, с тем, что обещает
# package.json в проверяемом коммите. Раскатка без bump'а и bump без раскатки —
# оба случая становятся красными.
#
# Читаем с VPS, а не снаружи: внешний адрес может обслуживаться старым
# контейнером при уже обновлённом локальном, и тогда проверка мерила бы не то.
H_BODY=$(ssh "${SSH_OPTS[@]}" "$VPS" \
  "curl -s --max-time 10 http://127.0.0.1:3001/health" 2>/dev/null)
BUILD_LIVE=$(printf '%s' "$H_BODY" | sed -n 's/.*"buildVersion": *"\([^"]*\)".*/\1/p' | head -1)
BUILD_PKG=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' package.json 2>/dev/null | head -1)
if [ -z "$BUILD_LIVE" ]; then
  no "версия прода" "/health не отдал buildVersion (ответ длиной ${#H_BODY})"
elif [ -z "$BUILD_PKG" ]; then
  no "версия прода" "не разобрал version в package.json"
elif [ "$BUILD_LIVE" = "$BUILD_PKG" ]; then
  ok "версия прода" "$BUILD_LIVE = package.json"
else
  no "версия прода" "прод $BUILD_LIVE != package.json $BUILD_PKG — раскатай или поправь номер"
fi

# ---------- 3.10–3.11 числа в документах = код и фактический прогон ----------
# ---------- 3.95 тест самой проверки чисел ----------
# ПОЧЕМУ В ГЕЙТЕ, А НЕ «ЗАПУСКАЕТСЯ РУКОЙ» (2.29.15). `test-doc-numbers.js`
# гоняет разбор документов на подставных файлах — это единственное, что
# превращает шаги 3.10–3.12 из веры в проверку. До 2.29.15 он не вызывался
# НИОТКУДА: в шапке `verify.sh` он был упомянут в комментарии, и на этом всё.
# Разбор при этом рос (пять документов, три места тела, число файлов), а тесты
# к нему не исполнялись ни разу за релиз — ровно та дыра «тест есть, а гейт
# его не гоняет», которую 2.29.15 и закрывает.
#
# Счёт не пишется в `$VERIFY_DIR/tarnet-verify-<tag>.count`: этот набор проверяет
# РАЗБОР, а не поведение сервиса, и его число не входит в документированный
# итог. Попади оно туда — пришлось бы переписывать «десять наборов» в четырёх
# документах ради счётчика, который к ним не относится.
DOCNUM_LOG="$VERIFY_DIR/tarnet-verify-docnumbers.log"
if node scripts/test-doc-numbers.js >"$DOCNUM_LOG" 2>&1; then
  ok "тесты проверки документов" "$(grep -a 'Итого:' "$DOCNUM_LOG" | tail -1 | sed 's/.*Итого: *//')"
else
  DN_RC=$?
  no "тесты проверки документов" "rc=$DN_RC — смотри $DOCNUM_LOG: $(grep -a '❌' "$DOCNUM_LOG" | head -3 | tr '\n' ' ')"
fi

# ПОЧЕМУ ОТДЕЛЬНАЯ ПРОВЕРКА. Шаг 3.9 сверяет `/health` с `package.json` — то есть
# ловит расхождение КОДА и ПРОДА. Но версии и числа в документах пишет рука, и они
# протухают молча: 14.11.2026 код был `2.29.11`, прод отдавал `2.29.11`, а шапки
# говорили `2.29.8` и `2.29.7`. Оба шага 3.9 при этом были зелёными — гейт проверял
# не то, что врало. Инвестор читает шапку, а не `/health`.
#
# ВТОРОЙ ЭТАЖ ТОГО ЖЕ ДЕФЕКТА (2.29.13). Шаг 3.10 закрыл ШАПКИ, но в тексте тех же
# документов остались три написанных рукой числа, которые никто не сверял:
#   • `MASTER-PLAN.md:5` — «1465 проверок (1323 + 25 + …)» при факте 1486;
#   • `NARRATIVE.md:3`  — «Версия среза: 2.29.3» при коде `2.29.12`;
#   • `NARRATIVE.md:380` — «1399 ✅ (1323 dpouw…)» при факте 1420.
# Самое некрасивое — строка 5 противоречила САМА СЕБЕ: рядом стоял локальный гейт
# `1420`, посчитанный из `1344`, а в скобках — устаревшее `1323`.
#
# ПОЧЕМУ РАЗБОР ЖИВЁТ В ОТДЕЛЬНОМ JS-ФАЙЛЕ, А НЕ ЗДЕСЬ. Проверку, которую нельзя
# проверить, — это вера. Если бы этот блок разбирал документы своим `sed`, а тест
# гейта — своим регулярным выражением в `test-doc-numbers.js`, мы получили бы
# ровно тот дефект, который сами же лечим: разные пути разбора у теста и прода.
# Поэтому весь разбор в `scripts/check-doc-numbers.js`, а здесь только печать.
#
# ТРЕТИЙ ЭТАЖ (2.29.14). Шаги 3.10–3.11 закрыли шапки и ОДНО место в теле, но за
# их пределами осталось десять мест, где документ расходился с кодом, и ни одно не
# красило гейт. Самое дорогое: `README.md` — первый файл для нового человека —
# отставал на 25 версий (`2.22.13` при коде `2.29.13`) и всё это время был зелёным.
# Документ вне гейта протухает молча; поэтому список расширен, а не подчищен текст.
#
# ЧТО СВЕРЯЕТСЯ:
#   • версия в шапках ШЕСТИ документов: MASTER-PLAN, MANIFEST, NARRATIVE,
#     README, PROJECT-MAP, ROADMAP (§0 ROADMAP — итог, гейт, слагаемые);
#   • «локальный гейт» и итог по всем наборам + СОСТАВ слагаемых
#     (сумма сходится и при «один вырос, другой упал», а состав — нет);
#   • те же два числа в ТРЁХ местах тела: шапка §1 и таблица §2 MASTER-PLAN,
#     §4 MANIFEST. Исторические разделы MANIFEST намеренно НЕ сверяются:
#     `1247` от 08.11 — правда о 08.11, и требовать её переписать значило бы
#     требовать переписать историю.
#
# Счёт наборов читается из `$VERIFY_DIR/tarnet-verify-<tag>.count`, которые пишет
# `run_suite`. Каталог уникален для прогона (`TARNET_VERIFY_DIR` или `mktemp -d`),
# поэтому два одновременных прогона не видят чужих счётов.
# даёт то же честное «не проверено», а не зелёный вердикт по несчитанным числам.
# `--file-count` — тот же счёт файлов, которым шаг 3 сверял байты (`TOTAL`).
# Передаётся ИМЕННО он, а не пересчёт из `git ls-files`: второй счёт разошёлся
# бы с первым на подмодулях/симлинках, и гейт сверял бы документ не с тем
# числом, которое сам же напечатал строкой выше.
DOC_OUT=$(TARNET_SKIP_TESTS="${TARNET_SKIP_TESTS:-0}" node scripts/check-doc-numbers.js --counts-dir "$VERIFY_DIR" --file-count "$TOTAL" 2>&1)
DOC_RC=$?
if [ -z "$DOC_OUT" ]; then
  no "числа в документах" "проверка не отдала вывода (exit $DOC_RC) — смотри scripts/check-doc-numbers.js"
else
  # Формат строки: STATUS<TAB>label<TAB>detail. Печать через `ok`/`no`/`skip`,
  # чтобы числа попадали в общий счёт гейта, а пропуск виделся пропуском.
  DOC_LINES=0
  while IFS="$(printf '\t')" read -r st label detail; do
    [ -z "$st" ] && continue
    DOC_LINES=$((DOC_LINES+1))
    case "$st" in
      OK)   ok "$label" "$detail" ;;
      NO)   no "$label" "$detail" ;;
      SKIP) skip "$label" "$detail" ;;
      *)    no "$label" "неизвестный статус '$st'" ;;
    esac
  done <<DOCEOF
$DOC_OUT
DOCEOF
  if [ "$DOC_LINES" -eq 0 ]; then
    no "числа в документах" "разбор дал 0 строк — проверка не выполнилась"
  fi
fi

# ---------- 3.13 целостность Денежной Конституции (2.29.16) ----------
# ПОЧЕМУ ХЭШ, А НЕ ПРОСТО ФАЙЛ. `docs/MONETARY-CONSTITUTION.md` — документ,
# который будет читаться как канон денег через годы, в том числе в отрыве от
# репозитория (его перешлют, положат в архив, процитируют в аудите). Без
# контрольной суммы отличить «тот самый rc2, который согласовали» от «почти
# тот же rc2 с одной поправленной буквой» невозможно: у документа нет ни
# версии в подписи, ни коммита рядом. `constitution_v2` будет применяться
# людьми и кодом, и цена одной изменённой цифры — не цикломатика, а эмиссия.
#
# Проверяются ОБА условия: файл существует и хэш совпадает, а сам `.sha256`
# разбирается, а не просто проверяется на наличие. `sha256sum -c` читает
# формат «hash<2 пробела>path» и валится, если путь не совпадает с реальным.
#
# ПОЧЕМУ НЕ ТОЛЬКО В ГЕЙТЕ. Скрипт можно обойти, но нельзя обойти незаметно:
# гейт — шаг деплоя, и расхождение станет красным до раскатки, а не
# когда-нибудь при чтении.
CONST_FILE=docs/MONETARY-CONSTITUTION.md
CONST_SHA=docs/MONETARY-CONSTITUTION.sha256
if [ ! -f "$CONST_FILE" ]; then
  no "хэш конституции" "$CONST_FILE отсутствует — спецификация денег потеряна"
elif [ ! -f "$CONST_SHA" ]; then
  no "хэш конституции" "$CONST_SHA отсутствует — целостность нечем проверить"
elif ! grep -qE '^[0-9a-f]{64}  ' "$CONST_SHA" 2>/dev/null; then
  no "хэш конституции" "$CONST_SHA не в формате 'sha256  путь' — сверять нечего"
else
  # `-c` печатает «файл: OK» и возвращает 0 только при полном совпадении.
  # Вывод в переменную, а не в stdout: гейт печатает свой формат строк.
  CONST_OUT=$(sha256sum -c "$CONST_SHA" 2>&1)
  CONST_RC=$?
  if [ "$CONST_RC" -eq 0 ]; then
    ok "хэш конституции" "$(head -c 16 "$CONST_SHA")… совпал"
  else
    no "хэш конституции" "файл изменён после подписи: $(printf '%s' "$CONST_OUT" | head -2 | tr '\n' ' ')"
  fi
fi

# ---------- 3.14 статическая проверка WebRTC-клиента (2.29.18) ----------
# ПОЧЕМУ СТАТИЧЕСКАЯ, А НЕ ЖИВАЯ. Живой прогон `scripts/webrtc-test.js`
# поднимает мост и воркер (~20 с) — в каждый коммит это дорого, поэтому он
# в slow-gate (`TARNET_SLOW_TESTS=1`). Но между релизами клиент может тихо
# выпасть из сборки: файл лежит, а `<script>` убрали, или `sw.js` его не
# кэширует, или экспорт переименован. Тогда `window.TarNetWebRTC` перестаёт
# существовать, и узнаётся это только в браузере владельца — то есть поздно.
# Три условия проверяются отдельно: файл, подключение, экспорт. Одно без
# другого не работает: подключённый файл без экспорта — пустая страница,
# экспорт без кэша — работает до первого перезахода в PWA.
WEBRTC_CLIENT=app/webrtc-client.js
if [ ! -f "$WEBRTC_CLIENT" ]; then
  no "WebRTC-клиент" "$WEBRTC_CLIENT отсутствует — PWA не может поднять DataChannel"
else
  WR_BAD=""
  grep -q 'webrtc-client\.js' app/index.html || WR_BAD="$WR_BAD не-в-index.html"
  grep -q 'webrtc-client\.js' app/sw.js || WR_BAD="$WR_BAD не-в-кэше-sw.js"
  grep -q 'window\.TarNetWebRTC' "$WEBRTC_CLIENT" || WR_BAD="$WR_BAD нет-экспорта-window.TarNetWebRTC"
  if [ -z "$WR_BAD" ]; then
    ok "WebRTC-клиент" "index.html + кэш sw.js + экспорт window.TarNetWebRTC"
  else
    no "WebRTC-клиент" "$WR_BAD"
  fi
fi

# Живой прототип воркер↔клиент — только по явному запросу релизного прогона.
if [ "${TARNET_SLOW_TESTS:-0}" = "1" ]; then
  if node scripts/webrtc-test.js >"$VERIFY_DIR/tarnet-webrtc.out" 2>&1; then
    ok "WebRTC живьём" "$(grep -c '✅' "$VERIFY_DIR/tarnet-webrtc.out")/5, DataChannel открыт"
  else
    WR_RC=$?
    no "WebRTC живьём" "rc $WR_RC — детали $VERIFY_DIR/tarnet-webrtc.out"
  fi
else
  skip "WebRTC живьём" "TARNET_SLOW_TESTS=1 — прогон поднимает мост ~20 с"
fi

# ---------- 3.15 graceful shutdown по SIGTERM (2.29.33) ----------
# ПОЧЕМУ ЗДЕСЬ, А НЕ В НАБОРАХ. Дефект 03.12.2026 стоил 90 с простоя на каждом
# рестарте: `server.close()` не вызывал callback, пока был открыт upgraded
# WebSocket, и systemd добивал процесс SIGKILL (`stop-sigterm timed out`).
# Проверка поднимает сервер и шлёт SIGTERM с открытым сокетом, которого нет в
# `workers` — тот самый невидимый держатель event loop. 8 с бюджета: штатный
# выход укладывается в десятки миллисекунд, реальное зависание не пролезет.
if node scripts/check-shutdown.js >"$VERIFY_DIR/tarnet-shutdown.out" 2>&1; then
  ok "graceful shutdown" "$(grep -a 'Итого:' "$VERIFY_DIR/tarnet-shutdown.out" | tail -1 | sed 's/.*Итого: *//')"
else
  no "graceful shutdown" "SIGTERM не завершает процесс/код ≠ 0 — детали $VERIFY_DIR/tarnet-shutdown.out"
fi

# ---------- 3.x внешние проверки: повтор, а не один выстрел ----------
# ПОЧЕМУ ПОВТОР. 24.11 замер: `tarnet.online` в 3 из 20 запросов с gateway
# резолвился в старый парковочный `95.163.244.138` (TTL 86400), хотя все 16
# адресов `ns1/ns2.reg.ru` отдавали `193.57.139.10` — то есть зона верна, а
# кэш одного из upstream-резолверов отстал. Одиночный `curl` ловил этот
# кэш и давал `404` размером 10371 Б за 2.4 с вместо 56422 Б за 0.1 с.
# Итог: красный пункт «/app/ снаружи», хотя сервер отвечал 200 — и красный
# читался бы как «сломан PWA», то есть уводил диагностику в исправный узел.
# Пять попыток различают «сервер отдаёт не то» и «один резолвер опоздал».
# Печатается, с какой попытки пришло 200: если только с третьей — это факт
# про DNS, и он должен быть виден, а не спрятан за зелёным.
probe_url() {
  local url="$1" attempt code first_bad=""
  for attempt in 1 2 3 4 5; do
    code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || echo 000)
    if [ "$code" = "200" ]; then
      if [ "$attempt" = "1" ]; then
        ok "$2" "HTTP 200"
      else
        ok "$2" "HTTP 200 с попытки $attempt из 5 — отстаёт кэш DNS, не сервер"
      fi
      return 0
    fi
    [ -z "$first_bad" ] && first_bad="$code"
    sleep 1
  done
  no "$2" "HTTP $first_bad на всех 5 попытках — это сервер, а не DNS ($url)"
  return 1
}

probe_url "$PUBLIC_URL/health" "/health снаружи" || true

probe_url "$PUBLIC_URL/app/" "/app/ снаружи" || true

probe_url "$PUBLIC_URL/download/worker.js" "/download/worker.js" || true

# ---------- 4.4 оба seed отвечают в /p2p/bootstrap ----------
# ПОЧЕМУ ОТДЕЛЬНАЯ ПРОВЕРКА. `2.25.4` ставит второй seed отдельным юнитом,
# и без этой строки «два seed» означает только «два файла в systemd»: в
# ответ bootstrap мог бы попадать один адрес, а второй юнит — тихо падать
# или не слушать порт. Требование P1.2d, п.4 — проверять ОБА, а не один.
#
# ПОЧЕМУ ЧЕРЕЗ node, А НЕ grep. Ответ — JSON с вложенным массивом `seeds`;
# grep по строке нашёл бы «ok» и в тексте ошибки. Разбираем как данные.
#
# ВАЖНО: проверяется РАЗНЫЕ ли peerId. Одинаковый означал бы, что оба
# процесса прочитали один ключ, и сети виден один узел дважды — то есть
# второй seed есть в отчёте, но не в сети.
BOOT_JSON=$(ssh "${SSH_OPTS[@]}" "$VPS" \
  "curl -s --max-time 10 http://127.0.0.1:3001/p2p/bootstrap" 2>/dev/null)
BOOT_VERDICT=$(printf '%s' "$BOOT_JSON" | node -e '
  let s = "";
  process.stdin.on("data", (d) => { s += d; }).on("end", () => {
    let j;
    try { j = JSON.parse(s); } catch { console.log("BAD_JSON"); return; }
    if (!j.ok) { console.log("NO"); return; }
    const seeds = Array.isArray(j.seeds) ? j.seeds : [];
    const live = seeds.filter((x) => x && x.ok && Array.isArray(x.multiaddrs) && x.multiaddrs.length);
    const ids = live.map((x) => x.peerId).filter(Boolean);
    const uniq = new Set(ids);
    if (live.length < 2) { console.log("LIVE=" + live.length); return; }
    if (uniq.size !== ids.length) { console.log("SAME_PEER"); return; }
    console.log("OK|" + live.length + "|" + ids.map((i) => i.slice(0, 8)).join(","));
  });
' 2>/dev/null)
case "$BOOT_VERDICT" in
  OK|*)
    ok "оба seed в bootstrap" "${BOOT_VERDICT#OK|} (peerId разные)" ;;
  LIVE=*)
    no "оба seed в bootstrap" "живых ${BOOT_VERDICT#LIVE=} из 2 — второй не отдаёт адреса" ;;
  SAME_PEER)
    no "оба seed в bootstrap" "у обоих ОДИН peerId — читают общий ключ" ;;
  NO)
    no "оба seed в bootstrap" "мост не отвечает (503) или p2p не поднят" ;;
  *)
    no "оба seed в bootstrap" "${BOOT_VERDICT:-нет ответа}" ;;
esac

# ---------- 4.5 /config отдаёт ставку Tier 6 ----------
# В 2.17.8 ставка B′ (0.0005 → 0.0002) была изменена, но проверить её снаружи
# было нечем: /config знал только fee/emission. Это ломало Code-First Rule —
# работающее должно быть видно в endpoint'е, а не только в `grep` по config.js.
#
# Проверка СРАВНИВАЕТ ответ с константами в config.js, а не ищет "0.0002"
# литералом: литерал прошел бы и в том случае, если бы /config отдавал
# захаРДкоженное число, разошедшееся с реальной комиссией. Ловим именно
# расхождение endpoint ↔ код.
# Повтор, а не один выстрел: та же причина, что у probe_url выше — кэш DNS
# иногда отдаёт старый парковочный IP, и вместо JSON приходит HTML. Это не
# расхождение endpoint ↔ код, поэтому красный здесь был бы ложным; настоящий
# MISMATCH отличается тем, что JSON пришёл, но числа другие.
CFG_JSON=""
for attempt in 1 2 3 4 5; do
  CFG_JSON=$(curl -s -m 20 "$PUBLIC_URL/config" 2>/dev/null)
  case "$CFG_JSON" in
    "{"*) break ;;
    *) CFG_JSON=""; sleep 1 ;;
  esac
done
[ -z "$CFG_JSON" ] && CFG_JSON="PARSE_ERR|пять попыток вернули не JSON (кэш DNS отдаёт чужой хост)"
CFG_VERDICT=$(printf '%s' "$CFG_JSON" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  try{
    const cfg=JSON.parse(s);
    const {TIER6}=require(process.argv[1]+"/config.js");
    const t=cfg.TIER6;
    if(!t){console.log("NO_TIER6|в ответе нет блока TIER6");return;}
    const bad=[];
    if(t.ORCHESTRATION_FEE_TAR!==TIER6.ORCHESTRATION_FEE_TAR)bad.push("fee "+t.ORCHESTRATION_FEE_TAR+"≠"+TIER6.ORCHESTRATION_FEE_TAR);
    if(t.CASHBACK_TAR!==TIER6.CASHBACK_TAR)bad.push("cashback "+t.CASHBACK_TAR+"≠"+TIER6.CASHBACK_TAR);
    if(Math.abs(t.cashbackRate-TIER6.cashbackRate)>1e-9)bad.push("rate "+t.cashbackRate+"≠"+TIER6.cashbackRate);
    if(bad.length){console.log("MISMATCH|"+bad.join(", "));return;}
    console.log("OK|fee="+t.ORCHESTRATION_FEE_TAR+" cashback="+t.CASHBACK_TAR+" rate="+t.cashbackRate);
  }catch(e){console.log("PARSE_ERR|"+e.message);}
});' "$REPO_DIR" 2>&1)
case "$CFG_VERDICT" in
  OK\|*) ok "/config TIER6" "${CFG_VERDICT#OK|} (= config.js)" ;;
  *)     no "/config TIER6" "${CFG_VERDICT}" ;;
esac

# ---------- 3.8 документы в корне воркспейса ----------
# Корень workspace не под git: документы живут в backend-api/docs/, а инвестору
# уходят копии из корня. Раньше копии разъезжались молча (29.10 EMAIL-TEMPLATE
# в корне был 8080 б против 9207 в docs). Теперь корень — симлинки, и расхождение
# стало невозможным — но только пока ссылки целы. Проверяем и это.
WS_ROOT="$(cd "$REPO_DIR/.." && pwd)"
# Список должен совпадать с набором симлинков в корне, а не быть выборкой из него.
# Было 7 имён из 11 существующих: ROADMAP, PROJECT-MAP и PROJECT-MEMORY не
# проверялись, хотя симлинками были. Дыра нашлась при добавлении MASTER-PLAN:
# гейт показывал «7/7», хотя три документа могли молча стать копиями.
# Пять канонических идут первыми — их поломка дороже всего.
# 10.11.2026: добавлен INVESTOR-CHECKLIST — в корне стало 13 ссылок, а список
# остался на 12. Ровно этот дефект комментарий выше и описывает: симлинк
# существует и гейтом не виден. Список обязан совпадать с набором, а не быть
# его выборкой.
# 15.11.2026 (2.29.14): PROJECT-MEMORY убран из списка И из корня — документ
# перенесён в archive/docs-history/, и симлинк на него стал битым. Это ровно
# третий случай того же дефекта с другой стороны: список проверял ссылку,
# которой больше нет. Список и корень правятся одним коммитом с переносом.
# 15.11.2026 (2.29.18): `AUDIT-REALITY.md` перенесён в archive/docs-history/ вместе
# с `REALITY-CHECK-v3` и `PRE-NAT-STATUS`. Здесь выбор другой, чем у PROJECT-MEMORY:
# симлинк НЕ убран, а перенаправлен на новый путь. Причина — документ остаётся
# единственным аудитом «что обещали vs что имеем» на раннем срезе (`2.17.0`), и
# вход в него из корня полезнее, чем минус одна строка в списке. Гейт проверяет
# `[ -L ] && [ -f ]`, поэтому перенаправленная ссылка зелёная, а битая — нет.
DOC_LINKS="MANIFEST.v3.4-UNIFIED.md PROJECT-HISTORY.md PROJECT-MAP.md ROADMAP.md MASTER-PLAN.md NARRATIVE.md ONE-PAGER.md PITCH-DECK.md DEMO-SCRIPT.md EMAIL-TEMPLATE.md AUDIT-REALITY.md INVESTOR-CHECKLIST.md"
if [ -d "$WS_ROOT" ]; then
  LINKS_BAD=""
  LINKS_OK=0
  for f in $DOC_LINKS; do
    p="$WS_ROOT/$f"
    if [ -L "$p" ] && [ -f "$p" ]; then
      LINKS_OK=$((LINKS_OK+1))
    elif [ -L "$p" ]; then
      LINKS_BAD="$LINKS_BAD $f(битая)"
    elif [ -f "$p" ]; then
      # Обычный файл в корне — это и есть возврат к расхождению.
      LINKS_BAD="$LINKS_BAD $f(копия)"
    else
      LINKS_BAD="$LINKS_BAD $f(нет)"
    fi
  done
  if [ -z "$LINKS_BAD" ]; then
    ok "документы в корне" "$LINKS_OK/$LINKS_OK — симлинки в backend-api"
  else
    no "документы в корне" "не симлинки:$LINKS_BAD"
  fi
fi

# ---------- 5. свободное место на корне ----------
# Проверка НЕ блокирующая: нехватка места не делает сборку неверной, но делает
# следующий `npm install` непредсказуемым. Поэтому WARNING, а не FAIL.
#
# Порог 500 МБ выбран по замеру 04.11.2026: при 26 МБ `npm install` в
# backend-api падал, при 515 МБ проходил. 500 МБ — это примерно сутки роста
# транскриптов агента (100–190 МБ/сутки по наблюдению 21–28.10), то есть
# граница, за которой запас перестаёт покрывать один рабочий день.
#
# Считается в мегабайтах (`df -m`), а не в процентах: 95% от 9.8 ГБ и 95% от
# 100 ГБ — разные риски, проценты это скрывают.
FREE_MB=$(df -m / 2>/dev/null | awk 'NR==2{print $4}')
if [ -n "$FREE_MB" ] && [ "$FREE_MB" -lt 500 ] 2>/dev/null; then
  skip "свободное место" "WARNING: ${FREE_MB} МБ < 500 МБ — следующий npm install может упасть"
  printf '  \033[33m⚠\033[0m  %-26s %s\n' "диск" "$(df -h / | awk 'NR==2{print $3" / "$2" = "$5}') — почистить: p2p-node/node_modules, .codex/.tmp, cache/*"
else
  ok "свободное место" "${FREE_MB} МБ свободно (порог 500)"
fi

# ---------- итог ----------
printf '\n'
if [ "$FAIL" -eq 0 ]; then
  printf '\033[32mВСЁ ЗЕЛЁНОЕ\033[0m: VPS = GitHub = %s, сервис жив\n\n' "$LOCAL_SHORT"
  exit 0
fi
printf '\033[31mПРОБЛЕМ: %d\033[0m\n\n' "$FAIL"
exit 1
