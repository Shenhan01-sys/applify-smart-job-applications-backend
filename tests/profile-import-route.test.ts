// Tes integrasi ringan untuk rute POST /api/profile/import/linkedin-pdf (api/routes/profile-import.ts): unggah PDF profil, validasi, batas laju, persetujuan AI, dan CORS.
// Jenis: HTTP-level lewat Fastify app.inject; model AI, OCR, dan database dipalsukan (GuardDb), tanpa jaringan. Beberapa test membaca source sebagai teks untuk memastikan pengaitan. Jalankan: npx tsx --test tests/profile-import-route.test.ts
// Konsep: rute hanya mengembalikan pratinjau (tidak menulis ke tabel profil); satu-satunya tulisan adalah baris log impor untuk batas laju. Pengguna harus mencentang persetujuan AI (header x-ai-consent) sebelum PDF diproses.
// Padanan Laravel: feature test upload file ($this->postJson dengan header) dengan Http::fake() untuk model, RateLimiter, dan middleware auth/CORS.
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import Fastify, { type FastifyInstance } from 'fastify'  // Fastify dan tipe instansinya
import cors from '@fastify/cors'  // plugin CORS
import { readFileSync } from 'node:fs'  // baca file source sebagai teks
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu di memori
import { makePdf } from './helpers/makePdf.ts'  // pembuat PDF kecil untuk test
import { NOW, fixturePdf } from './helpers/linkedinFixture.ts'  // waktu tetap dan pembaca fixture PDF
import { AiGuardService, DEFAULT_IMPORT_LIMITS, PROFILE_IMPORT_ACTION, importLimitsFromEnv, type AiLimits } from '../services/ai-guard.service.ts'  // penjaga laju AI, batas bawaan, aksi impor, pembaca batas dari env
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // layanan impor LinkedIn (dipakai dengan model palsu)
import { PDF_MAX_BYTES } from '../services/linkedin-pdf.ts'  // batas ukuran PDF (5 MB)
import { profileImportRoutes } from '../api/routes/profile-import.ts'  // rute yang diuji
import { isOriginAllowed, parseAllowedOrigins } from '../services/deploy-config.ts'  // cek asal CORS dan parser daftar asal

let ocrResult: string[] | null = []  // hasil OCR palsu; null berarti OCR tidak tersedia

/**
 * POST /api/profile/import/linkedin-pdf pada Fastify sungguhan (app.inject, tanpa jaringan): login, validasi
 * berkas, batas laju, pratinjau, dan JAMINAN bahwa rute ini tidak menulis ke tabel profil maupun menyentuh kuota
 * draf AI. Model AI tiruan; database tiruan (FakeDb). PDF memakai tokoh sintetis.
 */

const LIMITS: AiLimits = { perMinute: 3, perHour: 5 }  // batas laju uji: 3 per menit, 5 per jam
const ago = (sec: number) => new Date(NOW.getTime() - sec * 1000).toISOString()  // pembantu: waktu NOW dikurangi sekian detik

/** FakeDb + rpc() yang mencatat panggilan: rute impor tidak boleh memanggil get_quota_status. */
class GuardDb extends FakeDb {
  rpcCalls: Array<{ fn: string; args: any }> = []  // panggilan RPC yang dicatat
  from(table: string) {  // from() dibungkus agar insert diberi created_at
    const q: any = super.from(table)  // tabel asli
    const insert = q.insert.bind(q)  // simpan insert asli
    const stamp = (r: any) => ({ created_at: NOW.toISOString(), ...r })  // cap waktu otomatis
    q.insert = (payload: any) => insert(Array.isArray(payload) ? payload.map(stamp) : stamp(payload))  // insert dengan cap waktu
    return q  // kembalikan rantai
  }
  async rpc(fn: string, args: any) {  // RPC palsu (kuota draf) agar bisa dibuktikan tidak dipakai
    // Jalur lama (baca-lalu-catat): RPC atomik batas laju dianggap belum ada. Bukan RPC kuota, jadi tidak dicatat.
    if (fn === 'consume_ai_rate_slot') return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
    this.rpcCalls.push({ fn, args })  // catat panggilan
    return { data: [{ allowed: false, used: 10, limit_qty: 10, remaining: 0, period: 'monthly' }], error: null }  // balasan "tidak diizinkan" bila sempat dipanggil
  }
}

