/**
 * probe-prod-ice.mjs — разовая проверка: воркер на ПРОДЕ слушает ICE
 * в зафиксированном диапазоне 41000–41010, а не на эфемерном порту.
 *
 * ЧТО ДЕЛАЕТ. Поднимает `RTCPeerConnection` (werift) как клиент, шлёт
 * настоящий offer в `POST /p2p/signal` на прод и печатает:
 *   - host-кандидаты воркера из answer (адрес + порт);
 *   - попал ли порт в диапазон из `TARNET_ICE_PORT_MIN/MAX`;
 *   - открылся ли DataChannel (полный путь, а не только сигналинг).
 *
 * ЧЕГО НЕ ДЕЛАЕТ. Не проверяет `TaskGrant` и не считает это приёмкой
 * Этапа 10: это проверка сетевой достижимости, а не верификации работы.
 */
import { RTCPeerConnection } from 'werift'

const API = process.env.TARNET_API_URL || 'https://tarnet.online'
const WORKER = process.env.TARNET_WORKER_ADDRESS || ''
const MIN = Number(process.env.TARNET_ICE_PORT_MIN || 41000)
const MAX = Number(process.env.TARNET_ICE_PORT_MAX || 41010)

if (!WORKER) {
  console.error('нужен TARNET_WORKER_ADDRESS=0x…')
  process.exit(2)
}

const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] })
const channel = pc.createDataChannel('task', { ordered: true })

const state = { channel: 'new', connection: 'new', ice: 'new' }
channel.stateChanged.subscribe?.((s) => { state.channel = s })
pc.connectionStateChange.subscribe((s) => { state.connection = s })
pc.iceConnectionStateChange.subscribe((s) => { state.ice = s })

const offer = await pc.createOffer()
await pc.setLocalDescription(offer)

const started = Date.now()
while (pc.iceGatheringState !== 'complete' && Date.now() - started < 8000) {
  await new Promise((r) => setTimeout(r, 100))
}
console.log('локальный ICE:', pc.iceGatheringState, `за ${Date.now() - started} мс`)

const res = await fetch(`${API}/p2p/signal`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ workerAddress: WORKER, offer: { type: 'offer', sdp: pc.localDescription.sdp } }),
})

const body = await res.json().catch(() => ({}))
console.log(`POST /p2p/signal → HTTP ${res.status}`)
if (!body.ok) {
  console.log('отказ:', JSON.stringify(body))
  await pc.close()
  process.exit(3)
}

const answerSdp = String(body.answer?.sdp || '')
const hostLines = answerSdp
  .split('\r\n')
  .filter((l) => l.startsWith('a=candidate:'))
console.log(`answer: ${answerSdp.length} байт, кандидатов: ${hostLines.length}`)
for (const l of hostLines) console.log('  ', l.replace('a=candidate:', ''))

const ports = hostLines
  .map((l) => l.split(' ')[5])
  .map(Number)
  .filter((n) => Number.isInteger(n))
const inRange = ports.filter((p) => p >= MIN && p <= MAX)
console.log(`порты: [${ports.join(', ')}] · в диапазоне ${MIN}-${MAX}: [${inRange.join(', ')}]`)
console.log(inRange.length > 0 ? 'OK: воркер слушает зафиксированный диапазон' : 'ПРОВАЛ: порт вне диапазона')

await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp })

const openBy = Date.now() + 15000
while (channel.readyState !== 'open' && pc.connectionState !== 'failed' && Date.now() < openBy) {
  await new Promise((r) => setTimeout(r, 200))
}

console.log('итог:', JSON.stringify({ ...state, channel: channel.readyState }))

let echo = null
if (channel.readyState === 'open') {
  /* В werift `channel.onMessage` — это Event, а не колбэк-поле:
   * присваивание функции сносит внутренний `.execute` и падает на
   * первом же входящем пакете (проверено: TypeError на onMessage.execute).
   * Поэтому только `subscribe`. */
  const done = new Promise((r) => {
    channel.onMessage.subscribe((d) => r(String(d)))
  })
  channel.send(JSON.stringify({ type: 'ping' }))
  echo = await Promise.race([done, new Promise((r) => setTimeout(() => r(null), 8000))])
  console.log('ответ по каналу:', echo)
}

await pc.close()
const ok = channel.readyState === 'closed' || echo !== null
process.exit(inRange.length > 0 && echo !== null ? 0 : 1)
