@echo off
rem ============================================================
rem  TarNet Worker - one-click installer (Windows)
rem  Worker address and API URL are injected by the server.
rem  No arguments needed: just double-click this file.
rem
rem  THIS FILE MUST STAY PURE ASCII AND CRLF.
rem  1) Windows CMD splits batch files on CRLF. With LF-only line
rem     endings the parser misses labels and runs following lines
rem     together, producing errors like
rem     "'$s.WorkingDirectory' is not recognized". That is a
rem     line-ending bug, not a PowerShell quoting bug.
rem  2) Cyrillic in UTF-8 is read by the console as OEM/CP866 and
rem     turns into garbage. So every message here is English.
rem  server.js normalizes this file to CRLF on the way out, and
rem  tests check both invariants.
rem ============================================================
setlocal EnableDelayedExpansion
title TarNet Worker

set "ADDR=__TARNET_ADDR__"
set "API=__TARNET_API__"
set "MODEL=__TARNET_MODEL__"
set "NODEV=v22.11.0"
set "TARNET_DIR=%LOCALAPPDATA%\TarNet"
set "SKIP_MODEL=0"

rem ---------- worker address (optional since 2.21.4) ----------
rem The installer MUST NOT carry the browser wallet any more. A PC with the
rem owner's address answers SAME_ADDRESS when the 6-digit code is claimed,
rem because the server refuses owner == device. So the normal case is an
rem EMPTY address here: the worker creates its own wallet on first run and
rem the owner links that wallet with a 6-digit code from the PWA.
rem
rem An address is still accepted when present (old links, manual use), and
rem then it must be valid: a typo would silently send work to a different
rem balance. That is why the format checks below stay.
rem
rem NEVER compare ADDR against the server placeholder token. The server
rem replaces EVERY occurrence of that token, including the copy inside the
rem guard, so the guard ends up comparing the address with itself: it is
rem always true and the installer dies on start for every user.
if "%ADDR%"=="" goto addr_ok
if not "%ADDR:~0,2%"=="0x" goto fail_addr
rem 0x + 40 hex chars = 42 characters total.
if not "%ADDR:~42,1%"=="" goto fail_addr
if "%ADDR:~41,1%"=="" goto fail_addr
:addr_ok

echo ============================================
echo   TarNet Worker - installation
echo ============================================
echo   wallet: %ADDR%
if "%ADDR%"=="" echo   wallet: will be created on first run, then link it by code
echo   server: %API%
echo   folder: %TARNET_DIR%
echo ============================================
echo.

if not exist "%TARNET_DIR%" mkdir "%TARNET_DIR%" 2>nul
if not exist "%TARNET_DIR%" goto fail_dir

rem ---------- 1/4 Node.js ----------
set "NODE_EXE="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
if defined NODE_EXE goto have_node

echo [1/4] Node.js not found - downloading portable build (34 MB)...
set "ARCH=win-x64"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "ARCH=win-arm64"
set "NODE_NAME=node-%NODEV%-%ARCH%"
set "NODE_ZIP=%TARNET_DIR%\node-%ARCH%.zip"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri 'https://nodejs.org/dist/%NODEV%/%NODE_NAME%.zip' -OutFile '%NODE_ZIP%'"
if not exist "%NODE_ZIP%" goto fail_node

powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -Path '%NODE_ZIP%' -DestinationPath '%TARNET_DIR%' -Force"
set "NODE_EXE=%TARNET_DIR%\%NODE_NAME%\node.exe"
if not exist "%NODE_EXE%" goto fail_node
del "%NODE_ZIP%" >nul 2>nul