// Jawaban model AI palsu yang sah dan lengkap.
const AI_JSON = {
  full_name: 'Rina Kusuma Wardhani',  // nama
  headline: 'Senior Data Analyst at Biru Langit Labs',  // headline
  location: 'Yogyakarta, Daerah Istimewa Yogyakarta, Indonesia',  // lokasi
  experiences: [{ company: 'Biru Langit Labs', title: 'Senior Data Analyst', date_range: 'January 2022 - Present (2 years 11 months)' }],  // pengalaman
  education: [{ school: 'Universitas Fiktif Nusantara', degree: 'Bachelor of Engineering - BE', field: 'Information Systems', years: '2014 - 2018' }],  // pendidikan
  certifications: [],  // sertifikasi kosong
  skills: ['Python'],  // keahlian
  languages: [],  // bahasa kosong
}

let app: FastifyInstance  // aplikasi Fastify
let db: GuardDb  // database palsu
let llmCalls: number  // penghitung panggilan model
let llm: (p: any) => Promise<{ text: string; model: string }>  // model palsu
let importerError: Error | null  // galat yang dilemparkan importer

// setUp tiap test: database kosong, model palsu menjawab AI_JSON, importer membungkus layanan asli.
beforeEach(async () => {
  db = new GuardDb()  // database baru
  llmCalls = 0  // reset penghitung
  importerError = null  // reset galat
  llm = async () => {  // model palsu
    llmCalls++  // hitung panggilan
    return { text: JSON.stringify(AI_JSON), model: 'test:model' }  // jawaban JSON dan nama model
  }
  // OCR tiruan tanpa jaringan: ocrResult null = layanan OCR mati, [] = gambar tanpa teks.
  const real = new LinkedInImportService({ llm: (p) => llm(p), now: () => NOW, ocrPages: async () => ocrResult })
  const importer = {  // importer pembungkus
    importFromPdf: async (body: unknown, ctx: any) => {  // panggil layanan asli
      if (importerError) throw importerError  // lempar galat bila diminta
      return real.importFromPdf(body, ctx)  // hasil layanan asli
    },
  }
  app = Fastify()  // aplikasi
  // Di produksi authMiddleware (api/index.ts) memverifikasi token dan mengisi request.user.
  app.addHook('preHandler', async (req) => {
    ;(req as any).user = { id: (req.headers['x-test-user'] as string) || 'u1' }  // pengguna login palsu dari header uji
  })
  await app.register(profileImportRoutes, { prefix: '/api/profile', guard: new AiGuardService(db as any, LIMITS, () => NOW), importer })  // daftarkan rute impor dengan penjaga laju asli
})
// tearDown: tutup aplikasi.
afterEach(async () => {
  await app.close()  // tutup
})

const AUTH = { authorization: 'Bearer test-token', 'x-ai-consent': 'true' }  // header dasar: token dan persetujuan AI
const upload = (payload: Buffer | string, headers: Record<string, string> = {}) =>  // pembantu: unggah PDF dengan header tambahan
  app.inject({ method: 'POST', url: '/api/profile/import/linkedin-pdf', payload, headers: { 'content-type': 'application/pdf', ...AUTH, ...headers } })  // kirim POST
const importRows = (userId = 'u1') => db.rows('application_logs').filter((r) => r.user_id === userId && r.action === PROFILE_IMPORT_ACTION)  // pembantu: baris log impor milik pengguna

// Perilaku: tanpa header Authorization dijawab 401 sebelum badan dibaca; model tidak dipanggil.
test('tanpa header Authorization: 401 sebelum badan dibaca, model tidak dipanggil', async () => {
  const res = await app.inject({ method: 'POST', url: '/api/profile/import/linkedin-pdf', payload: fixturePdf(), headers: { 'content-type': 'application/pdf' } })  // permintaan tanpa Authorization
  assert.equal(res.statusCode, 401)  // 401
  assert.equal(llmCalls, 0)  // model tidak dipanggil
  assert.equal(db.writes.length, 0)  // tidak ada penulisan
})

