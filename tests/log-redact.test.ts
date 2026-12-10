// Tes integrasi ringan untuk services/log-redact.ts: rahasia pada query URL tidak boleh masuk log Fastify.
// Jenis: Fastify sungguhan dengan stream penangkap log (app.inject, tanpa port jaringan), ditambah satu cek teks pada api/index.ts. Jalankan: npx tsx --test tests/log-redact.test.ts
// Padanan Laravel: tes feature dengan Log::spy() / Log::fake() yang memastikan token tidak tercatat.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'  // baca source sebagai teks
import Fastify from 'fastify'  // Fastify: kerangka HTTP backend
import { REDACTED, redactUrlForLog, requestLogSerializers } from '../services/log-redact.js'  // REDACTED = penanda pengganti; redactUrlForLog = samarkan satu URL; requestLogSerializers = pengait ke logger Fastify

/**
 * H-01 (audit 26 Nov 2026): Fastify mencatat `req.url` lengkap, jadi ?code=, ?state=, ?ticket=, dan ?token= masuk
 * stdout produksi. `logger.serializers.req` menyamarkan nilainya. Tes ini mengirim permintaan sungguhan ke app
 * Fastify dengan stream penangkap, lalu memastikan rahasia tidak muncul di log mana pun.
 */

const SECRET = 'SUPER-SECRET-VALUE-123'  // nilai rahasia palsu yang dicari di seluruh log

// Pembantu: jalankan satu permintaan GET lewat Fastify dan kembalikan seluruh teks log yang tertulis.
async function captureLogs(url: string) {
  const lines: string[] = []  // penampung baris log
  const stream = { write: (chunk: string) => void lines.push(chunk) }  // stream palsu pengganti stdout
  const app = Fastify({ logger: { level: 'info', stream, serializers: requestLogSerializers } })  // Fastify dengan logger info dan serializer penyamaran
  app.get('/api/oauth/google/callback', async () => ({ ok: true }))  // rute tiruan callback OAuth
  app.get('/api/oauth/google/start', async () => ({ ok: true }))
  app.get('/api/extension/poll', async () => ({ ok: true }))
  const res = await app.inject({ method: 'GET', url })  // app.inject = kirim permintaan tanpa membuka port
  await app.close()
  return { res, text: lines.join('') }  // kembalikan respons dan log
}

// Perilaku: code, state, ticket pada callback OAuth tidak masuk log; parameter lain tetap terbaca.
test('callback OAuth: code, state, dan ticket tidak pernah masuk log, parameter lain tetap', async () => {
  const { res, text } = await captureLogs(  // URL berisi tiga rahasia dan dua parameter biasa
    `/api/oauth/google/callback?code=${SECRET}&state=${SECRET}&ticket=${SECRET}&scope=email&error=access_denied`,
  )
  assert.equal(res.statusCode, 200)  // rute tetap membalas 200
  assert.match(text, /incoming request/)  // log tetap mencatat permintaan masuk
  assert.equal(text.includes(SECRET), false, 'rahasia bocor ke log')  // rahasia tidak ada di log
  assert.match(text, /code=\[REDACTED\]/)  // code diganti [REDACTED]
  assert.match(text, /state=\[REDACTED\]/)  // state diganti
  assert.match(text, /ticket=\[REDACTED\]/)  // ticket diganti
  assert.match(text, /scope=email/)  // scope tetap terbaca
  assert.match(text, /error=access_denied/)  // error tetap terbaca
  assert.match(text, /\/api\/oauth\/google\/callback/)  // path rute tetap tercatat
})

// Perilaku: token ekstensi pada query tidak bocor, termasuk huruf besar dan penulisan terenkode (%74 = t).
test('token ekstensi di query tidak masuk log, termasuk nama parameter berhuruf besar dan terenkode', async () => {
  const { text: a } = await captureLogs(`/api/extension/poll?token=${SECRET}`)
  assert.equal(a.includes(SECRET), false)  // token huruf kecil
  const { text: b } = await captureLogs(`/api/extension/poll?TOKEN=${SECRET}&Ticket=${SECRET}`)
  assert.equal(b.includes(SECRET), false)  // TOKEN/Ticket huruf besar
  const { text: c } = await captureLogs(`/api/extension/poll?%74oken=${SECRET}`)
  assert.equal(c.includes(SECRET), false)  // %74oken (terenkode)
})

// Perilaku: URL tanpa query tidak berubah; nilai ganda, fragment, dan encoding rusak ditangani.
test('redactUrlForLog: tanpa query tetap sama, nilai ganda dan fragment ikut ditangani', () => {
  assert.equal(redactUrlForLog('/api/health'), '/api/health')  // tanpa query: sama
  assert.equal(redactUrlForLog('/a?page=2&limit=50'), '/a?page=2&limit=50')  // parameter biasa: sama
  assert.equal(redactUrlForLog('/a?code=x&code=y&keep=1'), `/a?code=${REDACTED}&code=${REDACTED}&keep=1`)  // dua code sama-sama disamarkan
  assert.equal(redactUrlForLog('/a?code=x#frag'), `/a?code=${REDACTED}`)  // fragment (#frag) dibuang
  assert.equal(redactUrlForLog('/a?access_token=x&refresh_token=y&id_token=z'), `/a?access_token=${REDACTED}&refresh_token=${REDACTED}&id_token=${REDACTED}`)  // token OAuth lain ikut disamarkan
  assert.equal(redactUrlForLog('/a?code'), `/a?code=${REDACTED}`)  // code tanpa nilai tetap disamarkan
  assert.equal(redactUrlForLog('/a?%E0%A4%A=1&state=s'), `/a?%E0%A4%A=1&state=${REDACTED}`)  // encoding rusak tidak membuat fungsi gagal
  assert.equal(redactUrlForLog(undefined as any), undefined)  // undefined dikembalikan apa adanya
})

// Perilaku (pembaca teks): index.ts benar-benar memasang serializer di logger produksi dan lokal.
test('api/index.ts memasang requestLogSerializers di logger produksi maupun lokal', () => {
  const src = readFileSync(new URL('../api/index.ts', import.meta.url), 'utf8')  // baca source entry API
  assert.match(src, /import \{ requestLogSerializers \} from '..\/services\/log-redact\.js'/)  // ada import requestLogSerializers
  assert.equal((src.match(/serializers: requestLogSerializers/g) ?? []).length, 2)  // dipasang tepat dua kali (produksi dan lokal)
  assert.doesNotMatch(src, /\? true\b/, 'logger produksi tidak boleh kembali ke `true` tanpa serializer')  // logger produksi tidak boleh kembali ke true tanpa serializer
})