:have_node
rem npm lives next to node.exe in both cases: portable archive ships it, and
rem a system Node has its own. Resolving the FOLDER (not a hardcoded path)
rem keeps the p2p dependency install working for both.
for %%p in ("%NODE_EXE%") do set "NODE_DIR=%%~dp"
set "NPM_EXE="
if exist "%NODE_DIR%npm.cmd" set "NPM_EXE=%NODE_DIR%npm.cmd"
rem Fallback (2.27.0). `where node` returns the FIRST match, and that folder is
rem not guaranteed to hold npm.cmd: nvm/fnm shims, a hand-unpacked portable
rem copy, or a second Node installed later all produce a node.exe whose folder
rem has no npm. Before this line the installer then reported "npm not found
rem next to node.exe" and skipped the transport, although a perfectly usable
rem npm was on PATH the whole time. `where npm` is the real question.
rem `for /f` takes the first line only, so a second npm later in PATH cannot
rem override the one the system itself resolves first.
if not defined NPM_EXE for /f "delims=" %%i in ('where npm.cmd 2^>nul') do if not defined NPM_EXE set "NPM_EXE=%%i"
if not defined NPM_EXE for /f "delims=" %%i in ('where npm 2^>nul') do if not defined NPM_EXE set "NPM_EXE=%%i"
rem Last resort: the npm that ships INSIDE node - it needs no .cmd wrapper and
rem runs on the very node.exe already resolved above.
if not defined NPM_EXE if exist "%NODE_DIR%node_modules\npm\bin\npm-cli.js" set "NPM_CLI=%NODE_DIR%node_modules\npm\bin\npm-cli.js"
rem npm.cmd spawns node by name, so the folder has to be on PATH.
set "PATH=%NODE_DIR%;%PATH%"
echo [1/4] Node.js: ok
echo       %NODE_EXE%

rem ---------- 2/4 Ollama ----------
rem
rem Headless since 2.31.4. This installer NEVER opens an interactive Ollama
rem session and never starts a chat window: install is silent
rem (`OllamaSetup.exe /S`), and `ollama pull`/`list` run inside THIS
rem installer's own console. Ollama has no web UI of its own - port :11434
rem only answers "Ollama is running". The user must try the model ONLY in the
rem TarNet PWA, never in a separate Ollama window.
rem
rem NOTE: this file must stay pure ASCII (test 31.3): Windows CMD reads a
rem .bat in OEM/CP866, so any Cyrillic in UTF-8 becomes garbage and breaks
rem the whole installer. See MANIFEST B.137.
set "OLLAMA_EXE="
for /f "delims=" %%i in ('where ollama 2^>nul') do if not defined OLLAMA_EXE set "OLLAMA_EXE=%%i"
if defined OLLAMA_EXE goto have_ollama

echo [2/4] Ollama not found - downloading and installing silently...
set "OLLAMA_SETUP=%TARNET_DIR%\OllamaSetup.exe"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri 'https://ollama.com/download/OllamaSetup.exe' -OutFile '%OLLAMA_SETUP%'"
if not exist "%OLLAMA_SETUP%" goto no_ollama

start /wait "" "%OLLAMA_SETUP%" /S
del "%OLLAMA_SETUP%" >nul 2>nul
rem Keep the model off the whole Wi-Fi: the Ollama server listens on
rem 127.0.0.1:11434 by default, but a foreign profile may have set 0.0.0.0.
rem If the value is NOT set by hand, pin loopback at the user level (setx)
rem so it survives a reboot. We leave an already-set value alone - the owner
rem may have his own reasons. Applies on the next Ollama server start, not
rem to an already-running tray.
if not defined OLLAMA_HOST (
  set "OLLAMA_HOST=127.0.0.1:11434"
  setx OLLAMA_HOST "127.0.0.1:11434" >nul 2>nul
)

if exist "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" set "OLLAMA_EXE=%LOCALAPPDATA%\Programs\Ollama\ollama.exe"
if not defined OLLAMA_EXE goto no_ollama

:have_ollama
echo [2/4] Ollama: ok (server runs in background on 127.0.0.1:11434)
echo       %OLLAMA_EXE%

rem wait for the local Ollama server to come up (its installer starts it
rem BACKGROUND, without our opening any terminal: we only poll its HTTP port)
set /a WAIT=0
:wait_ollama
curl.exe -s -f --max-time 2 -o NUL "http://127.0.0.1:11434/api/tags" >nul 2>nul
if not errorlevel 1 goto ollama_ready
set /a WAIT+=1
if !WAIT! geq 20 goto no_ollama
timeout /t 2 /nobreak >nul
goto wait_ollama

:ollama_ready
echo [2/4] Ollama server responds (loopback 127.0.0.1:11434 only)
goto model