// Perilaku: PDF sah dijawab 200 dengan pratinjau; model dipanggil sekali; metode ai.
test('PDF sah: 200 dengan pratinjau; model dipanggil sekali; metode ai', async () => {
  const res = await upload(fixturePdf())  // unggah fixture PDF
  assert.equal(res.statusCode, 200)  // 200 OK
  const body = res.json()
  assert.equal(body.success, true)  // sukses
  assert.equal(body.preview.meta.method, 'ai')  // metode AI
  assert.equal(body.preview.profile.full_name, 'Rina Kusuma Wardhani')  // nama dari model
  assert.equal(body.preview.profile.linkedin_url, 'https://www.linkedin.com/in/rina-kusuma-sintetis')  // tautan LinkedIn terbaca
  assert.equal(body.preview.experiences[0].start_date, '2022-01-01')  // tanggal mulai pengalaman
  assert.equal(body.preview.education[0].start_year, 2014)  // tahun mulai pendidikan
  assert.deepEqual(Object.keys(body).sort(), ['preview', 'success'])  // hanya dua kunci di balasan
  assert.equal(llmCalls, 1)  // model dipanggil sekali
})

// Perilaku: PDF dengan Honors-Awards dan Publications: pratinjau memuat achievements; rute tidak menulis ke tabel achievements.
test('PDF dengan Honors-Awards dan Publications: pratinjau memuat achievements dan meta.dropped.achievements; tabel achievements tidak disentuh', async () => {
  llm = async () => ({  // model palsu menjawab dengan achievements
    text: JSON.stringify({  // JSON model
      full_name: 'Dewi Anggraini Sintetis',  // nama
      achievements: [  // dua penghargaan/publikasi
        { title: 'Best Paper Award at Simulasi', kind: 'award', issuer: null, date: '(KONFIK 2024)', description: null },
        { title: 'Dashboard Design for Job Seekers', kind: 'publication', issuer: 'Jurnal Fiktif', date: '(Jurnal Fiktif 2024)', description: null },
        { title: 'Turing Award for Fictional Computing', kind: 'award', issuer: null, date: '1999', description: null }, // karangan
      ],
    }),
    model: 'test:model',  // nama model
  })
  const res = await upload(fixturePdf('synthetic-profile-awards-en.txt'))  // unggah fixture PDF penghargaan
  assert.equal(res.statusCode, 200)  // 200 OK
  const p = res.json().preview  // pratinjau
  assert.deepEqual(p.achievements.map((a: any) => [a.category, a.title, a.issuer, a.achievement_date]), [  // kategori, judul, penyelenggara, tanggal
    ['award', 'Best Paper Award at Simulasi', 'KONFIK', '2024-01-01'],  // penghargaan
    ['publication', 'Dashboard Design for Job Seekers', 'Jurnal Fiktif', '2024-01-01'],  // publikasi
  ])
  assert.deepEqual(p.meta.dropped, { experiences: 0, education: 0, certifications: 0, achievements: 1, skills: 0 })  // tidak ada yang dibuang
  assert.equal(db.tables.achievements, undefined, 'rute hanya mengembalikan pratinjau')  // tabel achievements tidak disentuh
  assert.deepEqual(db.writes.map((w) => `${w.table}:${w.op}`), ['application_logs:insert'])  // satu-satunya tulisan adalah log impor
})

// Perilaku: rute tidak menulis ke tabel profil dan tidak memakai kuota draf; satu-satunya tulisan adalah baris log impor.
test('rute tidak menulis ke tabel profil dan tidak memakai kuota draf: satu-satunya tulisan adalah baris batas laju', async () => {
  const res = await upload(fixturePdf())  // unggah
  assert.equal(res.statusCode, 200)  // 200 OK
  assert.deepEqual(db.writes.map((w) => `${w.table}:${w.op}`), ['application_logs:insert'])  // hanya log yang ditulis
  assert.equal(importRows().length, 1)  // satu baris log impor
  assert.equal(importRows()[0].status, 'success')  // statusnya success
  assert.deepEqual(Object.keys(db.tables).sort(), ['application_logs'], 'tidak ada tabel lain yang disentuh')  // hanya tabel application_logs yang tersentuh
  for (const t of ['profiles', 'work_experiences', 'education', 'certifications', 'achievements', 'user_skills']) assert.equal(db.tables[t], undefined, t)  // tabel profil tidak tersentuh
  assert.equal(db.rows('application_logs').filter((r) => r.action === 'ai_draft').length, 0, 'tidak mencatat draf AI')  // tidak ada log draf AI
  assert.equal(db.rpcCalls.length, 0, 'get_quota_status tidak dipanggil: kuota draf bukan urusan impor')  // RPC kuota tidak dipanggil
})

// Perilaku: pengguna yang kuota draf AI-nya habis tetap bisa mengimpor (kuota draf tidak ikut dihitung).
test('pengguna yang kuota draf AI-nya habis tetap bisa mengimpor (kuota draf tidak diperiksa)', async () => {
  // GuardDb.rpc selalu menjawab kuota habis; impor tetap lolos karena tidak memanggilnya.
  assert.equal((await upload(fixturePdf())).statusCode, 200)
})

// Perilaku: berkas bukan PDF dijawab 400 not_pdf (teks, JSON, PDF palsu); berkas kosong 400 empty_file.
test('berkas bukan PDF: 400 not_pdf untuk teks, JSON, dan PDF palsu; kosong 400 empty_file; tidak ada jatah batas laju terpakai', async () => {
  const text = await upload('halo, bukan pdf', { 'content-type': 'application/pdf' })  // teks biasa
  assert.equal(text.statusCode, 400)  // 400
  assert.equal(text.json().code, 'not_pdf')  // kode not_pdf
  assert.equal(text.json().success, false)  // gagal
  assert.match(text.json().error, /bukan PDF/)  // pesan menyebut bukan PDF

  const json = await app.inject({ method: 'POST', url: '/api/profile/import/linkedin-pdf', payload: { a: 1 }, headers: AUTH })  // isi JSON
  assert.equal(json.statusCode, 400)  // 400
  assert.equal(json.json().code, 'not_pdf')  // kode not_pdf

  const fake = await upload(Buffer.from('MZ\x90\x00 ini sebenarnya program Windows'), { 'content-type': 'application/octet-stream' })  // program berkedok PDF
  assert.equal(fake.statusCode, 400)  // 400
  assert.equal(fake.json().code, 'not_pdf')  // kode not_pdf

  const empty = await upload(Buffer.alloc(0))  // berkas kosong
  assert.equal(empty.statusCode, 400)  // 400
  assert.equal(empty.json().code, 'empty_file')  // kode empty_file

  assert.equal(llmCalls, 0)  // model tidak dipanggil
  assert.equal(db.writes.length, 0, 'berkas yang ditolak tidak menulis apa pun')  // tidak ada penulisan
})

// Perilaku: multipart ditolak 415 not_pdf dengan pesan yang jelas (rute menerima badan PDF mentah).
test('multipart ditolak 415 not_pdf dengan pesan yang jelas (rute memakai badan PDF mentah)', async () => {
  const res = await upload('--x\r\ncontent-disposition: form-data; name="f"\r\n\r\ndata\r\n--x--', { 'content-type': 'multipart/form-data; boundary=x' })  // kirim multipart
  assert.equal(res.statusCode, 415)  // 415
  assert.equal(res.json().code, 'not_pdf')  // kode not_pdf
  assert.equal(llmCalls, 0)  // model tidak dipanggil
})