:no_ollama
echo.
echo   WARNING: Ollama is not installed.
echo   The worker will start but answer with a stub template.
echo   This is visible honestly in /health: llm_mode = deterministic_fallback.
echo   Install manually: https://ollama.com/download
echo.
set "SKIP_MODEL=1"

rem ---------- 3/4 model ----------
:model
if "%SKIP_MODEL%"=="1" (
  echo [3/4] model step skipped
  goto step4
)
rem Hardware detection + catalog + choice (2.31.7).
rem
rem The rules "which hardware gets which model" live in ONE module on the
rem server (install-catalog.js) and ONE script that runs here
rem (models-step.js). cmd cannot merge JSON safely (quoting), and sh has its
rem own dialect; Node is already installed at step 1/4, so both installers
rem call the same script. It reads RAM/CPU/GPU (nvidia-smi/rocm-smi),
rem shows recommended models, lets the person pick, pulls them and writes
rem models[] into worker.json alongside the existing address.
rem
rem The old single-model pull below stays as a fallback: if the helper
rem cannot be downloaded or fails, install continues exactly as before
rem instead of stopping a working setup.
set "MODEL_STEP_OK=0"
set "HELPER_DIR=%TARNET_DIR%\install"
if not exist "%HELPER_DIR%" mkdir "%HELPER_DIR%" 2>nul
echo [3/4] Detecting hardware and loading the model catalog...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; foreach ($f in @('install-catalog.js','worker-config.js','models-step.js')) { try { Invoke-WebRequest -Uri ('%API%/download/install-helper/' + $f) -OutFile (Join-Path '%HELPER_DIR%' $f) -ErrorAction Stop } catch { } }"
if not exist "%HELPER_DIR%\models-step.js" goto model_legacy
if not exist "%HELPER_DIR%\worker-config.js" goto model_legacy
if not exist "%HELPER_DIR%\install-catalog.js" goto model_legacy

"%NODE_EXE%" "%HELPER_DIR%\models-step.js" --api "%API%" --ollama "%OLLAMA_EXE%" --default "%MODEL%" --emit-dir "%TARNET_DIR%"
if errorlevel 1 goto model_legacy

if exist "%TARNET_DIR%\selected-model.txt" set /p MODEL=<"%TARNET_DIR%\selected-model.txt"
if exist "%TARNET_DIR%\selected-families.txt" set /p P2P_MODEL_FAMILIES_SEL=<"%TARNET_DIR%\selected-families.txt"
set "MODEL_STEP_OK=1"
echo       model selected: %MODEL%
goto model_done

:model_legacy
echo [3/4] Model step helper unavailable - falling back to %MODEL%
"%OLLAMA_EXE%" pull %MODEL%
if errorlevel 1 (
  echo       model download failed - worker will run without a model
  set "SKIP_MODEL=1"
)
:model_done

rem ---------- 4/4 worker ----------
:step4
echo [4/4] Downloading worker...
set "WORKER_JS=%TARNET_DIR%\tarnet-worker.js"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri '%API%/download/worker.js' -OutFile '%WORKER_JS%'"
if not exist "%WORKER_JS%" goto fail_worker

rem ---------- 4b. p2p-node, the libp2p transport (2.22.7) ----------
rem Until this step the installer shipped ONE file. `--p2p` then searched
rem for p2p-node/p2p-worker.js next to the worker, found nothing, and the
rem worker silently stayed on WS: same symptom as "forgot the second
rem window", so nobody could tell a missing transport from an idle one.
rem The archive carries SOURCES only; dependencies come from package-lock
rem via npm, because 105 MB of node_modules has no business in a download.
set "P2P_DIR=%TARNET_DIR%\p2p-node"
set "P2P_ZIP=%TARNET_DIR%\p2p-node.zip"
set "P2P_OK=0"
echo       p2p transport...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri '%API%/download/p2p-node.zip' -OutFile '%P2P_ZIP%'"
if not exist "%P2P_ZIP%" goto p2p_skip

powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -Path '%P2P_ZIP%' -DestinationPath '%TARNET_DIR%' -Force"
if not exist "%P2P_DIR%\p2p-worker.js" goto p2p_skip
del "%P2P_ZIP%" >nul 2>nul