// Perilaku: lebih dari 5 MB dijawab 413 file_too_large, tepat 1 byte lewat maupun jauh lewat.
test('lebih dari 5 MB: 413 file_too_large, baik tepat 1 byte lewat maupun jauh lewat', async () => {
  const pdfHead = Buffer.from('%PDF-1.4\n')  // awal PDF sah
  const over1 = Buffer.concat([pdfHead, Buffer.alloc(PDF_MAX_BYTES + 1 - pdfHead.length, 0x20)])  // tepat 1 byte lewat batas
  assert.equal(over1.length, PDF_MAX_BYTES + 1)  // panjang sesuai
  const a = await upload(over1)  // unggah
  assert.equal(a.statusCode, 413)  // 413
  assert.equal(a.json().code, 'file_too_large')  // kode file_too_large
  const b = await upload(Buffer.concat([pdfHead, Buffer.alloc(PDF_MAX_BYTES + 5000, 0x20)]))  // jauh lewat batas
  assert.equal(b.statusCode, 413)  // 413
  assert.equal(b.json().code, 'file_too_large')  // kode file_too_large
  assert.match(b.json().error, /5 MB/)  // pesan menyebut 5 MB
  assert.equal(llmCalls, 0)  // model tidak dipanggil
  assert.equal(db.writes.length, 0)  // tidak ada penulisan
})

// Perilaku: PDF pindai (tanpa teks) 422 pdf_no_text; OCR mati 503 ocr_unavailable; PDF rusak 422 pdf_unreadable.
test('PDF pindai (tanpa teks): 422 pdf_no_text; OCR mati: 503 ocr_unavailable; PDF rusak: 422 pdf_unreadable', async () => {
  ocrResult = []  // OCR berhasil tapi kosong
  const scan = await upload(makePdf([[], []]))  // PDF dua halaman tanpa teks
  assert.equal(scan.statusCode, 422)  // 422
  assert.equal(scan.json().code, 'pdf_no_text')  // kode pdf_no_text
  ocrResult = null  // OCR tidak tersedia
  const down = await upload(makePdf([[], []]))  // PDF tanpa teks lagi
  assert.equal(down.statusCode, 503)  // 503
  assert.equal(down.json().code, 'ocr_unavailable')  // kode ocr_unavailable
  const broken = await upload(Buffer.from('%PDF-1.4\nrusak\n%%EOF'))  // PDF rusak
  assert.equal(broken.statusCode, 422)  // 422
  assert.equal(broken.json().code, 'pdf_unreadable')  // kode pdf_unreadable
  assert.equal(llmCalls, 0)  // model tidak dipanggil
})

// Perilaku: batas laju: permintaan ke-4 dalam semenit ditolak 429 rate_limited dengan Retry-After dan tidak dicatat lagi.
test('batas laju: permintaan ke-4 dalam semenit ditolak 429 rate_limited dengan Retry-After; tidak ada baris baru, model tidak dipanggil', async () => {
  db.rows('application_logs').push(...[10, 20, 30].map((s) => ({ user_id: 'u1', action: PROFILE_IMPORT_ACTION, status: 'success', created_at: ago(s) })))  // tiga impor sebelumnya dalam semenit terakhir
  const res = await upload(fixturePdf())  // unggah keempat
  assert.equal(res.statusCode, 429)  // 429
  const body = res.json()  // isi balasan
  assert.equal(body.code, 'rate_limited')  // kode rate_limited
  assert.equal(body.success, false)  // gagal
  assert.ok(body.retryAfterSec >= 1 && body.retryAfterSec <= 60)  // Retry-After dalam rentang 1-60 detik
  assert.equal(res.headers['retry-after'], String(body.retryAfterSec))  // header Retry-After sama dengan isi
  assert.equal(llmCalls, 0)  // model tidak dipanggil
  assert.equal(importRows().length, 3, 'permintaan yang ditolak tidak dicatat lagi')  // permintaan ditolak tidak dicatat
})

// Perilaku: batas laju per pengguna dan terpisah dari batas AI lain; pengguna lain dan aksi lain tidak terpengaruh.
test('batas laju per pengguna dan terpisah dari batas AI lain: pengguna lain dan baris ai_request tidak ikut terhitung', async () => {
  db.rows('application_logs').push(  // log u1 penuh dan u2 memakai aksi AI lain
    ...[10, 20, 30].map((s) => ({ user_id: 'u1', action: PROFILE_IMPORT_ACTION, status: 'success', created_at: ago(s) })),  // tiga impor u1
    ...Array.from({ length: 20 }, () => ({ user_id: 'u2', action: 'ai_request', status: 'success', created_at: ago(5) })),  // dua puluh permintaan AI u2
  )
  assert.equal((await upload(fixturePdf(), { 'x-test-user': 'u2' })).statusCode, 200, 'u2 hanya punya ai_request, impor tetap boleh')  // u2 tetap bisa impor
  assert.equal((await upload(fixturePdf(), { 'x-test-user': 'u1' })).statusCode, 429)  // u1 ditolak
  assert.equal(importRows('u2').length, 1)  // u2 tercatat satu impor
})

// Perilaku: batas per jam: 5 impor dalam sejam, di luar menit terakhir, tetap menolak dengan Retry-After lebih dari semenit.
test('batas per jam: 5 impor dalam sejam, di luar menit terakhir, tetap menolak yang ke-6', async () => {
  db.rows('application_logs').push(...[300, 600, 900, 1200, 1500].map((s) => ({ user_id: 'u1', action: PROFILE_IMPORT_ACTION, status: 'success', created_at: ago(s) })))  // lima impor dalam satu jam terakhir
  const res = await upload(fixturePdf())  // unggah
  assert.equal(res.statusCode, 429)  // 429
  assert.ok(res.json().retryAfterSec > 60)  // tunggu lebih dari 60 detik
})

// Perilaku: bila batas laju tidak dapat diperiksa (database galat), dijawab 503 rate_limit_check_failed dan model tidak dipanggil.
test('batas laju tidak dapat diperiksa (database galat): 503 rate_limit_check_failed, ditolak demi keamanan', async () => {
  db.failOn('application_logs', 'select', 'db down')  // paksa select log gagal
  const res = await upload(fixturePdf())  // unggah
  assert.equal(res.statusCode, 503)  // 503
  assert.equal(res.json().code, 'rate_limit_check_failed')  // kode rate_limit_check_failed
  assert.equal(llmCalls, 0)  // model tidak dipanggil
})

// Perilaku: galat tak terduga dijawab 500 generik; pesan internal dan isi PDF tidak bocor.
test('galat tak terduga: 500 generik, pesan internal dan isi PDF tidak bocor', async () => {
  importerError = new Error('boom: Rina Kusuma Wardhani rina.sintetis@example.com')  // importer melempar galat berisi data pribadi
  const res = await upload(fixturePdf())  // unggah
  assert.equal(res.statusCode, 500)  // 500
  assert.equal(res.json().success, false)  // gagal
  assert.ok(!res.body.includes('Rina') && !res.body.includes('example.com'))  // nama dan email tidak ada di balasan
})

// Perilaku: CORS: preflight dari browser (Content-Type application/pdf dan Authorization) diizinkan untuk asal terdaftar.
test('CORS: preflight dari browser (Content-Type application/pdf + Authorization, tanpa token) lolos; POST tanpa token tetap 401', async () => {
  // Content-Type application/pdf bukan tipe aman CORS, jadi browser selalu mengirim OPTIONS lebih dulu, tanpa Authorization.
  // Hook 401 milik rute impor tidak boleh menghadang preflight itu.
  const origin = 'https://applify.example'
  const withCors = Fastify()  // aplikasi dengan CORS
  await withCors.register(cors, { origin: (o, cb) => cb(null, isOriginAllowed(o, parseAllowedOrigins(origin))), credentials: true })  // izinkan hanya asal terdaftar
  withCors.addHook('preHandler', async (req) => {  // pengait pengguna
    ;(req as any).user = { id: 'u1' }  // pengguna login palsu
  })
  await withCors.register(profileImportRoutes, { prefix: '/api/profile', guard: { checkImportRate: async () => {} } as any, importer: { importFromPdf: async () => ({}) } as any })  // daftarkan rute impor
  const pre = await withCors.inject({  // kirim preflight OPTIONS
    method: 'OPTIONS',
    url: '/api/profile/import/linkedin-pdf',
    headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' },  // header yang diminta browser
  })
  assert.equal(pre.statusCode, 204)  // 204 No Content
  assert.equal(pre.headers['access-control-allow-origin'], origin)  // asal diizinkan
  assert.match(String(pre.headers['access-control-allow-headers']), /authorization/i)  // header Authorization diizinkan
  assert.match(String(pre.headers['access-control-allow-headers']), /content-type/i)  // header Content-Type diizinkan
  const noToken = await withCors.inject({ method: 'POST', url: '/api/profile/import/linkedin-pdf', payload: fixturePdf(), headers: { origin, 'content-type': 'application/pdf' } })  // POST tanpa token
  assert.equal(noToken.statusCode, 401)  // 401
  await withCors.close()  // tutup aplikasi
})