rem jcs.js (2.26.12). `worker-record.js` reaches for `../jcs.js`, which in the
rem installed layout is `<TarNet>\jcs.js`. Until this version the archive
rem carried only p2p-node/*, so the require missed and the transport died with
rem MODULE_NOT_FOUND before its first announce - visible only as "P2P does not
rem work". Checked here, not later: a worker that starts on WS and never
rem appears in the DHT looks healthy from every other angle.
if not exist "%TARNET_DIR%\jcs.js" goto p2p_no_jcs

if not defined NPM_EXE if not defined NPM_CLI goto p2p_no_npm
rem `ci` and not `install`: the lockfile is in the archive, and `ci` refuses
rem to invent versions. `--omit=dev` keeps test-only packages out.
rem Installed INTO the p2p folder: that is where node resolves `libp2p`
rem from, so no NODE_PATH tricks are needed.
rem
rem Two ways to run it, and the CLI one is not a fallback for looks: npm.cmd
rem is a shell wrapper that calls `node` BY NAME, so it breaks when PATH is
rem unusual. `node npm-cli.js` uses the very node.exe already resolved above.
rem Before 2.27.0 only NPM_EXE existed, so a machine with node but no npm.cmd
rem in that folder lost P2P even though node_modules/npm was right there.
pushd "%P2P_DIR%"
if defined NPM_EXE (
  call "%NPM_EXE%" ci --omit=dev --no-audit --no-fund >"%TARNET_DIR%\p2p-install.log" 2>&1
) else (
  "%NODE_EXE%" "%NPM_CLI%" ci --omit=dev --no-audit --no-fund >"%TARNET_DIR%\p2p-install.log" 2>&1
)
set "NPM_RC=%errorlevel%"
popd
if not "%NPM_RC%"=="0" goto p2p_npm_failed

rem Prove the transport actually loads HERE, not on the user's first run.
rem An import failure would otherwise surface as a silent WS fallback, which
rem is exactly the failure this step exists to remove.
pushd "%P2P_DIR%"
"%NODE_EXE%" -e "import('libp2p').then(()=>process.exit(0)).catch(()=>process.exit(1))" >nul 2>nul
set "IMPORT_RC=%errorlevel%"
popd
if not "%IMPORT_RC%"=="0" goto p2p_import_failed

rem Discovery needs kad-dht and gossipsub on top of the transport itself.
rem relay-v2 is required since 2.25.3: p2p-worker.js imports it statically, so
rem a missing package breaks the whole module, not just NAT traversal.
rem multiaddr is required since 2.25.3a: bridge.js imports it statically for
rem seed-to-seed dialing, and 5 files depend on it overall.
rem Checked separately on purpose: missing gossip modules must not throw
rem away a transport that works, but the user has to know that announcing
rem to the DHT is off. Hiding it would repeat the silent-WS-fallback bug.
pushd "%P2P_DIR%"
"%NODE_EXE%" -e "Promise.all([import('@libp2p/kad-dht'),import('@libp2p/gossipsub'),import('@libp2p/circuit-relay-v2'),import('@multiformats/multiaddr')]).then(()=>process.exit(0)).catch(()=>process.exit(1))" >nul 2>nul
set "DHT_RC=%errorlevel%"
popd

set "P2P_OK=1"
if not "%DHT_RC%"=="0" goto p2p_dht_missing
echo       p2p transport: ok
goto p2p_done

:p2p_dht_missing
echo       WARNING: DHT modules (kad-dht/gossipsub/relay/multiaddr) do not load.
echo       Discovery is OFF - the worker will use the WS bridge only.
echo       Fix: run "npm ci --omit=dev" inside %P2P_DIR%
goto p2p_done

:p2p_no_npm
echo       WARNING: npm not found next to node.exe - p2p transport skipped.
goto p2p_done

:p2p_npm_failed
echo       WARNING: npm ci failed - p2p transport skipped.
echo       Log: %TARNET_DIR%\p2p-install.log
goto p2p_done

:p2p_import_failed
echo       WARNING: libp2p does not load after npm ci - p2p transport skipped.
goto p2p_done

:p2p_skip
echo       WARNING: p2p archive not downloaded - p2p transport skipped.
goto p2p_done

:p2p_no_jcs
rem Deliberately NOT P2P_OK=1: launching --p2p without jcs.js gives a child
rem that dies instantly while the outer worker carries on over WS, and the
rem user then believes the P2P test ran. Skipping the transport and naming the
rem reason is the only honest outcome.
echo       WARNING: jcs.js is missing next to the worker.
echo       P2P transport needs it (worker-record.js requires ../jcs.js).
echo       Re-run the installer; if it repeats, the served archive is stale.
goto p2p_done

:p2p_done
rem Step numbering is kept as 4/4: the p2p transport is part of "4/4", not
rem a fifth manual step. A skipped transport is REPORTED below, never
rem hidden: the worker will still start, but on WS only.

rem Verify the downloaded worker ACTUALLY launches here, in the folder it
rem will run from. Until 2.21.3 the installer shipped a worker that died
rem with `Cannot find module './worker-box'`: the file was present, the
rem install looked successful, and the failure surfaced only to the user.
rem `--self-check` loads the worker modules without touching the network
rem and exits 0/1, so a bad download stops the install instead of a person.
rem
rem This check is meaningful only because the server now sends a bundled
rem single-file worker. An unbundled worker would need worker-box.js next
rem to it, and this line would fail exactly where real users used to fail.
"%NODE_EXE%" "%WORKER_JS%" --self-check >nul 2>nul
if errorlevel 1 goto fail_selfcheck

rem Launcher for later: after a reboot the worker can be started
rem again without repeating the whole installation.
rem
rem The window must stay VISIBLE and node must run in it directly.
rem Until 2.21.2 this line was `start /min`: the worker ran minimized,
rem so the link-code prompt existed but nobody could see it or type
rem into it. `start` also detaches into another process, so the child's
rem stdin is not the console the user is looking at.
rem
rem So no `start` here at all: node IS the interactive program.
rem `pause` keeps the window open after a crash so the error text stays
rem readable instead of the window vanishing instantly.
rem
rem `--p2p` is added only when the transport really installed. Passing it
rem with no p2p-node leaves a working WS worker plus a warning line, which
rem is honest but makes every user's log start with an avoidable error.
rem ---------- capabilities for Discovery (2.26.0) ----------
rem
rem WHY THE INSTALLER NEEDS THESE.
rem `workerCapabilities()` reads P2P_MODEL_FAMILIES / P2P_RUNTIMES /
rem P2P_DEVICE_CLASS, and `announce()` RETURNS EARLY, BEFORE `provide()`,
rem when the list is empty. The installer never set them, so everything
rem came up, the worker served tasks over WS, and Discovery was silent:
rem "works" was true for tasks and false for the network.
rem
rem Model family WITHOUT the tag: qwen2.5-coder:7b -> qwen2.5-coder.
rem The tag is the size of one build, not a node capability: a client asks
rem "who can run qwen2.5-coder", and a :7b worker must match that query.
set "P2P_MODEL_FAMILY="
if not "%MODEL%"=="" for /f "tokens=1 delims=:" %%m in ("%MODEL%") do set "P2P_MODEL_FAMILY=%%m"
rem If the model step selected several models, announce ALL their families,
rem not only the primary one: a node that runs gpt-oss and qwen must be found
rem by a client asking for either (2.31.7).
if defined P2P_MODEL_FAMILIES_SEL set "P2P_MODEL_FAMILY=%P2P_MODEL_FAMILIES_SEL%"

rem Declaring a model that failed to install would put a capability in the
rem DHT that nobody can serve: a client arrives with a task and nothing
rem runs it. An empty value is more honest than a guess.
if "%SKIP_MODEL%"=="1" set "P2P_MODEL_FAMILY="
if not defined OLLAMA_EXE set "P2P_MODEL_FAMILY="

rem LAST RESORT (2.26.12): ask Ollama what it actually has.
rem
rem Real case: the model was already pulled on the owner's PC, so the pull
rem step was skipped and the family never got set - the installer then
rem declared no capability while a working model sat right there. Discovery
rem was off for a reason nobody could see from the outside.
rem
rem `ollama list` is the honest test: it reports models that exist NOW, not
rem ones we hoped to install. `skip=1` drops the header row, `delims=:` cuts
rem the tag, so `qwen2.5-coder:1.5b` becomes `qwen2.5-coder` - the same
rem family form a client queries. Only when the family is still empty: an
rem explicit TARNET_MODEL wins, and `if not defined` keeps the first row.
if not defined P2P_MODEL_FAMILY if defined OLLAMA_EXE for /f "skip=1 tokens=1 delims=:" %%m in ('"%OLLAMA_EXE%" list 2^>nul') do if not defined P2P_MODEL_FAMILY set "P2P_MODEL_FAMILY=%%m"

rem GPU only when the driver actually answers. A bare `where nvidia-smi`
rem finds the binary on machines where the card is not usable.
set "P2P_DEVICE=cpu"
if defined P2P_MODEL_FAMILY nvidia-smi -L >nul 2>nul && set "P2P_DEVICE=gpu"
set "P2P_RUNTIME=ollama"

if defined P2P_MODEL_FAMILY (
  echo       Discovery: model=%P2P_MODEL_FAMILY% device=%P2P_DEVICE%
) else (
  echo       Discovery: capabilities unknown - worker will NOT announce in DHT
  echo       Fix: reinstall with a working Ollama, or set P2P_MODEL_FAMILIES by hand
)

(
  echo @echo off
  echo title TarNet Worker
  echo setlocal
  rem cd /d is REQUIRED (2.24.8). Without it start.cmd inherits whatever
  rem folder the caller was in - double-clicking from Explorer gives the
  rem right place by luck, but a shortcut with a different working dir,
  rem a terminal run, or autostart can all land elsewhere. The worker then
  rem resolves p2p-node/ relative to cwd and silently loses the transport.
  echo cd /d "%TARNET_DIR%"
  echo set "WORKER_ADDRESS=%ADDR%"
  echo set "TARNET_API_URL=%API%"
  echo set "TARNET_MODEL=%MODEL%"
  rem Capabilities. `if not defined` keeps a manual edit of start.cmd
  rem authoritative: regenerating on reinstall must not silently revert a
  rem value the owner set because his hardware differs from the defaults.
  echo if not defined P2P_MODEL_FAMILIES set "P2P_MODEL_FAMILIES=%P2P_MODEL_FAMILY%"
  echo if not defined P2P_DEVICE_CLASS set "P2P_DEVICE_CLASS=%P2P_DEVICE%"
  echo if not defined P2P_RUNTIMES set "P2P_RUNTIMES=%P2P_RUNTIME%"
  rem `%%*` prints a literal `%*` into start.cmd (batch collapses `%%` to `%`).
  rem Without it the launcher ignored every argument, so `start.cmd --test-p2p`
  rem ran the usual `--p2p` worker: the owner asked for a P2P-only probe and
  rem got the WS path, then read `channels: 0` as a NAT failure. Passing the
  rem arguments through is what makes the documented test command real.
  if "%P2P_OK%"=="1" echo "%NODE_EXE%" "%WORKER_JS%" --p2p %%*
  if not "%P2P_OK%"=="1" echo "%NODE_EXE%" "%WORKER_JS%" %%*
  echo pause
) > "%TARNET_DIR%\start.cmd"

rem ---------- desktop shortcut ----------
rem Files land in %LOCALAPPDATA%\TarNet, a folder nobody browses.
rem Without a shortcut, restarting the worker means finding that
rem folder and start.cmd by hand - in practice people just give up.
rem
rem The shortcut points at start.cmd, NOT at cmd.exe with worker.js:
rem cmd cannot execute .js files, so such a shortcut would open a
rem window with an error.
rem
rem The name is plain ASCII (TarNet.lnk). A Cyrillic name would have
rem to travel through the console code page, which is exactly the
rem class of bug this rewrite removes.
rem
rem Desktop is resolved via GetFolderPath, not %USERPROFILE%\Desktop:
rem with OneDrive enabled that folder is redirected elsewhere.
rem
rem If the shortcut cannot be created (policy blocks COM objects,
rem no rights, antivirus), it falls back to the TarNet folder and
rem the path is printed. Claiming a shortcut always appears would
rem be a lie.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$d=[Environment]::GetFolderPath('Desktop'); $p=Join-Path $d 'TarNet.lnk'; try { $ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut($p); $s.TargetPath='%TARNET_DIR%\start.cmd'; $s.WorkingDirectory='%TARNET_DIR%'; $s.Description='Start TarNet worker'; $s.Save(); exit 0 } catch { exit 1 }"

if errorlevel 1 goto shortcut_fallback
echo   Shortcut created on Desktop: TarNet
goto shortcut_done

:shortcut_fallback
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=Join-Path '%TARNET_DIR%' 'TarNet.lnk'; try { $ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut($p); $s.TargetPath='%TARNET_DIR%\start.cmd'; $s.WorkingDirectory='%TARNET_DIR%'; $s.Save(); exit 0 } catch { exit 1 }"
echo   Could not create a Desktop shortcut.
echo   Run manually: "%TARNET_DIR%\start.cmd"

:shortcut_done
rem ---------- autostart shortcut (P1.2) ----------
rem A node that must be started by hand is not a node in the network. After
rem a reboot the worker stayed down, the PC silently left the grid, and the
rem only symptom was an idle bridge: nothing on screen said "this machine is
rem no longer working". The Startup folder fixes exactly that.
rem
rem Startup and not schtasks: it needs no administrator rights, it is per
rem user, and opting out is a visible act - delete the shortcut from the
rem folder. A scheduled task would hide the same switch behind Task
rem Scheduler, where a normal user will not find it.
rem
rem The target is start.cmd, NOT node: start.cmd already carries --p2p when
rem the transport installed, so autostart and the desktop shortcut share one
rem definition of "how the worker runs". Copying the flags here would let
rem the two drift apart, and the p2p path would quietly disappear from
rem autostart only.
rem
rem GetFolderPath('Startup') and not %APPDATA%\Microsoft\Windows\Start Menu:
rem the path is localized, and a hardcoded English one silently misses on a
rem Russian Windows.
rem
rem Failure is REPORTED, never swallowed: a missing shortcut would look like
rem working autostart until the first reboot.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$f=[Environment]::GetFolderPath('Startup'); if (-not $f) { exit 1 }; $p=Join-Path $f 'TarNet Worker.lnk'; try { $ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut($p); $s.TargetPath='%TARNET_DIR%\start.cmd'; $s.WorkingDirectory='%TARNET_DIR%'; $s.Description='Start TarNet worker'; $s.Save(); exit 0 } catch { exit 1 }"
if errorlevel 1 goto autostart_failed
echo   Autostart: worker starts automatically when you sign in
goto autostart_done

:autostart_failed
echo   WARNING: could not create the autostart shortcut.
echo   The worker will NOT start by itself after a reboot.
echo   Start it manually: "%TARNET_DIR%\start.cmd"

:autostart_done
echo [4/4] Starting worker...
rem Visible window, not minimized: the worker prints the link-code prompt
rem and reads the code from this very console (2.21.2). A minimized window
rem made the prompt unreachable - the feature existed but was unusable.
start "TarNet Worker" "%TARNET_DIR%\start.cmd"

echo.
echo ============================================
echo   Done. The worker window is open.
echo ============================================
echo   Bind this PC: open the PWA, press the code button
echo   and type the 6 digits into the worker window, then Enter.
echo.
echo   Check the device list in the PWA, tab "My devices".
echo   Keep the worker window open while it works.
echo   Start again later: "%TARNET_DIR%\start.cmd"
echo   Or use the TarNet shortcut on your Desktop.
echo.
pause
exit /b 0

rem ---------- errors ----------
:fail_addr
echo.
echo   ERROR: worker address is missing or corrupted.
echo.
echo   got:      "%ADDR%"
echo   expected: 0x followed by exactly 40 hex characters.
echo.
echo   Do not run this file: the worker would create a NEW wallet
echo   and your work would go to somebody else's balance.
echo.
echo   Fix: open the TarNet PWA on your phone, go to the
echo   "My devices" tab and download the installer again.
echo.
pause
exit /b 2

:fail_dir
echo   ERROR: cannot create folder %TARNET_DIR%
pause
exit /b 1

:fail_node
echo   ERROR: Node.js download failed.
echo   Check your connection or install Node manually: https://nodejs.org
pause
exit /b 1

:fail_worker
echo   ERROR: worker download failed from %API%/download/worker.js
pause
exit /b 1

:fail_selfcheck
echo   ERROR: the downloaded worker did not start on this machine.
echo   Run this for details: "%NODE_EXE%" "%WORKER_JS%" --self-check
pause
exit /b 1