// Perilaku: batas impor: bawaan 3 per menit dan 10 per jam; env hanya menerima bilangan bulat positif.
test('batas impor: bawaan 3 per menit dan 10 per jam; lingkungan hanya menerima bilangan bulat positif', () => {
  assert.deepEqual(DEFAULT_IMPORT_LIMITS, { perMinute: 3, perHour: 10 })  // konstanta bawaan
  assert.deepEqual(importLimitsFromEnv({}), { perMinute: 3, perHour: 10 })  // env kosong: bawaan
  assert.deepEqual(importLimitsFromEnv({ PROFILE_IMPORT_RATE_LIMIT_PER_MINUTE: '5', PROFILE_IMPORT_RATE_LIMIT_PER_HOUR: '20' }), { perMinute: 5, perHour: 20 })  // env valid
  assert.deepEqual(importLimitsFromEnv({ PROFILE_IMPORT_RATE_LIMIT_PER_MINUTE: '0', PROFILE_IMPORT_RATE_LIMIT_PER_HOUR: 'abc' }), { perMinute: 3, perHour: 10 })  // env tidak valid kembali ke bawaan
})

// ───────────────────────────────────────────────────────────── pengaitan (teks sumber)

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')  // pembantu: baca file relatif sebagai teks

// Perilaku: pengaitan: rute didaftarkan di bawah /api/profile di dalam lingkup authMiddleware.
test('pengaitan: rute didaftarkan di bawah /api/profile DI DALAM lingkup authMiddleware', () => {
  const src = read('../api/index.ts')  // teks api/index.ts
  const authAt = src.indexOf("app.addHook('preHandler', authMiddleware)")  // posisi pengait auth
  const routeAt = src.indexOf("app.register(profileImportRoutes, { prefix: '/api/profile' })")  // posisi pendaftaran rute impor
  const publicAt = src.indexOf('// Public routes')  // posisi bagian rute publik
  assert.ok(authAt > 0 && routeAt > authAt && routeAt < publicAt, 'rute impor harus terdaftar sesudah hook auth dan sebelum rute publik')  // rute berada sesudah auth dan sebelum rute publik
})

// Perilaku: pengaitan: rute dan layanan impor tidak menulis ke database sama sekali (kecuali lewat penjaga laju).
test('pengaitan: rute dan layanan impor tidak menulis ke database sama sekali (tulisan hanya lewat penjaga batas laju)', () => {
  for (const file of ['../api/routes/profile-import.ts', '../services/linkedin-import.service.ts', '../services/linkedin-import.ts', '../services/linkedin-pdf.ts']) {  // tiap file
    const src = read(file).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')  // buang komentar dari teks
    assert.doesNotMatch(src, /\bsupabase\b|\.insert\(|\.upsert\(|\.update\(|\.delete\(|\.from\(|writeFile|createWriteStream|\.storage\b/, `${file} tidak boleh menulis ke database, Storage, atau disk`)  // tidak ada pemanggilan tulis atau klien database langsung
  }
})

// Perilaku: pengaitan: batas laju impor tidak memeriksa atau memakai kuota draf.
test('pengaitan: batas laju impor tidak memeriksa atau memakai kuota draf', () => {
  const src = read('../services/ai-guard.service.ts')  // teks penjaga AI
  const start = src.indexOf('async checkImportRate')  // awal fungsi pemeriksa impor
  const end = src.indexOf('async recordDraft')  // awal fungsi berikutnya
  const body = src.slice(start, end)  // potong isi fungsi
  assert.ok(start > 0 && end > start)  // fungsi ditemukan
  assert.doesNotMatch(body.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''), /get_quota_status|rpc\(|recordDraft|AI_DRAFT_ACTION|AI_REQUEST_ACTION/)  // tidak memanggil kuota draf
})

// Perilaku: tanpa x-ai-consent: 400 ai_consent_required; importer, model, dan batas laju tidak tersentuh.
test('tanpa x-ai-consent: 400 ai_consent_required, importer, model, dan batas laju tidak disentuh', async () => {
  let importerCalls = 0  // penghitung panggilan importer
  importerError = null  // reset galat
  const spy = Fastify()  // aplikasi pengintai
  spy.addHook('preHandler', async (req) => {  // pengait pengguna
    ;(req as any).user = { id: 'u1' }  // pengguna login palsu
  })
  await spy.register(profileImportRoutes, {  // rute dengan importer pengintai
    prefix: '/api/profile',  // awalan rute
    guard: new AiGuardService(db as any, LIMITS, () => NOW),  // penjaga laju asli
    importer: { importFromPdf: async () => { importerCalls++; throw new Error('tidak boleh dipanggil') } },  // importer yang menghitung dan melempar
  })
  for (const consent of [undefined, 'false', '', 'yes', '1']) {  // nilai persetujuan yang tidak sah
    const headers: Record<string, string> = { 'content-type': 'application/pdf', authorization: 'Bearer test-token' }  // header dasar PDF
    if (consent !== undefined) headers['x-ai-consent'] = consent  // sisipkan header persetujuan bila ada
    const res = await spy.inject({ method: 'POST', url: '/api/profile/import/linkedin-pdf', payload: fixturePdf(), headers })  // kirim PDF
    assert.equal(res.statusCode, 400, `consent=${String(consent)}`)  // 400
    const body = res.json()  // isi balasan
    assert.equal(body.success, false)  // gagal
    assert.equal(body.code, 'ai_consent_required')  // kode ai_consent_required
    assert.equal(body.error, 'Centang persetujuan pemrosesan CV oleh AI terlebih dahulu sebelum mengimpor profil.')  // pesan meminta mencentang persetujuan
  }
  assert.equal(importerCalls, 0)  // importer tidak dipanggil
  assert.equal(llmCalls, 0)  // model tidak dipanggil
  assert.equal(importRows().length, 0)  // tidak ada catatan impor
  await spy.close()  // tutup aplikasi
})

// Perilaku: x-ai-consent " TRUE " (huruf besar dan spasi) diterima.
test('x-ai-consent: " TRUE " (huruf besar, spasi) diterima', async () => {
  const res = await upload(fixturePdf(), { 'x-ai-consent': ' TRUE ' })  // unggah dengan persetujuan berspasi
  assert.equal(res.statusCode, 200)  // 200 OK
})

// Perilaku: CORS preflight mengizinkan header x-ai-consent.
test('CORS preflight mengizinkan header x-ai-consent', async () => {
  const withCors = Fastify()  // aplikasi dengan CORS
  const { buildCorsOptions } = await import('../services/cors-options.ts')  // pembuat opsi CORS
  await withCors.register(cors, buildCorsOptions(['https://app.example.com'], {}))  // daftarkan CORS
  await withCors.register(profileImportRoutes, { prefix: '/api/profile', guard: new AiGuardService(db as any, LIMITS, () => NOW), importer: { importFromPdf: async () => ({}) as any } })  // daftarkan rute impor
  const pre = await withCors.inject({  // kirim preflight
    method: 'OPTIONS', url: '/api/profile/import/linkedin-pdf',
    headers: { origin: 'https://app.example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type,x-ai-consent' },  // header yang diminta
  })
  assert.match(String(pre.headers['access-control-allow-headers']), /x-ai-consent/i)  // header persetujuan diizinkan
  await withCors.close()  // tutup aplikasi
})
